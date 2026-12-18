import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import type { Client, ClientChannel, SFTPWrapper } from 'ssh2'
import { boundedText } from '../../shared/companion.ts'
import { jumpChain, remotePath, sshId, sshLabel, validateSshForward, validateSshHost, type RemoteExecResult, type RemoteStats, type SshConnectionInfo, type SshEvent, type SshForward, type SshHost, type SshPrompt, type SshPromptReply, type SshStatus, type SshTransfer } from '../../shared/ssh.ts'
import type { TerminalProcess } from '../companion/terminalProcess.ts'
import { remoteShellCommand } from '../terminal/shellIntegration.ts'
import { SshCancelled, type SshQuestion } from './auth.ts'
import { channelProcess } from './channelProcess.ts'
import { openExec, openSsh, runCommand, shellPath, shellQuote } from './connection.ts'
import * as files from './files.ts'
import { RunningForward } from './forwards.ts'
import { KnownHosts } from './knownHosts.ts'
import { proxyConnect, tcpConnect } from './proxySocket.ts'
import { parseStats, STATS_COMMAND } from './stats.ts'

const QUESTION_TIMEOUT = 5 * 60 * 1000
const IDLE_CLOSE = 60 * 1000
const MAX_TRANSFERS = 50
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

export interface RemoteInfo { system: string; shell: string; home: string }
interface Session {
  host: SshHost; since: number
  /** See `route`: compared when saved hosts change. */
  route: string
  ready: Promise<Client>; client?: Client
  abort: AbortController
  /** Callers still waiting for the connection, and work in progress on it. */
  waiting: number; uses: number; terminals: number
  closed: boolean
  jump?: Session
  idle?: ReturnType<typeof setTimeout>
  sftp?: Promise<SFTPWrapper>; info?: Promise<RemoteInfo>; system: string
  forwards: Map<string, RunningForward>
}
export interface SshManagerOptions {
  /** Folder of the app's own known_hosts. */
  home: string
  emit: (event: SshEvent) => void
  userKnownHosts?: string; agent?: string; identities?: string[]; idleClose?: number
}
export interface SshShell { process: TerminalProcess; integrated: boolean; system: string }

/**
 * Every SSH connection of the app, one per server: terminals, files, port forwards and agent tools share it,
 * so the user signs in once. Questions (server key, password, code) go out as events and wait for `reply`.
 */
export class SshManager {
  private hosts: SshHost[] = []
  private sessions = new Map<string, Session>()
  private retired = new Set<Session>()
  private questions = new Map<string, { prompt: SshPrompt; settle: (reply: SshPromptReply | Error) => void }>()
  private transfers = new Map<string, { info: SshTransfer; abort: AbortController }>()
  private commands = new Map<string, AbortController>()
  private readonly knownHosts: KnownHosts
  private statusTimer?: ReturnType<typeof setTimeout>
  private disposed = false
  private readonly options: SshManagerOptions
  constructor(options: SshManagerOptions) {
    this.options = options
    this.knownHosts = new KnownHosts(path.join(options.home, 'known_hosts'), options.userKnownHosts ?? path.join(os.homedir(), '.ssh', 'known_hosts'))
  }
  /** Saved hosts from the main process. Open terminals keep their connection; a changed address applies to everything opened later. */
  setHosts(value: unknown) {
    if (!Array.isArray(value)) throw new Error('Invalid SSH hosts')
    this.hosts = value.flatMap(host => { try { return [validateSshHost(host)] } catch (error) { console.error('[SSH] Ignored saved host:', message(error)); return [] } })
    for (const [id, session] of [...this.sessions]) {
      const host = this.hosts.find(item => item.id === id)
      if (!host) this.disconnect(id)
      else if (this.route(host) !== session.route) this.retire(session)
      else session.host = host
    }
  }
  host(id: unknown): SshHost {
    const host = this.hosts.find(item => item.id === sshId(id))
    if (!host) throw new Error('这台服务器已被删除。 / This server was removed.')
    return host
  }

