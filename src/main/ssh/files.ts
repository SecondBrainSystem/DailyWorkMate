import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Client, SFTPWrapper, Stats } from 'ssh2'
import { REMOTE_TEXT_LIMIT, normalizeRemotePath, remoteBaseName, remoteJoin, remoteParent, type RemoteEntry, type RemoteListing, type RemoteTextFile, type SshTransfer } from '../../shared/ssh.ts'

// Uploads to a temporary name followed by a rename, and refusing to save over a file that changed meanwhile,
// follow t8y2/motty (Apache-2.0): internal/sftpclient. Implemented here on top of ssh2.

const NOT_FOUND = 2, PERMISSION = 3, UNSUPPORTED = 8
const LIST_LIMIT = 5000
type Callback<T> = (error: (Error & { code?: number }) | undefined | null, value: T) => void
function sftpError(error: Error & { code?: number }, target: string): Error & { code?: number } {
  const text = error.code === NOT_FOUND ? '找不到远程文件。 / No such remote file: ' : error.code === PERMISSION ? '没有权限访问。 / Permission denied on the server: ' : ''
  return Object.assign(new Error(text ? text + target : error.message + ': ' + target), { code: error.code })
}
// ssh2 drops requests made after the channel closed without ever answering them, so each one also ends with its channel.
const channels = new WeakMap<SFTPWrapper, Set<(error: Error) => void>>()
export const openSftp = (client: Client): Promise<SFTPWrapper> => new Promise((resolve, reject) => client.sftp((error, sftp) => {
  if (error) { reject(new Error('服务器不支持 SFTP。 / The server does not offer SFTP: ' + error.message)); return }
  const waiting = new Set<(error: Error) => void>()
  channels.set(sftp, waiting)
  sftp.once('close', () => { channels.delete(sftp); for (const fail of waiting) fail(new Error(CLOSED)) })
  resolve(sftp)
}))
const CLOSED = '文件通道已关闭。 / The file channel was closed'
const call = <T>(sftp: SFTPWrapper, target: string, run: (done: Callback<T>) => void): Promise<T> => new Promise((resolve, reject) => {
  const waiting = channels.get(sftp)
  if (!waiting) { reject(new Error(CLOSED)); return }
  const fail = (error: Error) => { waiting.delete(fail); reject(error) }
  waiting.add(fail)
  try { run((error, value) => { if (error) fail(sftpError(error, target)); else { waiting.delete(fail); resolve(value) } }) } catch (error) { fail(error as Error) }
})
const missing = (error: { code?: number }) => { if (error.code === NOT_FOUND) return undefined; throw error }
const entryType = (attributes: Stats): RemoteEntry['type'] => attributes.isDirectory() ? 'directory' : attributes.isFile() ? 'file' : attributes.isSymbolicLink() ? 'link' : 'other'
const revisionOf = (content: Buffer) => createHash('sha256').update(content).digest('hex')

export const resolveRemote = (sftp: SFTPWrapper, target: string): Promise<string> =>
  call<string>(sftp, target, done => sftp.realpath(target === '~' || !target ? '.' : target.startsWith('~/') ? './' + target.slice(2) : target, done))
export const statRemote = (sftp: SFTPWrapper, target: string) => call<Stats>(sftp, target, done => sftp.stat(target, done))
export const lstatRemote = (sftp: SFTPWrapper, target: string) => call<Stats>(sftp, target, done => sftp.lstat(target, done))
export const existsRemote = (sftp: SFTPWrapper, target: string) => lstatRemote(sftp, target).then(() => true, error => !!missing(error))

export async function listRemote(sftp: SFTPWrapper, target: string): Promise<RemoteListing> {
  const directory = await resolveRemote(sftp, target)
  const found = await call<Array<{ filename: string; attrs: Stats }>>(sftp, directory, done => sftp.readdir(directory, done as never))
  const names = found.filter(item => item.filename !== '.' && item.filename !== '..')
  const entries: RemoteEntry[] = names.slice(0, LIST_LIMIT).map(item => ({ name: item.filename, path: remoteJoin(directory, item.filename), type: entryType(item.attrs),
    size: item.attrs.size, modifiedAt: item.attrs.mtime * 1000, mode: item.attrs.mode & 0o7777 }))
  // Links are opened like what they point to; a broken one stays a link.
  const links = entries.filter(entry => entry.type === 'link').slice(0, 200)
  await Promise.all(links.map(async link => { const info = await statRemote(sftp, link.path).catch(() => undefined); if (info?.isDirectory()) link.linkToDirectory = true }))
  const folder = (entry: RemoteEntry) => entry.type === 'directory' || !!entry.linkToDirectory
  entries.sort((a, b) => Number(folder(b)) - Number(folder(a)) || a.name.localeCompare(b.name, undefined, { numeric: true }))
  return { path: directory, parent: remoteParent(directory), entries, truncated: names.length > LIST_LIMIT }
}

