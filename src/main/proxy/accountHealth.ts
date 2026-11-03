import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { writeFileAtomicSync } from '../lib/atomicFile.ts'
import type { FailureInfo, FailureKind } from './failureClass.ts'

/** Soft failures (5xx, transport) quarantine an account after this many in a row. */
export const SOFT_FAIL_THRESHOLD = 3
/** A soft quarantine (and the failure count behind it) ends this long after the last failure. */
export const SOFT_RECOVERY_MS = 60_000
/** Rate limits rest the account for 1 minute, doubling per repeat up to 30 minutes. */
export const RATE_BASE_MS = 60_000
export const RATE_MAX_MS = 30 * 60_000
/** A rate-limit streak is forgotten after 30 minutes without another rate limit. */
export const RATE_RESET_MS = 30 * 60_000
/** Hard rests without their own duration. */
const DEFAULT_HARD_REST_MS = 10 * 60_000
const PERSIST_DEBOUNCE_MS = 1000

interface HardRest {
  readonly until: number
  readonly kind: FailureKind
  /** When the rest was last set or confirmed by a failure; 0 for rests loaded from disk. */
  readonly setAt: number
}
interface SoftState {
  readonly count: number
  readonly lastFailAt: number
  readonly rateStreak: number
  readonly lastRateAt: number
  readonly rateUntil: number
}
interface PersistedRest { accountId: string; model?: string; until: number; kind: FailureKind }

const EMPTY_SOFT: SoftState = { count: 0, lastFailAt: 0, rateStreak: 0, lastRateAt: 0, rateUntil: 0 }
const SEPARATOR = '\u0000'
const modelKey = (accountId: string, model: string) => `${accountId}${SEPARATOR}${model.toLowerCase()}`
const ofAccount = (accountId: string) => (key: string) => key === accountId || key.startsWith(accountId + SEPARATOR)
/** A copy of the map with `key` set; the original is never changed. */
const withEntry = <V>(map: ReadonlyMap<string, V>, key: string, value: V): ReadonlyMap<string, V> => new Map([...map, [key, value]])
/** A copy of the map without the keys that match; the same map when nothing matches. */
const withoutKeys = <V>(map: ReadonlyMap<string, V>, drop: (key: string, value: V) => boolean): ReadonlyMap<string, V> => {
  const kept = [...map].filter(([key, value]) => !drop(key, value))
  return kept.length === map.size ? map : new Map(kept)
}

/**
 * Per-account (and per account + model) health. Hard rests (credentials, balance, quota, a model
 * the account lacks) keep the account out of selection until they end and survive a restart.
 * Soft rests (rate limits, server and transport failures) only order the candidates: when every
 * account is resting softly, the least-failed one is still tried.
 */
export class AccountHealth {
  private readonly now: () => number
  private readonly persistPath?: string
  // Replaced, never changed in place (AGENTS.md immutability).
  private hard: ReadonlyMap<string, HardRest> = new Map()
  private soft: ReadonlyMap<string, SoftState> = new Map()
  private timer?: ReturnType<typeof setTimeout>
  private dirty = false
  private exitHooked = false

  constructor(options: { now?: () => number; persistPath?: string } = {}) {
    this.now = options.now ?? Date.now
    this.persistPath = options.persistPath
    if (this.persistPath) this.load(this.persistPath)
  }