  // Questions

  prompts(): SshPrompt[] { return [...this.questions.values()].map(item => structuredClone(item.prompt)) }
  reply(id: string, reply: SshPromptReply) {
    const question = this.questions.get(id)
    if (!question) throw new Error('这个请求已结束。 / This request is no longer open.')
    if (!reply || typeof reply.accept !== 'boolean' || (reply.answers !== undefined && (!Array.isArray(reply.answers) || reply.answers.length > 16 || reply.answers.some(answer => typeof answer !== 'string' || answer.length > 4096)))) throw new Error('Invalid SSH answer')
    question.settle({ accept: reply.accept, answers: reply.answers })
  }
  private ask(host: SshHost, question: SshQuestion, signal: AbortSignal): Promise<SshPromptReply> {
    const prompt: SshPrompt = { title: '', instructions: '', fields: [], canRemember: false, ...question, id: randomUUID(), hostId: host.id, hostName: host.name, address: sshLabel(host) }
    return new Promise((resolve, reject) => {
      const settle = (reply: SshPromptReply | Error) => {
        if (!this.questions.delete(prompt.id)) return
        clearTimeout(timer); signal.removeEventListener('abort', aborted)
        this.options.emit({ type: 'prompt-closed', id: prompt.id })
        if (reply instanceof Error) reject(reply); else resolve(reply)
      }
      const aborted = () => settle(new SshCancelled())
      const timer = setTimeout(() => settle(new Error('等待回答超时。 / Nobody answered the sign-in question in time.')), QUESTION_TIMEOUT)
      this.questions.set(prompt.id, { prompt, settle })
      if (signal.aborted) { aborted(); return }
      signal.addEventListener('abort', aborted, { once: true })
      this.options.emit({ type: 'prompt', prompt: structuredClone(prompt) })
    })
  }

  // Connections

