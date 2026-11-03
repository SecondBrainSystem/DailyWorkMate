import { randomUUID } from 'node:crypto'
import { renameSync, rmSync, writeFileSync } from 'node:fs'

/**
 * Replace a file so that a crash leaves either the old or the new content, never a torn mix.
 * Windows refuses the rename while another process (an indexer or antivirus) holds the target
 * open; then the content is written in place, as before atomic writes were used.
 */
export function writeFileAtomicSync(file: string, data: string): void {
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, data, { encoding: 'utf-8', flag: 'wx' })
    try { renameSync(temporary, file) } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') throw error
      writeFileSync(file, data, 'utf-8')
    }
  } finally { rmSync(temporary, { force: true }) }
}