  markFailure(accountId: string, model: string | undefined, info: FailureInfo, quarantine = false): void {
    const now = this.now()
    if (info.hard) {
      const key = info.scope === 'model' && model ? modelKey(accountId, model) : accountId
      const until = info.resetAt !== undefined && info.resetAt > now ? info.resetAt : now + (info.restMs ?? DEFAULT_HARD_REST_MS)
      const current = this.hard.get(key)
      if (!current || current.until < until) {
        this.hard = withEntry(this.hard, key, { until, kind: info.kind, setAt: now })
        this.schedulePersist()
      } else {
        // The rest is confirmed now: a success that started before this failure must not lift it.
        this.hard = withEntry(this.hard, key, { ...current, setAt: now })
      }
      return
    }
    const current = this.currentSoft(accountId, now)
    const count = quarantine ? Math.max(SOFT_FAIL_THRESHOLD, current.count + 1) : current.count + 1
    if (info.kind !== 'rate') {
      this.soft = withEntry(this.soft, accountId, { ...current, count, lastFailAt: now })
      return
    }
    const rateStreak = now - current.lastRateAt > RATE_RESET_MS ? 1 : current.rateStreak + 1
    const backoff = Math.min(RATE_MAX_MS, RATE_BASE_MS * 2 ** (rateStreak - 1))
    const retryAfter = info.resetAt !== undefined ? info.resetAt - now : info.restMs ?? 0
    this.soft = withEntry(this.soft, accountId, {
      ...current, count, lastFailAt: now, rateStreak, lastRateAt: now,
      rateUntil: now + Math.max(backoff, retryAfter),
    })
  }

  /**
   * A success clears the account's failure count and its current soft rest (the rate-limit streak
   * stays, see below); without a model, every model rest of the account too.
   * With `startedAt` (when the successful attempt began), only failures recorded before that time are
   * cleared: a concurrent request that failed (for example a 402 setting a 30 minute rest) while this
   * one was running reports newer news than this success. Without it, every matching failure is cleared.
   */
  markSuccess(accountId: string, model?: string, startedAt?: number): void {
    const before = (time: number) => startedAt === undefined || time < startedAt
    const soft = this.soft.get(accountId)
    if (soft && before(soft.lastFailAt)) {
      // The failure count and the running soft rest end; the rate-limit streak does not. It is
      // forgotten only 30 quiet minutes after the last rate limit (currentSoft), so a 429, a success
      // and another 429 still double the backoff instead of starting again at one minute.
      this.soft = soft.rateStreak > 0
        ? withEntry(this.soft, accountId, { ...soft, count: 0, lastFailAt: 0, rateUntil: 0 })
        : withoutKeys(this.soft, key => key === accountId)
    }
    const matches = model === undefined
      ? ofAccount(accountId)
      : (key: string) => key === accountId || key === modelKey(accountId, model)
    const hard = withoutKeys(this.hard, (key, rest) => matches(key) && before(rest.setAt))
    if (hard === this.hard) return
    this.hard = hard
    this.schedulePersist()
  }

  /**
   * Forget every rest of the account: soft failures, rate backoff, and hard rests of the account and
   * of each of its models. Used when the user fixes the account (new credentials, a successful
   * re-check, re-enabling it). A changed cooldown file is written at once, so a restart cannot
   * bring the rest back.
   */
  clearAccount(accountId: string): void {
    this.soft = withoutKeys(this.soft, key => key === accountId)
    const hard = withoutKeys(this.hard, ofAccount(accountId))
    if (hard === this.hard) return
    this.hard = hard
    if (!this.persistPath) return
    this.dirty = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.writeNow()
  }

  /** When the account (or its model) may be used again, or undefined when it is not resting. */
  restingUntil(accountId: string, model?: string): number | undefined {
    const now = this.now()
    const soft = this.currentSoft(accountId, now)
    const times = [
      this.hardUntil(accountId, model),
      soft.rateUntil > now ? soft.rateUntil : undefined,
      soft.count >= SOFT_FAIL_THRESHOLD ? soft.lastFailAt + SOFT_RECOVERY_MS : undefined,
    ].filter((time): time is number => time !== undefined && time > now)
    return times.length ? Math.max(...times) : undefined
  }

  /** End of the hard rest covering the account or the account's model, if one is running. */
  hardUntil(accountId: string, model?: string): number | undefined {
    const now = this.now()
    const times = [this.hard.get(accountId), model ? this.hard.get(modelKey(accountId, model)) : undefined]
      .map(rest => rest?.until)
      .filter((time): time is number => time !== undefined && time > now)
    return times.length ? Math.max(...times) : undefined
  }

