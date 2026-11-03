import { appendFile, mkdir, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'

export interface BrainAuditEntry {
  at: string; conversationId: string; terminal: string; ref: string; program: string
  action: 'send' | 'keys'; text: string; approval: 'auto' | 'once' | 'always' | 'edited' | 'rejected' | 'cancelled' | 'timeout'
  result: string
}
const LIMIT = 5 * 1024 * 1024

/** Everything the supervisor typed (or was refused), one JSON line per action; rotated at 5 MB. */
export class BrainAudit {
  private queue: Promise<void> = Promise.resolve()
  constructor(private readonly file: string) {}
  record(entry: BrainAuditEntry): Promise<void> {
    const line = JSON.stringify(entry) + '\n'
    this.queue = this.queue.then(async () => {
      await mkdir(path.dirname(this.file), { recursive: true })
      const size = await stat(this.file).then(info => info.size, () => 0)
      if (size + line.length > LIMIT) {
        await rm(this.file + '.1', { force: true })
        await rename(this.file, this.file + '.1').catch(error => console.error('[Terminal supervisor] Rotate audit log:', error.message))
      }
      await appendFile(this.file, line, { mode: 0o600 })
    }).catch(error => console.error('[Terminal supervisor] Audit log write failed:', error instanceof Error ? error.message : String(error)))
    return this.queue
  }
}