  status(): SshStatus {
    return { connections: [...this.sessions.values()].map(session => this.describe(session)), transfers: [...this.transfers.values()].map(item => ({ ...item.info })) }
  }
  private describe(session: Session): SshConnectionInfo {
    return { hostId: session.host.id, status: session.client ? 'connected' : 'connecting', since: session.since, terminals: session.terminals, system: session.system,
      forwards: [...session.forwards.values()].map(forward => forward.info()) }
  }
  /** Progress and forwarded connections change often; the UI needs a few updates per second at most. */
  private readonly changed = () => {
    if (!this.statusTimer && !this.disposed) this.statusTimer = setTimeout(() => { this.statusTimer = undefined; this.options.emit({ type: 'status', status: this.status() }) }, 200)
  }
  private open(host: SshHost): Session {
    const existing = this.sessions.get(host.id)
    if (existing) return existing
    if (this.disposed) throw new Error('SSH is shutting down')
    jumpChain(host, this.hosts)
    const session: Session = { host, route: this.route(host), since: Date.now(), ready: undefined as never, abort: new AbortController(), waiting: 0, uses: 0, terminals: 0, closed: false, system: '', forwards: new Map() }
    this.sessions.set(host.id, session)
    session.ready = this.establish(session).then(client => {
      if (session.closed) { client.end(); throw new SshCancelled() }
      session.client = client; session.since = Date.now()
      client.on('error', error => console.warn('[SSH] ' + sshLabel(host) + ':', error.message))
      client.once('close', () => this.dropped(session))
      this.changed()
      return client
    }).catch(error => { this.dropped(session); throw error })
    session.ready.catch(() => { /* reported to every waiter */ })
    this.changed()
    return session
  }
  private async establish(session: Session): Promise<Client> {
    const { host, abort: { signal } } = session
    let sock: Duplex
    if (host.jumpId) {
      const jump = this.open(this.host(host.jumpId))
      session.jump = jump; jump.uses++; clearTimeout(jump.idle)
      const client = await this.wait(jump, signal)
      sock = await new Promise<Duplex>((resolve, reject) => client.forwardOut('127.0.0.1', 0, host.host, host.port, (error, channel) => error ? reject(new Error('跳板机无法连接目标服务器。 / The jump host could not reach ' + sshLabel(host) + ': ' + error.message)) : resolve(channel)))
    } else sock = host.proxy ? await proxyConnect(host.proxy, host.host, host.port, signal) : await tcpConnect(host.host, host.port, signal)
    return openSsh({ host, sock, signal, knownHosts: this.knownHosts, ask: question => this.ask(host, question, signal), agent: this.options.agent, identities: this.options.identities })
  }
  /** Waits for a connection; when the last waiter gives up, the attempt (and its open question) is cancelled. */
  private async wait(session: Session, signal?: AbortSignal): Promise<Client> {
    if (signal?.aborted) throw new SshCancelled()
    session.waiting++
    let aborted: (() => void) | undefined
    try {
      return await Promise.race([session.ready, ...(signal ? [new Promise<never>((_resolve, reject) => { aborted = () => reject(new SshCancelled()); signal.addEventListener('abort', aborted, { once: true }) })] : [])])
    } finally {
      if (aborted) signal?.removeEventListener('abort', aborted)
      if (!--session.waiting && !session.client && !session.closed) this.end(session)
    }
  }
  private dropped(session: Session) {
    if (session.closed) return
    session.closed = true
    session.abort.abort()
    clearTimeout(session.idle)
    for (const forward of session.forwards.values()) void forward.stop().catch(error => console.warn('[SSH] Forward cleanup:', message(error)))
    session.forwards.clear()
    if (this.sessions.get(session.host.id) === session) this.sessions.delete(session.host.id)
    this.retired.delete(session)
    if (session.jump) this.release(session.jump)
    this.changed()
  }
  /** What decides where a connection leads and who is signed in. */
  private route(host: SshHost, depth = 0): string {
    const jump = host.jumpId && depth < 8 ? this.hosts.find(item => item.id === host.jumpId) : undefined
    return JSON.stringify([host.host, host.port, host.user, host.auth, host.keyPath, host.proxy || null, host.jumpId, jump ? this.route(jump, depth + 1) : ''])
  }
  /** Terminals on the old connection go on; nothing new uses it and it closes with the last of them. */
  private retire(session: Session) {
    if (!session.client || !session.uses) { this.end(session); return }
    this.sessions.delete(session.host.id)
    this.retired.add(session)
    for (const id of [...session.forwards.keys()]) { const forward = session.forwards.get(id)!; session.forwards.delete(id); void forward.stop().catch(error => console.warn('[SSH] Forward cleanup:', message(error))); this.release(session) }
    this.changed()
  }
  private end(session: Session) { const client = session.client; this.dropped(session); client?.end() }
  private release(session: Session) {
    session.uses--
    if (session.uses > 0 || session.closed) return
    clearTimeout(session.idle)
    session.idle = setTimeout(() => { if (!session.uses && !session.waiting) this.end(session) }, this.options.idleClose ?? IDLE_CLOSE)
  }
  /** Runs work on the shared connection, which stays open while anything uses it and a minute after. */
  private async using<T>(id: unknown, work: (session: Session, client: Client) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const session = this.open(this.host(id))
    // Counted before the wait: a caller that gives up then still leaves the idle timer running.
    session.uses++; clearTimeout(session.idle)
    try { return await work(session, await this.wait(session, signal)) } finally { this.release(session) }
  }
  async connect(id: unknown): Promise<SshConnectionInfo> {
    return this.using(id, async session => { await this.info(session); this.startAutomatic(session); return this.describe(session) })
  }
  disconnect(id: unknown) { const session = this.sessions.get(sshId(id)); if (session) this.end(session) }

