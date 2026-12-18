import os from 'node:os'
import type { Duplex } from 'node:stream'
import ssh2, { type Client, type ClientChannel, type ConnectConfig, type ExecOptions as SshExecOptions } from 'ssh2'
import type { SshHost } from '../../shared/ssh.ts'
import { sshLabel } from '../../shared/ssh.ts'
import { agentAddress, authHandler, SshCancelled, type SshAsk } from './auth.ts'
import { fingerprint, hostKeyType, type KnownHosts } from './knownHosts.ts'

const HANDSHAKE_TIMEOUT = 25000
const HOST_KEY_ALGORITHMS = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa']
/** Ask first for the kind of key on record, so a server offering several is compared, not asked about again. */
export function hostKeyAlgorithms(known: readonly string[]): string[] {
  const type = (algorithm: string) => algorithm.startsWith('rsa-') ? 'ssh-rsa' : algorithm
  return [...HOST_KEY_ALGORITHMS].sort((a, b) => Number(known.includes(type(b))) - Number(known.includes(type(a))))
}

export interface OpenSshOptions {
  host: SshHost; sock: Duplex; knownHosts: KnownHosts; ask: SshAsk
  agent?: string; identities?: string[]; signal?: AbortSignal
}
/** Signs in over an open socket. Time the user spends on a question does not count against the handshake. */
export async function openSsh(options: OpenSshOptions): Promise<Client> {
  const { host, sock, knownHosts, signal } = options
  const username = host.user || os.userInfo().username
  const known = await knownHosts.types(host.host, host.port)
  const client = new ssh2.Client()
  let questions = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let settled = false
  return new Promise<Client>((resolve, reject) => {
    let failure: Error | undefined
    const settle = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer); signal?.removeEventListener('abort', aborted)
      client.off('error', failed); client.off('close', closed)
      if (!error) { resolve(client); return }
      client.on('error', () => {}); client.end(); sock.destroy(); reject(error)
    }
    const arm = () => { clearTimeout(timer); if (!settled && !questions) timer = setTimeout(() => settle(new Error('服务器没有响应 SSH 握手。 / The server did not answer the SSH handshake: ' + sshLabel(host))), HANDSHAKE_TIMEOUT) }
    const ask: SshAsk = async question => {
      questions++; clearTimeout(timer)
      try { return await options.ask(question) } finally { questions--; arm() }
    }
    const auth = authHandler(host, username, ask, { agent: options.agent ?? agentAddress(), identities: options.identities })
    const failed = (error: Error & { level?: string }) => {
      // ssh2 reports an unusable agent this way and then goes on with the next method.
      if (error.level === 'agent') { console.warn('[SSH] Agent:', error.message); return }
      settle(failure || auth.result.failure || (error.level === 'client-authentication' ? signInError(host, username, auth.result.methods) : new Error('SSH 连接失败。 / SSH connection failed: ' + error.message)))
    }
    const closed = () => settle(failure || auth.result.failure || new Error('服务器关闭了连接。 / The server closed the connection: ' + sshLabel(host)))
    const aborted = () => settle(new SshCancelled())
    const verify = async (key: Buffer) => {
      const verdict = await knownHosts.check(host.host, host.port, key)
      if (verdict.status === 'known') return true
      if (verdict.status === 'revoked') throw new Error('此服务器密钥已被标记为吊销，已拒绝连接。 / This server key is marked as revoked.')
      const reply = await ask({ kind: verdict.status === 'changed' ? 'host-key-changed' : 'host-key', attempt: 1, keyType: hostKeyType(key), fingerprint: fingerprint(key),
        ...(verdict.status === 'changed' ? { previousFingerprint: verdict.previous } : {}) })
      if (!reply.accept) throw new SshCancelled()
      await knownHosts.trust(host.host, host.port, key)
      return true
    }
    if (signal?.aborted) { aborted(); return }
    signal?.addEventListener('abort', aborted, { once: true })
    client.on('error', failed).on('close', closed).once('ready', () => settle())
    arm()
    client.connect({
      sock, username, readyTimeout: 0, keepaliveInterval: host.keepAlive * 1000, keepaliveCountMax: 3,
      algorithms: { serverHostKey: hostKeyAlgorithms(known) as never },
      hostVerifier: (key: Buffer, accept: (ok: boolean) => void) => {
        void verify(Buffer.from(key)).catch(error => { failure = error instanceof Error ? error : new Error(String(error)); return false }).then(accept)
      },
      authHandler: auth.handler as unknown as ConnectConfig['authHandler'],
    })
  })
}
function signInError(host: SshHost, username: string, methods: string[]) {
  const offered = methods.filter(method => method !== 'none').join(', ')
  return new Error('登录失败，请检查用户名、密钥或密码。 / Sign-in failed for ' + username + ' on ' + sshLabel(host) + (offered ? ' (server accepts: ' + offered + ')' : ''))
}