async function readAll(sftp: SFTPWrapper, target: string, limit: number): Promise<Buffer> {
  const info = await statRemote(sftp, target)
  if (!info.isFile()) throw new Error('这不是普通文件。 / Not a regular file: ' + target)
  if (info.size > limit) throw new Error('文件过大，无法在这里打开。 / The file is too large to open here (limit ' + Math.round(limit / 1024) + ' KiB).')
  const content = await call<Buffer>(sftp, target, done => sftp.readFile(target, done as never))
  if (content.length > limit) throw new Error('The file grew past the size limit while it was read')
  return content
}
function decodeText(content: Buffer): string {
  if (content.includes(0)) throw new Error('这是二进制文件，不能作为文本打开。 / Binary files cannot be opened as text.')
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content) }
  catch { throw new Error('文件不是 UTF-8 编码。 / The file is not UTF-8 text.') }
}
export async function readRemoteText(sftp: SFTPWrapper, target: string, limit = REMOTE_TEXT_LIMIT): Promise<RemoteTextFile> {
  const content = await readAll(sftp, target, limit)
  return { content: decodeText(content), revision: revisionOf(content), size: content.length }
}

/** Replaces `to` in one step where the server supports it, so readers never see a half-written file. */
async function replace(sftp: SFTPWrapper, from: string, to: string) {
  try { await call<void>(sftp, to, done => sftp.ext_openssh_rename(from, to, done as never)); return }
  catch (error) { if ((error as { code?: number }).code !== UNSUPPORTED && !/does not support/i.test((error as Error).message)) throw error }
  if (await existsRemote(sftp, to)) await call<void>(sftp, to, done => sftp.unlink(to, done as never))
  await call<void>(sftp, to, done => sftp.rename(from, to, done as never))
}
/**
 * Makes the empty file that will replace `original`, owned by the same user and group: a replaced file would otherwise
 * belong to the account that is signed in. False when the server does not allow that, or new files in this folder; then
 * only writing into the file itself keeps it as it is. The owner rule follows t8y2/motty: internal/sftpclient/text.go.
 */
async function stage(sftp: SFTPWrapper, temporary: string, original: Stats): Promise<boolean> {
  try { await call<void>(sftp, temporary, done => sftp.writeFile(temporary, '', { mode: 0o600, flag: 'wx' } as never, done as never)) }
  catch (error) { if ((error as { code?: number }).code === PERMISSION) return false; throw error }
  // Some servers do not report owners.
  if (original.uid === undefined || original.gid === undefined) return true
  const made = await statRemote(sftp, temporary)
  if (made.uid === original.uid && made.gid === original.gid) return true
  if (await call<void>(sftp, temporary, done => sftp.chown(temporary, original.uid, original.gid, done as never)).then(() => true, () => false)) return true
  await call<void>(sftp, temporary, done => sftp.unlink(temporary, done as never)).catch(() => {})
  return false
}
const partial = (target: string) => remoteJoin(remoteParent(target), '.' + remoteBaseName(target).slice(0, 100) + '.dwm-' + randomBytes(4).toString('hex'))
/**
 * `revision` is what the editor last read; empty creates a new file. A file changed by someone else is never
 * overwritten. Links are followed, so the target is updated and the link stays.
 */
