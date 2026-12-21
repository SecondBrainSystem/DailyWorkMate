/**
 * fetch() through a short-lived Bun child process.
 *
 * OpenCode's free tier admits only the TLS/HTTP client of its own CLI, which is a Bun executable: on
 * 2026-12-07 the identical request bytes were answered 200 from Bun and 429 FreeUsageLimitError from Node
 * (https and fetch alike) and from mitmproxy. The OpenCode runtime this app already ships is a Bun
 * single-file executable, and `BUN_BE_BUN=1` runs such an executable as Bun itself, so no extra download
 * is needed. An installed Bun works as well.
 *
 * Protocol: the request goes to the child's stdin as one JSON document (body base64); stdout carries one
 * JSON metadata line, then the raw response bytes. Nothing from the request reaches the command line, and
 * the child's stderr is never shown (it could echo the request). No retries; abort kills the child.
 *
 * Design after Ebony-Vinyl/dsh-our-free-model (MIT): src/bun-fetch.js (`bunFetch`, `findBunExecutable`);
 * written anew for this app.
 */
import { spawn } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { PassThrough, Readable } from 'node:stream'

const WORKER = [
  "import { Readable } from 'node:stream'",
  "import { pipeline } from 'node:stream/promises'",
  'const chunks = []',
  'for await (const chunk of process.stdin) chunks.push(chunk)',
  "const request = JSON.parse(Buffer.concat(chunks).toString('utf8'))",
  "const init = { method: request.method, headers: request.headers, redirect: 'error' }",
  "if (typeof request.body === 'string') init.body = Buffer.from(request.body, 'base64')",
  'let response, failure',
  "try { response = await fetch(request.url, init) } catch (error) { failure = String(error?.code || error?.name || 'FetchError') }",
  "const skip = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'trailer', 'upgrade'])",
  'const head = Buffer.from(JSON.stringify(failure ? { error: failure } : { status: response.status, statusText: response.statusText,',
  '  headers: [...response.headers].filter(([key]) => !skip.has(key.toLowerCase())) }) + String.fromCharCode(10))',
  'await pipeline(Readable.from((async function* () { yield head; if (response?.body) for await (const chunk of response.body) yield chunk })()), process.stdout)',
].join('\n')

