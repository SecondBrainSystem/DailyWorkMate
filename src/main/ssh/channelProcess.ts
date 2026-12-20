import { EventEmitter } from 'node:events'
import type { ClientChannel } from 'ssh2'
import type { TerminalProcess } from '../companion/terminalProcess.ts'

/** The connection went away underneath the shell, as `ssh` reports it. */
export const CONNECTION_LOST = 255

/** An SSH channel with a terminal, in the shape the terminal host uses for local shells. */
export function channelProcess(channel: ClientChannel): TerminalProcess {
  const events = new EventEmitter()
  const decoder = new TextDecoder()
  let exitCode = CONNECTION_LOST, closed = false, resolveExit!: () => void
  const exited = new Promise<void>(resolve => { resolveExit = resolve })
  // Output can arrive before the host attaches its listener.
  let early: string[] | undefined = []
  const emit = (data: string) => { if (!data) return; if (early) early.push(data); else events.emit('data', data) }
  const decode = (chunk: Buffer) => emit(decoder.decode(chunk, { stream: true }))
  channel.on('data', decode)
  channel.stderr.on('data', decode)
  channel.on('exit', (code: number | null) => { exitCode = code ?? 1 })
  channel.on('error', (error: Error) => emit('\r\n' + error.message + '\r\n'))
  channel.on('close', () => {
    if (closed) return
    closed = true
    events.emit('exit', { exitCode })
    resolveExit()
  })
  const close = async () => {
    if (closed) return
    channel.close()
    let timer: ReturnType<typeof setTimeout> | undefined
    // A server that never confirms must not keep the app from closing the tab.
    await Promise.race([exited, new Promise<void>(resolve => { timer = setTimeout(resolve, 3000) })])
    clearTimeout(timer)
  }
  return {
    exited, close, shellPid: async () => undefined,
    write: data => { if (closed) throw new Error('Terminal process has exited'); channel.write(data) },
    resize: (cols, rows) => { if (!closed) channel.setWindow(rows, cols, 0, 0) },
    kill: () => { void close() },
    onData: listener => {
      events.on('data', listener)
      const pending = early
      early = undefined
      if (pending?.length) events.emit('data', pending.join(''))
      return { dispose: () => events.off('data', listener) }
    },
    onExit: listener => {
      events.on('exit', listener)
      if (closed) queueMicrotask(() => events.emit('exit', { exitCode }))
      return { dispose: () => events.off('exit', listener) }
    },
  }
}
