import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { redactSecrets } from '../../shared/redaction.ts'
import { localDateKey } from '../../shared/localDate.ts'
import { NdjsonLog } from '../lib/ndjsonLog.ts'
import type { LogEntry } from '../store/types.ts'
import type { AppLogFilter, AppLogStats, AppLogTrendPoint } from './types.ts'

interface AppLogManagerOptions {
  storageDir: string
  maxEntries?: number
}

export class AppLogManager {
  private readonly log: NdjsonLog<LogEntry>
  private readonly storageDir: string
  private logs: LogEntry[] = []
  private maxEntries: number
  private retentionDays = Infinity
  setRetentionDays(days: number) { this.retentionDays = days; if (this.initialized) this.applyLimits() }
  private initialized = false
  private persistTimer: NodeJS.Timeout | null = null
  private readonly persistDelayMs = 2000

  constructor(options: AppLogManagerOptions) {
    this.storageDir = options.storageDir
    this.log = new NdjsonLog(join(options.storageDir, 'app-logs.ndjson'))
    this.maxEntries = Math.max(0, options.maxEntries ?? 7000)
  }

  async initialize(): Promise<void> {
    if (this.initialized) return

    mkdirSync(this.storageDir, { recursive: true })
    this.logs = this.trimLogs(this.log.load().map(entry => redactSecrets(entry) as LogEntry))
    this.initialized = true
    // Rewrite once per start, as before: it applies current redaction to the file and compacts it.
    if (this.logs.length) this.rewriteFile()
  }

  setMaxEntries(maxEntries: number): void {
    this.ensureInitialized()
    this.maxEntries = Math.max(0, maxEntries)
    this.applyLimits()
  }

  /** A lower limit or shorter retention is a removal the user asked for, so it must reach the file now. */
  private applyLimits(): void {
    const kept = this.trimLogs(this.logs)
    if (kept.length === this.logs.length) return
    this.logs = kept
    this.rewriteFile()
  }

  async migrateLegacyLogs(legacyLogs: LogEntry[]): Promise<boolean> {
    this.ensureInitialized()

    if (legacyLogs.length === 0) {
      return false
    }

    const byId = new Map<string, LogEntry>()
    for (const entry of [...this.logs, ...legacyLogs]) {
      byId.set(entry.id, redactSecrets(entry) as LogEntry)
    }

    this.logs = this.trimLogs(
      [...byId.values()].sort((a, b) => a.timestamp - b.timestamp),
    )
    this.rewriteFile()
    return true
  }

  addLog(entry: LogEntry): LogEntry {
    this.ensureInitialized()
    entry = redactSecrets(entry) as LogEntry
    this.logs = [...this.logs, entry]
    this.logs = this.trimLogs(this.logs)
    this.log.markChanged(entry.id)
    this.schedulePersist()
    return entry
  }

  replaceLogs(logs: LogEntry[]): void {
    this.ensureInitialized()
    this.logs = this.trimLogs(logs.map(entry => redactSecrets(entry) as LogEntry).sort((a, b) => a.timestamp - b.timestamp))
    this.rewriteFile()
  }

  getLogs(filter?: AppLogFilter): LogEntry[] {
    this.ensureInitialized()
    // Aged-out lines stay in the file until compaction; loading drops them again.
    const kept = this.trimLogs(this.logs)
    if (kept.length !== this.logs.length) this.logs = kept
    let result = [...this.logs]

    if (filter?.level && filter.level !== 'all') {
      result = result.filter((entry) => entry.level === filter.level)
    }

    if (filter?.providerId) {
      result = result.filter((entry) => entry.providerId === filter.providerId)
    }

    if (filter?.requestId) {
      result = result.filter((entry) => entry.requestId === filter.requestId)
    }

    if (filter?.keyword) {
      const keyword = filter.keyword.toLowerCase()
      result = result.filter((entry) => entry.message.toLowerCase().includes(keyword))
    }

    if (filter?.startTime) {
      result = result.filter((entry) => entry.timestamp >= filter.startTime!)
    }

    if (filter?.endTime) {
      result = result.filter((entry) => entry.timestamp <= filter.endTime!)
    }

    // Entries are kept in time order; reversing first keeps the later entry first when two share a millisecond.
    result = result.reverse().sort((a, b) => b.timestamp - a.timestamp)

    if (filter?.offset !== undefined) {
      result = result.slice(filter.offset)
    }

    if (filter?.limit !== undefined) {
      result = result.slice(0, filter.limit)
    }

    return result
  }