const MAX_HEAD = 1024 * 1024
const DROPPED_HEADERS = ['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'trailer', 'upgrade']

/** A transport failure with an HTTP status for the caller's error reply. */
export class BunFetchError extends Error {
  constructor(message: string, readonly status = 502) { super(message); this.name = 'BunFetchError' }
}

let configured: (() => string | undefined) | undefined

/** The app's own OpenCode runtime (a Bun executable); set once the companion services know where it is. */
export function configureBunRuntime(resolve: () => string | undefined): void { configured = resolve }

function usable(candidate: string | undefined, platform: string): string | undefined {
  if (!candidate) return undefined
  try {
    const file = path.resolve(candidate)
    // Never a shell shim (`.cmd`, `.ps1`): those would run through a shell.
    if (platform === 'win32' && !file.toLowerCase().endsWith('.exe')) return undefined
    if (!statSync(file).isFile()) return undefined
    accessSync(file, constants.X_OK)
    return file
  } catch { return undefined }
}

/** An explicit `DAILYWORKMATE_BUN`, the app's OpenCode runtime, then an installed Bun. Nothing is downloaded. */
export function findBunRuntime(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform, home = homedir()): string | undefined {
  const name = platform === 'win32' ? 'bun.exe' : 'bun'
  const candidates = [
    env.DAILYWORKMATE_BUN,
    configured?.(),
    env.BUN_INSTALL && path.join(env.BUN_INSTALL, 'bin', name),
    path.join(home, '.bun', 'bin', name),
    ...(env.PATH || env.Path || '').split(platform === 'win32' ? ';' : ':').filter(Boolean).map(directory => path.join(directory.replace(/^"|"$/g, ''), name)),
  ]
  for (const candidate of candidates) {
    const file = usable(candidate, platform)
    if (file) return file
  }
  return undefined
}

export const BUN_MISSING_MESSAGE = 'OpenCode 免费通道需要 Bun 运行时：未找到应用内置的 OpenCode 运行时，也未找到已安装的 Bun。请在“设置 → 关于”中安装或更新 OpenCode 运行时（或安装 Bun）后重试。'
  + ' / The OpenCode free lane needs a Bun runtime: neither the bundled OpenCode runtime nor an installed Bun was found. Install or update the OpenCode runtime in the Assistant (or install Bun) and retry.'

type BunInit = { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal | null; redirect?: string }

/** Same contract as `fetch` for string bodies; redirects are errors. */
export function bunFetch(url: string | URL, init: BunInit = {}, executable = findBunRuntime()): Promise<Response> {
  const { signal } = init
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Request aborted'))
  if (!executable) return Promise.reject(new BunFetchError(BUN_MISSING_MESSAGE, 503))
  const payload = JSON.stringify({ url: String(url), method: init.method || 'GET', headers: Object.entries(init.headers ?? {}),
    body: typeof init.body === 'string' ? Buffer.from(init.body, 'utf8').toString('base64') : null })
  return new Promise<Response>((resolve, reject) => {
    let settled = false, finished = false
    let body: PassThrough | undefined
    let head: Buffer | null = Buffer.alloc(0)
    const child = spawn(executable, ['--no-install', '-e', WORKER], {
      cwd: path.dirname(executable), env: { ...process.env, BUN_BE_BUN: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    })
    const kill = () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') }
    const fail = (error: Error) => {
      if (finished) return
      finished = true
      if (!settled) { settled = true; reject(error) }
      body?.destroy(error)
      kill()
    }
    const onAbort = () => fail(signal?.reason instanceof Error ? signal.reason : new Error('Request aborted'))
    signal?.addEventListener('abort', onAbort, { once: true })
    child.once('error', () => fail(new BunFetchError('无法启动 Bun 运行时。 / The Bun runtime could not be started.', 503)))
    child.stdin.on('error', () => fail(new BunFetchError('Bun 运行时未接收请求。 / The Bun runtime did not accept the request.')))
    child.stdout.on('error', () => fail(new BunFetchError('Bun 运行时输出中断。 / The Bun runtime output failed.')))
    child.stderr.resume()
    child.once('close', code => {
      signal?.removeEventListener('abort', onAbort)
      if (finished) return
      if (!settled || code !== 0) { fail(new BunFetchError('上游连接在完成前中断。 / The upstream connection ended before completion.')); return }
      finished = true
      body?.end()
    })
    const onData = (chunk: Buffer) => {
      if (finished || !head) return
      head = Buffer.concat([head, chunk])
      const newline = head.indexOf(10)
      if (newline < 0) { if (head.length > MAX_HEAD) fail(new BunFetchError('Bun 运行时响应头无效。 / Invalid Bun runtime response.')); return }
      child.stdout.off('data', onData)
      child.stdout.pause()
      let meta: any
      try { meta = JSON.parse(head.subarray(0, newline).toString('utf8')) } catch { fail(new BunFetchError('Bun 运行时响应头无效。 / Invalid Bun runtime response.')); return }
      const rest = head.subarray(newline + 1)
      head = null
      if (typeof meta?.error === 'string') {
        fail(new BunFetchError(`无法连接上游（${meta.error.slice(0, 80)}）。 / Could not reach the upstream (${meta.error.slice(0, 80)}).`))
        return
      }
      if (!Number.isInteger(meta?.status) || meta.status < 200 || meta.status > 599 || !Array.isArray(meta.headers)) {
        fail(new BunFetchError('Bun 运行时响应头无效。 / Invalid Bun runtime response.'))
        return
      }
      const headers = new Headers((meta.headers as unknown[]).filter((pair): pair is [string, string] =>
        Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && typeof pair[1] === 'string'))
      for (const name of DROPPED_HEADERS) headers.delete(name)
      settled = true
      if ([204, 205, 304].includes(meta.status) || init.method?.toUpperCase() === 'HEAD') {
        resolve(new Response(null, { status: meta.status, statusText: meta.statusText || '', headers }))
        child.stdout.resume()
        return
      }
      const stream = new PassThrough()
      body = stream
      // A consumer that cancels the response destroys the stream, which ends the child.
      stream.once('close', () => { if (!finished) { finished = true; kill() } })
      if (rest.length) stream.write(rest)
      child.stdout.pipe(stream, { end: false })
      resolve(new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { status: meta.status, statusText: meta.statusText || '', headers }))
    }
    child.stdout.on('data', onData)
    child.stdin.end(payload)
  })
}
