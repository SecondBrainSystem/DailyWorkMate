import net, { type Server, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import type { Client, TcpConnectionDetails } from 'ssh2'
import type { SshForward, SshForwardStatus } from '../../shared/ssh.ts'

const join = (a: Duplex, b: Duplex) => {
  const close = () => { a.destroy(); b.destroy() }
  a.on('error', close).on('close', close); b.on('error', close).on('close', close)
  a.pipe(b); b.pipe(a)
}
const forwardOut = (client: Client, socket: Socket, host: string, port: number): Promise<Duplex> => new Promise((resolve, reject) =>
  client.forwardOut(socket.remoteAddress || '127.0.0.1', socket.remotePort || 0, host, port, (error, channel) => error ? reject(error) : resolve(channel)))

/** Enough of SOCKS5 for browsers and tools: no sign-in (the listener is loopback only), CONNECT only. */
export async function socksRequest(socket: Socket): Promise<{ host: string; port: number; reply: (code: number) => void }> {
  let buffered = Buffer.alloc(0)
  const need = async (length: number) => {
    while (buffered.length < length) {
      const chunk = await new Promise<Buffer>((resolve, reject) => {
        const data = (value: Buffer) => { done(); resolve(value) }, fail = () => { done(); reject(new Error('SOCKS client disconnected')) }
        const timer = setTimeout(fail, 15000)
        const done = () => { clearTimeout(timer); socket.pause(); socket.off('data', data); socket.off('error', fail); socket.off('close', fail) }
        socket.once('data', data); socket.once('error', fail); socket.once('close', fail); socket.resume()
      })
      buffered = Buffer.concat([buffered, chunk])
      if (buffered.length > 4096) throw new Error('Invalid SOCKS request')
    }
  }
  const take = async (length: number) => { await need(length); const value = buffered.subarray(0, length); buffered = buffered.subarray(length); return value }
  const [version, count] = await take(2)
  if (version !== 5) throw new Error('Only SOCKS5 is supported')
  const methods = await take(count)
  if (!methods.includes(0)) { socket.end(Buffer.from([5, 0xff])); throw new Error('The SOCKS client requires a sign-in') }
  socket.write(Buffer.from([5, 0]))
  const [, command, , addressType] = await take(4)
  const reply = (code: number) => { socket.write(Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0])) }
  let host: string
  if (addressType === 1) host = [...await take(4)].join('.')
  else if (addressType === 3) host = (await take((await take(1))[0])).toString('latin1')
  else if (addressType === 4) { const bytes = await take(16); host = Array.from({ length: 8 }, (_, index) => bytes.readUInt16BE(index * 2).toString(16)).join(':') }
  else { reply(8); throw new Error('Invalid SOCKS address') }
  const port = (await take(2)).readUInt16BE(0)
  if (command !== 1) { reply(7); throw new Error('Only SOCKS CONNECT is supported') }
  if (buffered.length) socket.unshift(buffered)
  return { host, port, reply }
}

/** One running port forward. Listeners on this computer accept only local programs. */
export class RunningForward {
  private server: Server | undefined
  private sockets = new Set<Duplex>()
  private status: SshForwardStatus['status'] = 'starting'
  private error = ''
  private remoteHandler: ((details: TcpConnectionDetails, accept: () => Duplex, reject: () => void) => void) | undefined
  readonly forward: SshForward
  private readonly client: Client
  private readonly changed: () => void
  constructor(forward: SshForward, client: Client, changed: () => void) { this.forward = forward; this.client = client; this.changed = changed }
  info(): SshForwardStatus { return { id: this.forward.id, status: this.status, error: this.error, connections: this.sockets.size, bindPort: this.forward.bindPort } }
  async start(): Promise<void> {
    try { await (this.forward.type === 'remote' ? this.startRemote() : this.startLocal()); this.status = 'active' }
    catch (error) {
      this.status = 'error'
      const code = (error as NodeJS.ErrnoException).code
      this.error = code === 'EADDRINUSE' ? '端口 ' + this.forward.bindPort + ' 已被占用。 / Port ' + this.forward.bindPort + ' is already in use.'
        : code === 'EACCES' ? '没有权限使用端口 ' + this.forward.bindPort + '。 / No permission to use port ' + this.forward.bindPort + '.' : error instanceof Error ? error.message : String(error)
      throw new Error(this.error)
    } finally { this.changed() }
  }
  private track(socket: Duplex) {
    this.sockets.add(socket); this.changed()
    socket.once('close', () => { this.sockets.delete(socket); this.changed() })
  }
  private startLocal() {
    const { type, targetHost, targetPort, bindPort } = this.forward
    const server = net.createServer(socket => {
      this.track(socket)
      socket.on('error', () => {})
      void (async () => {
        const request = type === 'dynamic' ? await socksRequest(socket) : { host: targetHost, port: targetPort, reply: undefined }
        try { const channel = await forwardOut(this.client, socket, request.host, request.port); request.reply?.(0); join(socket, channel) }
        catch (error) { request.reply?.(5); socket.end(); console.warn('[SSH] Forwarded connection failed:', error instanceof Error ? error.message : String(error)) }
      })().catch(error => { socket.destroy(); console.warn('[SSH] SOCKS request:', error instanceof Error ? error.message : String(error)) })
    })
    this.server = server
    return new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(bindPort, '127.0.0.1', () => { server.off('error', reject); server.on('error', error => console.error('[SSH] Forward:', error.message)); resolve() }) })
  }
  private async startRemote() {
    const { bindPort, targetHost, targetPort } = this.forward
    this.remoteHandler = (details, accept, reject) => {
      if (details.destPort !== bindPort) return
      const socket = net.connect({ host: targetHost, port: targetPort })
      const refused = () => { try { reject() } catch { /* already answered */ } }
      socket.once('error', refused)
      socket.once('connect', () => { socket.off('error', refused); this.track(socket); join(socket, accept()) })
    }
    this.client.on('tcp connection', this.remoteHandler as never)
    try { await new Promise<void>((resolve, reject) => this.client.forwardIn('127.0.0.1', bindPort, error => error ? reject(new Error('服务器拒绝了远程转发。 / The server refused this remote forward: ' + error.message)) : resolve())) }
    catch (error) {
      // Otherwise the next try would answer every connection twice.
      this.client.off('tcp connection', this.remoteHandler as never); this.remoteHandler = undefined
      throw error
    }
  }
  async stop() {
    if (this.remoteHandler) {
      this.client.off('tcp connection', this.remoteHandler as never)
      await new Promise<void>(resolve => { const timer = setTimeout(resolve, 2000); try { this.client.unforwardIn('127.0.0.1', this.forward.bindPort, () => { clearTimeout(timer); resolve() }) } catch { clearTimeout(timer); resolve() } })
    }
    const server = this.server
    this.server = undefined
    const closed = server?.listening ? new Promise<void>(resolve => server.close(() => resolve())) : undefined
    for (const socket of this.sockets) socket.destroy()
    await closed
  }
}