  getLogById(id: string): LogEntry | undefined {
    this.ensureInitialized()
    return this.logs.find((entry) => entry.id === id)
  }

  clearLogs(): void {
    this.ensureInitialized()
    this.logs = []
    this.rewriteFile()
  }

  getStats(): AppLogStats {
    this.ensureInitialized()

    return this.logs.reduce<AppLogStats>(
      (stats, entry) => ({
        ...stats,
        total: stats.total + 1,
        [entry.level]: stats[entry.level] + 1,
      }),
      { total: 0, info: 0, warn: 0, error: 0, debug: 0 },
    )
  }

  getTrend(days: number = 7): AppLogTrendPoint[] {
    this.ensureInitialized()
    return this.getTrendFromLogs(this.logs, days)
  }

  getAccountTrend(accountId: string, days: number = 7): AppLogTrendPoint[] {
    this.ensureInitialized()
    const accountLogs = this.logs.filter((entry) => entry.accountId === accountId && entry.requestId)
    return this.getTrendFromLogs(accountLogs, days, true)
  }

  exportLogs(): LogEntry[] {
    this.ensureInitialized()
    return [...this.logs]
  }

  flushSync(): void {
    if (!this.initialized) {
      return
    }

    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }

    this.persistNow()
  }

  private getTrendFromLogs(logs: LogEntry[], days: number, totalUsesInfo = false): AppLogTrendPoint[] {
    const midnight = new Date(); midnight.setHours(0,0,0,0)
    const trends: AppLogTrendPoint[] = []

    for (let i = days - 1; i >= 0; i--) {
      const day = new Date(midnight); day.setDate(day.getDate() - i)
      const next = new Date(day); next.setDate(next.getDate() + 1)
      const dayStart = day.getTime(), dayEnd = next.getTime(), date = localDateKey(day)
      const dayLogs = logs.filter((entry) => entry.timestamp >= dayStart && entry.timestamp < dayEnd)
      const info = dayLogs.filter((entry) => entry.level === 'info').length
      const warn = dayLogs.filter((entry) => entry.level === 'warn').length
      const error = dayLogs.filter((entry) => entry.level === 'error').length

      trends.push({
        date,
        total: totalUsesInfo ? info : dayLogs.length,
        info,
        warn,
        error,
      })
    }

    return trends
  }

  private ensureInitialized(): void {
    if (!this.initialized) {
      throw new Error('AppLogManager is not initialized')
    }
  }

  private trimLogs(logs: LogEntry[]): LogEntry[] {
    if (this.maxEntries <= 0) {
      return []
    }

    const kept = logs.filter(log => log.timestamp >= Date.now() - this.retentionDays * 86400000)
    return kept.length > this.maxEntries ? kept.slice(-this.maxEntries) : kept
  }

  /** Removals the user asked for must not linger in the file until the next compaction. */
  private rewriteFile(): void {
    this.log.markRewrite()
    this.schedulePersist()
  }

  /**
   * Throttle, not debounce: logging more often than persistDelayMs would otherwise postpone the
   * write until quit, and a crash would lose everything since the start.
   */
  private schedulePersist(): void {
    if (this.persistTimer) return

    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      try { this.persistNow() } catch (error) {
        // Changes stay pending, so the next log or the quit flush retries the write.
        console.error('[AppLogs] Failed to save application logs:', error)
      }
    }, this.persistDelayMs)
    this.persistTimer.unref?.()
  }

  private persistNow(): void {
    this.log.persist(this.logs)
  }
}