  private info(session: Session): Promise<RemoteInfo> {
    return session.info ||= this.probe(session.client!).then(info => { session.system = info.system; this.changed(); return info })
  }
  /** Restricted accounts and network devices refuse commands; they still get a plain terminal. */
  private async probe(client: Client): Promise<RemoteInfo> {
    const ask = (command: string) => runCommand(client, command, { timeout: 8000, limit: 4096 }).catch(error => { console.info('[SSH] Server probe:', message(error)); return undefined })
    const posix = await ask("sh -c 'printf \"\\036%s\\037%s\\037%s\\037\" \"$(uname -s 2>/dev/null)\" \"$SHELL\" \"$HOME\"'")
    const match = /\x1e([^\x1f]*)\x1f([^\x1f]*)\x1f([^\x1f]*)\x1f/.exec(posix?.stdout || '')
    if (match && match[1] && !/^(?:MINGW|MSYS|CYGWIN)/.test(match[1])) return { system: match[1], shell: match[2], home: match[3] }
    const windows = posix && await ask('cmd /c echo %OS%')
    return { system: windows?.stdout.includes('Windows_NT') ? 'Windows' : '', shell: '', home: '' }
  }

  // Terminals

  async shell(id: unknown, options: { cols: number; rows: number; directory: string }, signal?: AbortSignal): Promise<SshShell> {
    return this.using(id, async (session, client) => {
      const info = await this.info(session)
      const directory = options.directory && options.directory !== '~' ? options.directory : session.host.directory || '~'
      const command = remoteShellCommand(info.shell, directory)
      const pty = { term: 'xterm-256color', cols: options.cols, rows: options.rows, width: 0, height: 0 }
      const channel = command ? await openExec(client, command, { pty })
        : await new Promise<ClientChannel>((resolve, reject) => client.shell(pty, (error, stream) => error ? reject(new Error('服务器拒绝打开终端。 / The server refused a terminal: ' + error.message)) : resolve(stream)))
      if (signal?.aborted) { channel.close(); throw new SshCancelled() }
      session.uses++; session.terminals++
      this.startAutomatic(session)
      this.changed()
      channel.once('close', () => { session.terminals--; this.release(session); this.changed() })
      const shell = channelProcess(channel)
      // A shell without integration starts in the home folder; move it once it reads input.
      const typed = [...(!command && info.system && info.system !== 'Windows' && directory !== '~' ? ['cd -- ' + shellPath(directory)] : []), ...(session.host.startup ? [session.host.startup] : [])]
      if (typed.length) shell.write(typed.join('\r') + '\r')
      return { process: shell, integrated: !!command, system: info.system }
    }, signal)
  }

  // Port forwards

  private startAutomatic(session: Session) {
    for (const forward of session.host.forwards) if (forward.auto && !session.forwards.has(forward.id)) void this.runForward(session, forward).catch(error => console.warn('[SSH] Forward:', message(error)))
  }
  private async runForward(session: Session, forward: SshForward) {
    const existing = session.forwards.get(forward.id)
    if (existing && existing.info().status !== 'error') return
    // A forward keeps its connection open until it is stopped, also after an error the user still has to see.
    if (!existing) session.uses++
    const running = new RunningForward(forward, session.client!, this.changed)
    session.forwards.set(forward.id, running)
    this.changed()
    await running.start()
  }
  async startForward(id: unknown, value: unknown) {
    const forward = validateSshForward(value)
    await this.using(id, session => this.runForward(session, forward))
  }
  async stopForward(id: unknown, forwardId: unknown) {
    const session = this.sessions.get(sshId(id)), forward = session?.forwards.get(sshId(forwardId, 'port forward'))
    if (!session || !forward) return
    session.forwards.delete(forward.forward.id)
    await forward.stop()
    this.release(session); this.changed()
  }

  // Files

