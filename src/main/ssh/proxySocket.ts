import net, { type Socket } from 'node:net'
import type { SshProxy } from '../../shared/ssh.ts'

const CONNECT_TIMEOUT = 20000
const fail = (text: string) => new Error(text)

export function tcpConnect(host: string, port: number, signal?: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port })
    const settle = (error?: Error) => {
      clearTimeout(timer); signal?.removeEventListener('abort', aborted)
      socket.off('error', settle); socket.off('connect', connected)
      if (error) { socket.on('error', () => {}); socket.destroy(); reject(describe(error, host, port)) } else resolve(socket)
    }
    const connected = () => { socket.setNoDelay(true); settle() }
    const aborted = () => settle(fail('已取消连接。 / The connection was cancelled.'))
    const timer = setTimeout(() => settle(Object.assign(fail('timeout'), { code: 'ETIMEDOUT' })), CONNECT_TIMEOUT)
    if (signal?.aborted) { aborted(); return }
    signal?.addEventListener('abort', aborted, { once: true })
    socket.once('error', settle); socket.once('connect', connected)
  })
}
function describe(error: Error, host: string, port: number): Error {
  const code = (error as NodeJS.ErrnoException).code
  const at = host + ':' + port
  if (code === 'ECONNREFUSED') return fail('服务器拒绝连接，请检查端口和 SSH 服务。 / Connection refused: ' + at)
  if (code === 'ETIMEDOUT' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return fail('连接超时，请检查网络和地址。 / Could not reach ' + at)
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return fail('找不到服务器地址。 / Unknown host name: ' + host)
  return error
}

/** Reads exactly as much as each handshake step needs; anything after it stays in the socket for SSH. */
function reader(socket: Socket) {
  let buffered = Buffer.alloc(0)
  return async (enough: (data: Buffer) => number): Promise<Buffer> => {
    const deadline = Date.now() + CONNECT_TIMEOUT
    while (true) {
      const length = enough(buffered)
      if (length > 0 && buffered.length >= length) {
        const result = buffered.subarray(0, length), rest = buffered.subarray(length)
        buffered = Buffer.alloc(0)
        if (rest.length) socket.unshift(rest)
        return result
      }
      if (buffered.length > 16384) throw fail('The proxy sent an invalid reply')
      const chunk = socket.read() as Buffer | null
      if (chunk) { buffered = Buffer.concat([buffered, chunk]); continue }
      await new Promise<void>((resolve, reject) => {
        const done = (error?: Error) => { clearTimeout(timer); socket.off('readable', readable); socket.off('end', ended); socket.off('error', done); if (error) reject(error); else resolve() }
        const readable = () => done(), ended = () => done(fail('代理关闭了连接。 / The proxy closed the connection.'))
        const timer = setTimeout(() => done(fail('代理没有响应。 / The proxy did not answer.')), Math.max(1, deadline - Date.now()))
        socket.once('readable', readable); socket.once('end', ended); socket.once('error', done)
      })
    }
  }
}
const SOCKS_ERRORS = ['', 'general failure', 'connection not allowed', 'network unreachable', 'host unreachable', 'connection refused', 'TTL expired', 'command not supported', 'address type not supported']

/** Opens a TCP connection through a SOCKS5 or HTTP CONNECT proxy; the proxy resolves the host name. */
export async function proxyConnect(proxy: SshProxy, host: string, port: number, signal?: AbortSignal): Promise<Socket> {
  const socket = await tcpConnect(proxy.host, proxy.port, signal)
  const cancel = () => socket.destroy()
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    const read = reader(socket)
    if (proxy.type === 'socks5') {
      socket.write(Buffer.from([5, 1, 0]))
      const greeting = await read(() => 2)
      if (greeting[0] !== 5 || greeting[1] !== 0) throw fail('SOCKS5 代理需要登录，暂不支持。 / This SOCKS5 proxy requires a sign-in, which is not supported.')
      const name = Buffer.from(host)
      socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]))
      const reply = await read(data => data.length < 5 ? 0 : data[3] === 1 ? 10 : data[3] === 4 ? 22 : 7 + data[4])
      if (reply[1] !== 0) throw fail('代理无法连接服务器。 / The proxy could not reach the server: ' + (SOCKS_ERRORS[reply[1]] || 'error ' + reply[1]))
    } else {
      const target = (host.includes(':') ? '[' + host + ']' : host) + ':' + port
      socket.write('CONNECT ' + target + ' HTTP/1.1\r\nHost: ' + target + '\r\n\r\n')
      const reply = (await read(data => { const end = data.indexOf('\r\n\r\n'); return end < 0 ? 0 : end + 4 })).toString('latin1')
      if (!/^HTTP\/1\.[01] 2\d\d/.test(reply)) throw fail('代理无法连接服务器。 / The proxy could not reach the server: ' + reply.split('\r\n')[0].slice(0, 200))
    }
    return socket
  } catch (error) { socket.on('error', () => {}); socket.destroy(); throw error }
  finally { signal?.removeEventListener('abort', cancel) }
}
