import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { writeFileAtomicSync } from './atomicFile.ts'

/** Below this many live entries the file may still hold twice this many lines before compaction. */
const MIN_COMPACTION_LINES = 100

const line = (entry: unknown) => JSON.stringify(entry) + '\n'

/**
 * Append-only NDJSON storage for a log that lives in memory. Rewriting every entry on each save
 * blocked the main process for hundreds of milliseconds once logs kept request bodies, so added
 * and updated entries are appended and the last line for an id wins when the file is read back.
 * The file is replaced only when superseded lines outnumber the live ones, or when a removal the
 * user asked for (clearing, a lower limit) must reach the disk.
 */
export class NdjsonLog<T extends { id: string }> {
  private readonly file: string
  /** Lines in the file, superseded versions and removed entries included. */
  private lines = 0
  /** The file does not end with a line break: written by an older version, or an interrupted append. */
  private openLine = false
  private changed: ReadonlySet<string> = new Set()
  private rewrite = false

  constructor(file: string) {
    this.file = file
  }

  get dirty(): boolean {
    return this.rewrite || this.changed.size > 0
  }

  /** Entries in the order they were first written; a later line for the same id replaces the earlier one in place. */
  load(): T[] {
    if (!existsSync(this.file)) return []
    const content = readFileSync(this.file, 'utf-8')
    const byId = new Map<string, T>()
    let lines = 0, unreadable = 0
    for (const text of content.split('\n')) {
      if (!text.trim()) continue
      lines += 1
      try {
        const entry = JSON.parse(text) as T
        if (entry && typeof entry.id === 'string') byId.set(entry.id, entry)
        else unreadable += 1
      } catch { unreadable += 1 }
    }
    // An interrupted write leaves at most a torn last line per crash; the rest of the log is intact.
    if (unreadable) console.warn(`[Logs] Skipped ${unreadable} unreadable line(s) in ${this.file}`)
    this.lines = lines
    this.openLine = content.length > 0 && !content.endsWith('\n')
    return [...byId.values()]
  }

  /** The entry was added or updated; its latest version is appended on the next persist. */
  markChanged(id: string): void {
    this.changed = new Set([...this.changed, id])
  }

  /** Entries were removed in a way that must reach the disk: the next persist replaces the file. */
  markRewrite(): void {
    this.rewrite = true
  }

  /** Write what changed since the last persist. Pending changes survive a failed write for the next attempt. */
  persist(entries: readonly T[]): void {
    if (!this.dirty) return
    const appended = this.rewrite ? [] : entries.filter(entry => this.changed.has(entry.id))
    if (this.rewrite || this.lines + appended.length > 2 * Math.max(entries.length, MIN_COMPACTION_LINES)) {
      writeFileAtomicSync(this.file, entries.map(line).join(''))
      this.lines = entries.length
      this.openLine = false
    } else if (appended.length) {
      try { appendFileSync(this.file, (this.openLine ? '\n' : '') + appended.map(line).join(''), 'utf-8') } catch (error) {
        // A partial append may stop mid-line; the retry then starts on a fresh line.
        this.openLine = true
        throw error
      }
      this.lines += appended.length
      this.openLine = false
    }
    this.changed = new Set()
    this.rewrite = false
  }
}