  private sftp(session: Session): Promise<SFTPWrapper> {
    return session.sftp ||= files.openSftp(session.client!).then(sftp => { sftp.once('close', () => { session.sftp = undefined }); return sftp }).catch(error => { session.sftp = undefined; throw error })
  }
  private withFiles<T>(id: unknown, work: (sftp: SFTPWrapper) => Promise<T>) { return this.using(id, async session => work(await this.sftp(session))) }
  list(id: unknown, target: unknown) { return this.withFiles(id, sftp => files.listRemote(sftp, boundedText(target, 'remote path', 4096))) }
  /** Follows links, so a caller can check the real location against the folder it is allowed to use. */
  describePath(id: unknown, target: unknown) {
    return this.withFiles(id, async sftp => {
      const resolved = await files.resolveRemote(sftp, boundedText(target, 'remote path', 4096)), info = await files.statRemote(sftp, resolved)
      return { path: resolved, directory: info.isDirectory(), file: info.isFile(), size: info.size }
    })
  }
  readText(id: unknown, target: unknown) { return this.withFiles(id, sftp => files.readRemoteText(sftp, remotePath(target))) }
  writeText(id: unknown, target: unknown, content: unknown, revision: unknown) {
    const text = boundedText(content, 'file content', 4 * 1024 * 1024), expected = boundedText(revision, 'file revision', 80)
    return this.withFiles(id, sftp => files.writeRemoteText(sftp, remotePath(target), text, expected))
  }
  makeDirectory(id: unknown, target: unknown, parents = false) { return this.withFiles(id, sftp => parents ? files.makeRemoteDirectories(sftp, remotePath(target)) : files.makeRemoteDirectory(sftp, remotePath(target))) }
  renamePath(id: unknown, from: unknown, to: unknown) { return this.withFiles(id, sftp => files.renameRemote(sftp, remotePath(from), remotePath(to))) }
  removePath(id: unknown, target: unknown) { return this.withFiles(id, sftp => files.removeRemote(sftp, remotePath(target))) }
  changeMode(id: unknown, target: unknown, mode: unknown) {
    if (!Number.isInteger(mode) || (mode as number) < 0 || (mode as number) > 0o7777) throw new Error('Invalid file mode')
    return this.withFiles(id, sftp => files.chmodRemote(sftp, remotePath(target), mode as number))
  }
  async upload(id: unknown, localPaths: unknown, directory: unknown, overwrite: unknown): Promise<SshTransfer | { conflicts: string[] }> {
    const sources = absolutePaths(localPaths), target = remotePath(directory)
    if (new Set(sources.map(source => path.basename(source))).size !== sources.length) throw new Error('所选文件中有同名项目。 / Two of these items have the same name.')
    if (overwrite !== true) {
      const conflicts = await this.withFiles(id, sftp => files.uploadConflicts(sftp, sources, target))
      if (conflicts.length) return { conflicts }
    }
    return this.transfer(id, 'upload', sources.map(source => path.basename(source)), target, (sftp, job) => files.uploadPaths(sftp, sources, target, job))
  }
  download(id: unknown, remotePaths: unknown, directory: unknown): SshTransfer {
    if (!Array.isArray(remotePaths) || !remotePaths.length || remotePaths.length > 200) throw new Error('Select 1–200 remote items')
    const sources = remotePaths.map(item => remotePath(item)), [target] = absolutePaths([directory])
    return this.transfer(id, 'download', sources.map(source => source.split('/').pop() || '/'), target, (sftp, job) => files.downloadPaths(sftp, sources, target, job))
  }
  private transfer(id: unknown, direction: SshTransfer['direction'], names: string[], target: string, run: (sftp: SFTPWrapper, job: files.TransferJob) => Promise<unknown>): SshTransfer {
    const host = this.host(id), abort = new AbortController()
    const transfer: { info: SshTransfer; abort: AbortController } = { abort, info: { id: randomUUID(), hostId: host.id, direction, target, name: names[0] + (names.length > 1 ? ' +' + (names.length - 1) : ''),
      status: 'running', bytes: 0, total: 0, files: 0, filesDone: 0, current: '', error: '', startedAt: Date.now(), endedAt: 0 } }
    this.transfers.set(transfer.info.id, transfer)
    for (const [key, item] of this.transfers) if (this.transfers.size > MAX_TRANSFERS && item.info.status !== 'running') this.transfers.delete(key)
    const update = (change: Partial<SshTransfer>) => { transfer.info = { ...transfer.info, ...change }; this.changed() }
    void this.using(host.id, async session => {
      // Its own channel, so browsing stays responsive meanwhile.
      const sftp = await files.openSftp(session.client!)
      try { await run(sftp, { update, progress: bytes => update({ bytes }), signal: abort.signal }) } finally { sftp.end() }
    }, abort.signal).then(() => update({ status: 'done', current: '', endedAt: Date.now() }),
      error => update(abort.signal.aborted ? { status: 'cancelled', current: '', endedAt: Date.now() } : { status: 'error', error: message(error), endedAt: Date.now() }))
    this.changed()
    return { ...transfer.info }
  }
  cancelTransfer(id: string) { this.transfers.get(id)?.abort.abort() }
  clearTransfers() { for (const [key, item] of this.transfers) if (item.info.status !== 'running') this.transfers.delete(key); this.changed() }