export async function writeRemoteText(sftp: SFTPWrapper, requested: string, text: string, revision: string): Promise<RemoteTextFile> {
  const content = Buffer.from(text)
  if (content.length > REMOTE_TEXT_LIMIT) throw new Error('The text is too large to save')
  const exists = await statRemote(sftp, requested).catch(missing)
  const target = exists ? await resolveRemote(sftp, requested) : requested
  if (exists) {
    if (!revision) throw new Error('远程文件已存在。 / The remote file already exists: ' + target)
    if (revisionOf(await readAll(sftp, target, REMOTE_TEXT_LIMIT)) !== revision) throw new Error('远程文件已被修改，请重新打开后再保存。 / The remote file changed; reopen it before saving.')
  } else if (revision) throw new Error('远程文件已被删除。 / The remote file was deleted: ' + target)
  const temporary = partial(target)
  try {
    if (exists && !await stage(sftp, temporary, exists)) {
      await call<void>(sftp, target, done => sftp.writeFile(target, content, { flag: 'w' } as never, done as never))
      return { content: text, revision: revisionOf(content), size: content.length }
    }
    await call<void>(sftp, temporary, done => sftp.writeFile(temporary, content, exists ? { flag: 'w' } as never : { mode: 0o644, flag: 'wx' } as never, done as never))
    if (exists) await call<void>(sftp, temporary, done => sftp.chmod(temporary, exists.mode & 0o7777, done as never))
    await replace(sftp, temporary, target)
  } catch (error) { await call<void>(sftp, temporary, done => sftp.unlink(temporary, done as never)).catch(() => {}); throw error }
  return { content: text, revision: revisionOf(content), size: content.length }
}
export const makeRemoteDirectory = (sftp: SFTPWrapper, target: string) => call<void>(sftp, target, done => sftp.mkdir(target, done as never))
export async function makeRemoteDirectories(sftp: SFTPWrapper, target: string): Promise<void> {
  const info = await statRemote(sftp, target).catch(missing)
  if (info?.isDirectory()) return
  if (info) throw new Error('A file is in the way: ' + target)
  if (remoteParent(target) !== target) await makeRemoteDirectories(sftp, remoteParent(target))
  await makeRemoteDirectory(sftp, target)
}
export async function renameRemote(sftp: SFTPWrapper, from: string, to: string) {
  // Some servers replace the target silently.
  if (await existsRemote(sftp, to)) throw new Error('目标已存在。 / The target already exists: ' + to)
  await call<void>(sftp, from, done => sftp.rename(from, to, done as never))
}
export const chmodRemote = (sftp: SFTPWrapper, target: string, mode: number) => call<void>(sftp, target, done => sftp.chmod(target, mode, done as never))
/** Removes links themselves, never what they point to. */
export async function removeRemote(sftp: SFTPWrapper, target: string): Promise<void> {
  if (normalizeRemotePath(target) === '/') throw new Error('Refusing to delete the root folder')
  if (!(await lstatRemote(sftp, target)).isDirectory()) { await call<void>(sftp, target, done => sftp.unlink(target, done as never)); return }
  const children = await call<Array<{ filename: string }>>(sftp, target, done => sftp.readdir(target, done as never))
  for (const child of children) if (child.filename !== '.' && child.filename !== '..') await removeRemote(sftp, remoteJoin(target, child.filename))
  await call<void>(sftp, target, done => sftp.rmdir(target, done as never))
}