/** Quote for a POSIX shell. */
export const shellQuote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'"
/** `~` stays unquoted so the remote shell expands it. */
export const shellPath = (value: string) => /^~(\/|$)/.test(value) ? '~' + (value.length > 1 ? shellQuote(value.slice(1)) : '') : shellQuote(value)

export const openExec = (client: Client, command: string, options: SshExecOptions = {}): Promise<ClientChannel> =>
  new Promise((resolve, reject) => client.exec(command, options, (error, channel) => error ? reject(error) : resolve(channel)))

export interface ExecOptions { input?: string; timeout?: number; limit?: number; signal?: AbortSignal; onData?: (stream: 'stdout' | 'stderr', data: string) => void }
export interface ExecOutcome { code: number | null; signal: string; stdout: string; stderr: string; timedOut: boolean; truncated: boolean }
/** Runs one command to completion. Output past `limit` characters per stream is dropped from the middle. */
export async function runCommand(client: Client, command: string, options: ExecOptions = {}): Promise<ExecOutcome> {
  const limit = options.limit ?? 256 * 1024
  const channel = await openExec(client, command)
  return new Promise((resolve, reject) => {
    const output = { stdout: new BoundedText(limit), stderr: new BoundedText(limit) }
    const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() }
    let code: number | null = null, signal = '', timedOut = false
    const stop = () => { try { channel.signal('TERM') } catch { /* not every server supports signals */ } channel.close() }
    const timer = options.timeout ? setTimeout(() => { timedOut = true; stop() }, options.timeout) : undefined
    const aborted = () => { clearTimeout(timer); stop(); reject(new SshCancelled()) }
    const collect = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
      const text = decoders[stream].decode(chunk, { stream: true })
      output[stream].add(text); options.onData?.(stream, text)
    }
    if (options.signal?.aborted) { aborted(); return }
    options.signal?.addEventListener('abort', aborted, { once: true })
    channel.on('data', collect('stdout')); channel.stderr.on('data', collect('stderr'))
    channel.on('exit', (exitCode: number | null, exitSignal?: string) => { code = exitCode; signal = exitSignal || '' })
    channel.on('error', (error: Error) => { clearTimeout(timer); reject(error) })
    channel.on('close', () => {
      clearTimeout(timer); options.signal?.removeEventListener('abort', aborted)
      resolve({ code, signal, stdout: output.stdout.text(), stderr: output.stderr.text(), timedOut, truncated: output.stdout.dropped || output.stderr.dropped })
    })
    channel.end(options.input ?? '')
  })
}
/** Keeps the beginning and the end of long output: errors are usually last, context first. */
export class BoundedText {
  private head = ''
  private tail = ''
  dropped = false
  private readonly limit: number
  constructor(limit: number) { this.limit = limit }
  add(text: string) {
    const half = Math.floor(this.limit / 2)
    if (!this.dropped && this.head.length + text.length <= this.limit) { this.head += text; return }
    if (!this.dropped) { this.dropped = true; this.tail = this.head.slice(half); this.head = this.head.slice(0, half) }
    this.tail = (this.tail + text).slice(-half)
  }
  text() { return this.dropped ? this.head + '\n… [output truncated] …\n' + this.tail : this.head }
}
