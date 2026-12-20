import { randomBytes, randomUUID } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'

/**
 * Claude Code in Work tabs reports its turns through HTTP hooks to this loopback endpoint, so a question or an approval
 * shows the moment it appears. The hooks are written only into the app-owned Claude Code config folder; the user's
 * own `~/.claude` is never touched. Claude Code allows HTTP hooks to loopback addresses.
 *
 * Adapted from majiayu000/fibo (MIT): crates/fibo-host/src/agents/hooks.rs (events, recognising and replacing its own
 * entries) and crates/fibo-host/src/host/client/hook.rs (token check, matching a hook to its terminal). Fibo runs a
 * shell command that writes to a Unix socket; here Claude Code posts to a local URL directly.
 */

/** The terminal ID, set in each Work tab's environment and sent back as a header. */
export const TERMINAL_VARIABLE = 'DAILYWORKMATE_TERMINAL'
export const TERMINAL_HEADER = 'x-dailyworkmate-terminal'
const PATH_PREFIX = '/claude-hook/'
export const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'Notification', 'PermissionRequest', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'StopFailure', 'SessionEnd'] as const
const BODY_LIMIT = 1024 * 1024

export type HookListener = (hook: { terminal?: string; payload: Record<string, unknown> }) => void

export class ClaudeHookServer {
  private readonly token = randomBytes(24).toString('hex')
  private server: http.Server | undefined
  private port = 0
  private readonly listener: HookListener
  constructor(listener: HookListener) { this.listener = listener }

  async start(): Promise<void> {
    if (this.server) return
    const server = http.createServer((request, response) => this.receive(request, response))
    server.on('clientError', (_error, socket) => socket.destroy())
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() }) })
    server.unref()
    this.server = server
    const address = server.address()
    this.port = typeof address === 'object' && address ? address.port : 0
  }
  /** Undefined until the endpoint listens. */
  url(): string | undefined { return this.port ? 'http://127.0.0.1:' + this.port + PATH_PREFIX + this.token : undefined }
  async close() {
    const server = this.server
    this.server = undefined; this.port = 0
    if (server) await new Promise<void>(resolve => server.close(() => resolve()))
  }

  private receive(request: http.IncomingMessage, response: http.ServerResponse) {
    // Any answer is fine for Claude Code; an empty one never changes its decision (approvals stay with the user).
    const finish = (status: number) => { if (!response.headersSent) response.writeHead(status).end() }
    if (request.method !== 'POST' || request.url !== PATH_PREFIX + this.token) { request.resume(); finish(404); return }
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > BODY_LIMIT) { finish(413); request.destroy(); return }
      chunks.push(chunk)
    })
    request.on('error', () => finish(400))
    request.on('end', () => {
      if (size > BODY_LIMIT) return
      finish(204)
      let payload: unknown
      try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return
      const header = request.headers[TERMINAL_HEADER]
      const terminal = typeof header === 'string' && /^[a-f0-9-]{32,36}$/.test(header) ? header : undefined
      try { this.listener({ terminal, payload: payload as Record<string, unknown> }) }
      catch (error) { console.error('[Agent board] Claude Code hook:', error instanceof Error ? error.message : String(error)) }
    })
  }
}

type HookGroup = { matcher?: string; hooks?: Array<Record<string, unknown>> }
const ours = (hook: Record<string, unknown>) => hook.type === 'http' && typeof hook.url === 'string' && hook.url.includes(PATH_PREFIX)

/**
 * Settings with this app's hook entries replaced by entries for `url` (removed when `url` is undefined). Other hooks
 * and keys keep their order. Returns the same object when nothing changes.
 */
export function withClaudeHooks(settings: Record<string, unknown>, url: string | undefined): Record<string, unknown> {
  const current = settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks) ? settings.hooks as Record<string, unknown> : {}
  const hooks: Record<string, unknown> = {}
  for (const [event, groups] of Object.entries(current)) {
    if (!Array.isArray(groups)) { hooks[event] = groups; continue }
    const kept = (groups as HookGroup[]).map(group => group && Array.isArray(group.hooks) ? { ...group, hooks: group.hooks.filter(hook => !(hook && ours(hook))) } : group)
      .filter(group => !group || !Array.isArray(group.hooks) || group.hooks.length > 0)
    if (kept.length) hooks[event] = kept
  }
  if (url) for (const event of HOOK_EVENTS) {
    const entry = { type: 'http', url, timeout: 5, headers: { [TERMINAL_HEADER]: '$' + TERMINAL_VARIABLE }, allowedEnvVars: [TERMINAL_VARIABLE] }
    hooks[event] = [...(Array.isArray(hooks[event]) ? hooks[event] as unknown[] : []), { hooks: [entry] }]
  }
  const next: Record<string, unknown> = { ...settings }
  if (Object.keys(hooks).length) next.hooks = hooks
  else delete next.hooks
  return JSON.stringify(next) === JSON.stringify(settings) ? settings : next
}

/** Point the app-owned Claude Code config at the hook endpoint (or remove the hooks). A damaged file is left alone. */
export async function writeClaudeHooks(configDir: string, url: string | undefined) {
  const file = path.join(configDir, 'settings.json')
  let settings: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a JSON object')
    settings = parsed
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Claude Code 设置文件无法读取，未写入状态 hook。 / Cannot read the Claude Code settings; status hooks were not written: ' + file + ': ' + (error instanceof Error ? error.message : String(error)))
  }
  const next = withClaudeHooks(settings, url)
  if (next === settings) return
  const temp = file + '.' + process.pid + '.' + randomUUID() + '.tmp'
  await writeFile(temp, JSON.stringify(next, null, 2) + '\n')
  await rename(temp, file)
}