/** A server chooses its file names; on this computer they must stay plain names inside the chosen folder. */
export function localName(name: string): string {
  const safe = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '_')
  return !safe ? '_' : /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(safe) ? '_' + safe : safe
}
/** `taken`: names already promised to other items of the same download, in lower case. */
async function freeLocalPath(directory: string, name: string, taken: Set<string>): Promise<string> {
  const extension = path.extname(name), base = name.slice(0, name.length - extension.length)
  for (let index = 0; index < 1000; index++) {
    const candidate = path.join(directory, index ? base + ' (' + index + ')' + extension : name)
    if (!taken.has(candidate.toLowerCase()) && !await lstat(candidate).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })) return candidate
  }
  throw new Error('Too many copies of ' + name)
}
export interface TransferJob { update: (change: Partial<SshTransfer>) => void; progress: (bytes: number) => void; signal: AbortSignal }
const TRANSFER_FILES = 20000
const guard = (signal: AbortSignal) => { if (signal.aborted) throw new Error('Cancelled') }
/** Stops waiting as soon as the user cancels, even when the server no longer answers. */
const unlessCancelled = <T>(signal: AbortSignal, work: Promise<T>): Promise<T> => new Promise((resolve, reject) => {
  const stop = () => reject(new Error('Cancelled'))
  if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true })
  work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
})
const CHUNK = 32 * 1024, PARALLEL = 32, CLEANUP_TIME = 5000
/** Tidying up after a failure must not keep the transfer "running" when the connection hangs. */
const briefly = (work: Promise<unknown>) => { let timer: ReturnType<typeof setTimeout>; return Promise.race([work.catch(() => {}), new Promise(resolve => { timer = setTimeout(resolve, CLEANUP_TIME) })]).finally(() => clearTimeout(timer)) }
/** Copies until the source ends, several chunks at a time: one at a time would wait a full round trip for each. */
async function copyChunks(size: number, signal: AbortSignal, progress: (bytes: number) => void, read: (buffer: Buffer, offset: number) => Promise<number>, write: (data: Buffer, offset: number) => Promise<unknown>) {
  let next = 0, moved = 0, ended = false
  const worker = async () => {
    const buffer = Buffer.allocUnsafe(CHUNK)
    while (!ended) {
      const end = next + CHUNK
      let offset = next
      next = end
      while (offset < end) {
        guard(signal)
        const count = await read(buffer.subarray(0, end - offset), offset)
        if (!count) { ended = true; return }
        await write(buffer.subarray(0, count), offset)
        offset += count; moved += count
        progress(moved)
      }
    }
  }
  try { await unlessCancelled(signal, Promise.all(Array.from({ length: Math.min(PARALLEL, Math.max(1, Math.ceil(size / CHUNK))) }, worker))) } finally { ended = true }
}
const openRemote = (sftp: SFTPWrapper, target: string, flags: 'r' | 'w', mode?: number) => call<Buffer>(sftp, target, done => sftp.open(target, flags, mode === undefined ? {} : { mode }, done))
const closeRemote = (sftp: SFTPWrapper, target: string, handle: Buffer) => call<void>(sftp, target, done => sftp.close(handle, done as never))
async function putFile(sftp: SFTPWrapper, local: string, target: string, mode: number, size: number, signal: AbortSignal, progress: (bytes: number) => void) {
  const source = await open(local, 'r')
  try {
    const handle = await unlessCancelled(signal, openRemote(sftp, target, 'w', mode))
    let complete = false
    try {
      await copyChunks(size, signal, progress, async (buffer, offset) => (await source.read(buffer, 0, buffer.length, offset)).bytesRead, (data, offset) => call<void>(sftp, target, done => sftp.write(handle, data, 0, data.length, offset, done as never)))
      complete = true
    } finally { const closing = closeRemote(sftp, target, handle); if (complete) await unlessCancelled(signal, closing); else await briefly(closing) }
  } finally { await source.close() }
}
async function getFile(sftp: SFTPWrapper, remote: string, local: string, size: number, signal: AbortSignal, progress: (bytes: number) => void) {
  const target = await open(local, 'wx')
  try {
    const handle = await unlessCancelled(signal, openRemote(sftp, remote, 'r'))
    try { await copyChunks(size, signal, progress, (buffer, offset) => call<number>(sftp, remote, done => sftp.read(handle, buffer, 0, buffer.length, offset, done as never)), (data, offset) => target.write(data, 0, data.length, offset)) }
    finally { await briefly(closeRemote(sftp, remote, handle)) }
  } finally { await target.close() }
}