  isHardResting(accountId: string, model?: string): boolean {
    return this.hardUntil(accountId, model) !== undefined
  }

  /** Resting softly: quarantined by repeated failures, or backing off after a rate limit. */
  isSoftResting(accountId: string): boolean {
    const now = this.now()
    const soft = this.currentSoft(accountId, now)
    return soft.count >= SOFT_FAIL_THRESHOLD || soft.rateUntil > now
  }

  failureCount(accountId: string): number {
    return this.currentSoft(accountId, this.now()).count
  }

  lastFailureAt(accountId: string): number {
    return this.currentSoft(accountId, this.now()).lastFailAt
  }

  /** Write pending changes now. */
  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    if (this.dirty) this.writeNow()
  }

  /** The soft state with an expired failure count and rate streak dropped. */
  private currentSoft(accountId: string, now: number): SoftState {
    const state = this.soft.get(accountId)
    if (!state) return EMPTY_SOFT
    const countExpired = now - state.lastFailAt > SOFT_RECOVERY_MS
    const rateExpired = now - state.lastRateAt > RATE_RESET_MS
    if (!countExpired && !rateExpired) return state
    const next: SoftState = {
      ...state,
      ...(countExpired ? { count: 0 } : {}),
      ...(rateExpired ? { rateStreak: 0, lastRateAt: 0, rateUntil: 0 } : {}),
    }
    this.soft = next.count === 0 && next.rateStreak === 0
      ? withoutKeys(this.soft, key => key === accountId)
      : withEntry(this.soft, accountId, next)
    return next
  }

  private load(file: string): void {
    if (!existsSync(file)) return
    let entries: unknown
    try {
      entries = JSON.parse(readFileSync(file, 'utf-8'))?.entries
    } catch (error) {
      console.error(`[AccountHealth] Ignoring unreadable cooldown file ${file}:`, error)
      return
    }
    if (!Array.isArray(entries)) return
    const now = this.now()
    let expired = false
    const loaded: [string, HardRest][] = []
    for (const entry of entries as Partial<PersistedRest>[]) {
      const valid = entry && typeof entry.accountId === 'string' && entry.accountId
        && typeof entry.until === 'number' && Number.isFinite(entry.until)
        && typeof entry.kind === 'string' && (entry.model === undefined || typeof entry.model === 'string')
      if (!valid) { expired = true; continue }
      if (entry.until! <= now) { expired = true; continue }
      const key = entry.model ? modelKey(entry.accountId!, entry.model) : entry.accountId!
      loaded.push([key, { until: entry.until!, kind: entry.kind as FailureKind, setAt: 0 }])
    }
    this.hard = new Map(loaded)
    if (expired) this.schedulePersist()
  }

  private schedulePersist(): void {
    if (!this.persistPath) return
    this.dirty = true
    if (!this.exitHooked) {
      this.exitHooked = true
      // The debounce timer does not keep the process alive; write what is pending on exit.
      process.once('exit', () => { if (this.dirty) this.writeNow() })
    }
    if (this.timer) return
    this.timer = setTimeout(() => { this.timer = undefined; this.writeNow() }, PERSIST_DEBOUNCE_MS)
    this.timer.unref?.()
  }

  private writeNow(): void {
    if (!this.persistPath) return
    const now = this.now()
    const entries: PersistedRest[] = [...this.hard.entries()]
      .filter(([, rest]) => rest.until > now)
      .map(([key, rest]) => {
        const [accountId, model] = key.split(SEPARATOR)
        return { accountId, ...(model ? { model } : {}), until: rest.until, kind: rest.kind }
      })
    try {
      mkdirSync(dirname(this.persistPath), { recursive: true })
      writeFileAtomicSync(this.persistPath, JSON.stringify({ version: 1, entries }))
      this.dirty = false
    } catch (error) {
      console.error(`[AccountHealth] Failed to save cooldowns to ${this.persistPath}:`, error)
    }
  }
}
