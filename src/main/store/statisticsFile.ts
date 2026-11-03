import { existsSync, readFileSync, renameSync } from 'node:fs'
import { writeFileAtomicSync } from '../lib/atomicFile.ts'
import type { PersistentStatistics } from './types'

/** Where usage statistics are saved. */
export interface StatisticsStorage {
  /** The saved statistics, or undefined when nothing was saved yet. */
  load(): PersistentStatistics | undefined
  save(statistics: PersistentStatistics): void
}

/** Read errors that a virus scanner or sync tool holding the file briefly can cause on Windows. */
const TRANSIENT_READ_ERRORS = new Set(['EBUSY', 'EPERM', 'EACCES'])
const READ_ATTEMPTS = 3
const READ_RETRY_MS = 100

function isTransientReadError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' && TRANSIENT_READ_ERRORS.has(code)
}

/** Blocks the thread: this runs once at startup, at most (READ_ATTEMPTS - 1) * READ_RETRY_MS. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Read the file, retrying briefly on a lock. Any error left is thrown: it is not proof that the file is bad. */
function readWithRetry(file: string, read: (file: string) => string): string {
  for (let attempt = 1; ; attempt++) {
    try {
      return read(file)
    } catch (error) {
      if (attempt >= READ_ATTEMPTS || !isTransientReadError(error)) throw error
      sleepSync(READ_RETRY_MS)
    }
  }
}

/**
 * Usage statistics live outside the encrypted data.json. That file is re-encrypted (PBKDF2) and
 * rewritten as a whole on every save, so counters flushed every few seconds also re-encrypted every
 * account and provider, and the statistics made every other save of that file larger. They hold
 * request and token counts per day, model, provider and account id: no credentials or content.
 *
 * `read` is injectable for tests that simulate a locked file.
 */
export function statisticsFile(file: string, read: (file: string) => string = path => readFileSync(path, 'utf-8')): StatisticsStorage {
  return {
    load() {
      if (!existsSync(file)) return undefined
      // Read errors (permissions, a locked file) propagate: they are not proof that the file is bad.
      const content = readWithRetry(file, read)
      try {
        const value = JSON.parse(content)
        if (value && typeof value === 'object' && !Array.isArray(value)) return value as PersistentStatistics
        throw new Error('Usage statistics are not an object')
      } catch (error) {
        // Keep the unreadable file for inspection instead of overwriting it with empty statistics.
        const backup = `${file}.corrupted.${Date.now()}`
        console.error(`[Store] Unreadable usage statistics moved to ${backup}:`, error)
        renameSync(file, backup)
        return undefined
      }
    },
    save(statistics) {
      writeFileAtomicSync(file, JSON.stringify(statistics))
    },
  }
}