  // Commands

  async stats(id: unknown): Promise<RemoteStats> {
    return this.using(id, async (_session, client) => {
      const result = await runCommand(client, STATS_COMMAND, { timeout: 15000, limit: 64 * 1024 })
      if (result.code === 3) throw new Error('暂只支持 Linux 和 macOS 服务器的资源监控。 / Monitoring supports Linux and macOS servers.')
      return parseStats(result.stdout)
    })
  }
  /** Runs a command for an agent tool in `directory`. `execId` lets `cancelCommand` stop it. */
  async exec(id: unknown, input: { command: string; directory: string; timeout: number; execId: string; stdin?: string }): Promise<RemoteExecResult> {
    const command = boundedText(input?.command, 'remote command', 100000, true), directory = remotePath(input.directory), execId = boundedText(input.execId, 'command ID', 80, true)
    if (!Number.isInteger(input.timeout) || input.timeout < 1000 || input.timeout > 30 * 60 * 1000) throw new Error('Invalid command timeout')
    const stdin = input.stdin === undefined ? undefined : boundedText(input.stdin, 'command input', 4 * 1024 * 1024)
    const abort = new AbortController()
    this.commands.set(execId, abort)
    try {
      return await this.using(id, async (session, client) => {
        const info = await this.info(session)
        if (!info.system || info.system === 'Windows') throw new Error('这台服务器不支持远程命令工具（需要 POSIX shell）。 / Remote commands need a server with a POSIX shell.')
        return runCommand(client, "sh -c 'cd -- \"$1\" || exit 1; if command -v bash >/dev/null 2>&1; then exec bash -lc \"$2\"; else exec sh -lc \"$2\"; fi' dwm " + shellQuote(directory) + ' ' + shellQuote(command), { timeout: input.timeout, signal: abort.signal, input: stdin, limit: 200000 })
      }, abort.signal)
    } finally { this.commands.delete(execId) }
  }
  cancelCommand(execId: string) { this.commands.get(execId)?.abort() }

  async dispose() {
    this.disposed = true
    clearTimeout(this.statusTimer)
    for (const transfer of this.transfers.values()) transfer.abort.abort()
    for (const command of this.commands.values()) command.abort()
    for (const question of [...this.questions.values()]) question.settle(new SshCancelled())
    for (const session of [...this.sessions.values(), ...this.retired]) this.end(session)
  }
}
function absolutePaths(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 200) throw new Error('Select 1–200 local items')
  return value.map(item => { const file = boundedText(item, 'local path', 4096, true); if (!path.isAbsolute(file)) throw new Error('Local paths must be absolute'); return path.normalize(file) })
}
