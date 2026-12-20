import { rename } from 'node:fs/promises'
import path from 'node:path'
import { forgetRemoteFolder, normalizeRemotePath, pinRemoteFolder, readRemoteFolders, remoteHome, remotePath, sshId, visitRemoteFolder, type RemoteFolderIndex, type RemoteFolderSet } from '../../shared/ssh.ts'
import { readJson, writeJson } from './store.ts'

interface Saved { version: 1; hosts: RemoteFolderIndex }
const SAVE_AFTER = 1000

/**
 * The folders terminals used on each saved server (`folders.json` next to `hosts.json`). Paths only: no file names,
 * output or commands. Writes are delayed a second so a shell moving through folders saves once.
 */
export class RemoteFolderStore {
  private index?: RemoteFolderIndex
  private loading?: Promise<RemoteFolderIndex>
  private timer?: NodeJS.Timeout
  private writing: Promise<unknown> = Promise.resolve()
  private stopped = false
  private readonly file: string
  private readonly now: () => number
  private readonly onChange: (index: RemoteFolderIndex) => void
  constructor(directory: string, onChange: (index: RemoteFolderIndex) => void = () => {}, now: () => number = Date.now) {
    this.file = path.join(directory, 'folders.json'); this.onChange = onChange; this.now = now
  }

  async list(): Promise<RemoteFolderIndex> {
    if (this.index) return this.index
    this.loading ??= (async () => {
      let saved: Saved | undefined
      try { saved = await readJson<Saved>(this.file, 4 * 1024 * 1024) }
      catch (error) {
        // Unreadable: kept aside and started anew, so a damaged file never blocks the terminals.
        console.error('[SSH] Remembered folders were unreadable:', error instanceof Error ? error.message : String(error))
        await rename(this.file, this.file + '.recovery-' + Date.now()).catch(() => {})
      }
      this.index ??= readRemoteFolders(saved?.hosts)
      return this.index
    })()
    return this.loading
  }
  private async update(hostId: unknown, change: (set: RemoteFolderSet | undefined) => RemoteFolderSet) {
    const id = sshId(hostId)
    const index = await this.list()
    const next = change(index[id])
    if (next === index[id]) return
    this.index = { ...index, [id]: next }
    this.changed()
  }
  private changed() {
    if (this.stopped) return
    try { this.onChange(this.index!) } catch (error) { console.error('[SSH] Folder listener:', error instanceof Error ? error.message : String(error)) }
    clearTimeout(this.timer)
    this.timer = setTimeout(() => { void this.save() }, SAVE_AFTER)
    this.timer.unref?.()
  }
  /** Writes now (also called on quit). */
  async save() {
    clearTimeout(this.timer); this.timer = undefined
    if (this.stopped || !this.index) return
    const index = this.index
    const operation = this.writing.then(() => writeJson(this.file, { version: 1, hosts: index } satisfies Saved))
    this.writing = operation.catch(error => console.error('[SSH] Remembered folders not saved:', error instanceof Error ? error.message : String(error)))
    await this.writing
  }

  /** A terminal opened or moved to a folder. */
  visit(hostId: unknown, folder: string) { return this.update(hostId, set => visitRemoteFolder(set, remotePath(folder), this.now())) }
  /** The folder a fresh shell started in when nothing else was asked for. */
  home(hostId: unknown, folder: string) { return this.update(hostId, set => remoteHome(set, remotePath(folder))) }
  pin(hostId: unknown, folder: unknown, pinned: unknown) { return this.update(hostId, set => pinRemoteFolder(set, remotePath(folder), pinned === true, this.now())) }
  forget(hostId: unknown, folder: unknown) { return this.update(hostId, set => forgetRemoteFolder(set, remotePath(folder))) }
  /** The server was removed. */
  async removeHost(hostId: unknown) {
    const id = sshId(hostId), index = await this.list()
    if (!(id in index)) return
    const { [id]: _removed, ...rest } = index
    this.index = rest
    this.changed()
  }
  /**
   * A shell reported its folder for the first time or after a move. `previous` is what the terminal had: the folder it
   * was asked to start in ('' or `~…` before the first report), `start` the server's own start folder.
   */
  async moved(hostId: unknown, folder: string, previous: string, start: string) {
    if (!folder.startsWith('/')) return
    const current = normalizeRemotePath(folder)
    if (previous.startsWith('/')) { await this.visit(hostId, current); return }
    // First report: where `~` (or the server's start folder) led tells the home folder.
    const asked = previous && previous !== '~' ? previous : start || '~'
    if (asked === '~') { await this.home(hostId, current); return }
    if (asked.startsWith('~/') && current.endsWith(asked.slice(1)) && current.length > asked.length - 1) await this.home(hostId, current.slice(0, current.length - asked.length + 1) || '/')
    await this.visit(hostId, current)
  }
  /** Application data was deleted: nothing is written again. */
  stop() { this.stopped = true; clearTimeout(this.timer); this.index = {}; this.loading = undefined }
}