interface LocalItem { local: string; remote: string; size: number; directory: boolean; mode: number }
async function collectLocal(local: string, remote: string, items: LocalItem[], signal: AbortSignal) {
  guard(signal)
  if (items.length > TRANSFER_FILES) throw new Error('At most ' + TRANSFER_FILES + ' files can be copied at once')
  const info = await lstat(local)
  // A link could lead outside the folder the user chose; only a directly chosen link is followed.
  const target = info.isSymbolicLink() && !items.length ? await stat(local) : info
  if (target.isDirectory()) {
    items.push({ local, remote, size: 0, directory: true, mode: 0o755 })
    for (const name of await readdir(local)) await collectLocal(path.join(local, name), remoteJoin(remote, name), items, signal)
  } else if (target.isFile()) items.push({ local, remote, size: target.size, directory: false, mode: process.platform === 'win32' ? 0o644 : target.mode & 0o777 })
}
/** Names that already exist in the remote folder; uploading over them needs `overwrite`. */
export async function uploadConflicts(sftp: SFTPWrapper, localPaths: string[], directory: string): Promise<string[]> {
  const checks = await Promise.all(localPaths.map(async local => await existsRemote(sftp, remoteJoin(directory, path.basename(local))) ? path.basename(local) : ''))
  return checks.filter(Boolean)
}
export async function uploadPaths(sftp: SFTPWrapper, localPaths: string[], directory: string, job: TransferJob) {
  const items: LocalItem[] = []
  for (const local of localPaths) {
    const collected: LocalItem[] = []
    await collectLocal(local, remoteJoin(directory, path.basename(local)), collected, job.signal)
    items.push(...collected)
  }
  const files = items.filter(item => !item.directory)
  job.update({ total: files.reduce((sum, item) => sum + item.size, 0), files: files.length })
  let done = 0, filesDone = 0
  for (const item of items) {
    guard(job.signal)
    if (item.directory) { await makeRemoteDirectories(sftp, item.remote); continue }
    job.update({ current: remoteBaseName(item.remote) })
    const temporary = partial(item.remote)
    try {
      // Replacing a file keeps its owner and permissions, so an uploaded script stays executable.
      const previous = await statRemote(sftp, item.remote).catch(missing)
      const mode = previous?.isFile() ? previous.mode & 0o7777 : undefined
      if (previous?.isFile() && !await stage(sftp, temporary, previous)) {
        await putFile(sftp, item.local, item.remote, previous.mode & 0o7777, item.size, job.signal, bytes => job.progress(done + bytes))
        done += item.size; job.progress(done); job.update({ filesDone: ++filesDone })
        continue
      }
      await putFile(sftp, item.local, temporary, mode ?? item.mode, item.size, job.signal, bytes => job.progress(done + bytes))
      if (mode !== undefined) await chmodRemote(sftp, temporary, mode).catch(() => {})
      guard(job.signal)
      await replace(sftp, temporary, item.remote)
    } catch (error) { await briefly(call<void>(sftp, temporary, finish => sftp.unlink(temporary, finish as never))); throw error }
    done += item.size; job.progress(done); job.update({ filesDone: ++filesDone })
  }
}
interface RemoteItem { remote: string; local: string; size: number; directory: boolean }
async function collectRemote(sftp: SFTPWrapper, remote: string, local: string, items: RemoteItem[], signal: AbortSignal, top = true) {
  guard(signal)
  if (items.length > TRANSFER_FILES) throw new Error('At most ' + TRANSFER_FILES + ' files can be copied at once')
  const info = top ? await statRemote(sftp, remote) : await lstatRemote(sftp, remote)
  if (info.isDirectory()) {
    items.push({ remote, local, size: 0, directory: true })
    const used = new Set<string>()
    for (const child of await call<Array<{ filename: string }>>(sftp, remote, done => sftp.readdir(remote, done as never))) {
      if (child.filename === '.' || child.filename === '..') continue
      const base = localName(child.filename)
      let name = base
      // Names that differ only in case, or after replacing characters, must not overwrite each other.
      for (let index = 1; used.has(name.toLowerCase()); index++) name = base + ' (' + index + ')'
      used.add(name.toLowerCase())
      await collectRemote(sftp, remoteJoin(remote, child.filename), path.join(local, name), items, signal, false)
    }
  } else if (info.isFile()) items.push({ remote, local, size: info.size, directory: false })
}
export async function downloadPaths(sftp: SFTPWrapper, remotePaths: string[], directory: string, job: TransferJob): Promise<string[]> {
  const items: RemoteItem[] = [], results: string[] = [], taken = new Set<string>()
  for (const remote of remotePaths) {
    // Names that differ only in case are one file on Windows and macOS.
    const local = await freeLocalPath(directory, localName(remoteBaseName(remote)), taken)
    taken.add(local.toLowerCase()); results.push(local)
    const collected: RemoteItem[] = []
    await collectRemote(sftp, remote, local, collected, job.signal)
    items.push(...collected)
  }
  const files = items.filter(item => !item.directory)
  job.update({ total: files.reduce((sum, item) => sum + item.size, 0), files: files.length })
  let done = 0, filesDone = 0
  for (const item of items) {
    guard(job.signal)
    if (item.directory) { await mkdir(item.local, { recursive: true }); continue }
    job.update({ current: path.basename(item.local) })
    const temporary = item.local + '.dwm-' + randomBytes(4).toString('hex') + '.part'
    try {
      await getFile(sftp, item.remote, temporary, item.size, job.signal, bytes => job.progress(done + bytes))
      guard(job.signal)
      await rename(temporary, item.local)
    } catch (error) { await rm(temporary, { force: true }); throw error }
    done += item.size; job.progress(done); job.update({ filesDone: ++filesDone })
  }
  return results
}
