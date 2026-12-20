import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AgentAccount, AgentUsage } from '../../shared/orchestration.ts'
import { loadLoginPath, withLoginPath } from '../companion/loginPath.ts'
import { withCliEnvironment, type CliEnvironmentApply } from './cliEnvironments.ts'
import { runJsonLines, type AgentResult, type AgentRunner, type AgentTurn } from './runner.ts'
import { AGENT_MCP_SERVER, AGENT_TOKEN_ENV, type AgentToolServer } from './toolServer.ts'

export interface CodexLaunch { file: string; prefix: string[]; display: string; env?: Record<string, string> }
export const CODEX_MISSING = '未找到 Codex。请先安装 Codex CLI（npm i -g @openai/codex）并登录，然后重试。 / Codex was not found. Install the Codex CLI (npm i -g @openai/codex), sign in and try again.'
export const MODEL_KEY_ENV = 'DAILYWORKMATE_MODEL_KEY'

/** npm's Windows command is a batch file; arguments must never be parsed by cmd.exe, so its script is run directly. */
export function findCodex(env: NodeJS.ProcessEnv = withLoginPath(), platform: NodeJS.Platform = process.platform, exists: (file: string) => boolean = existsSync,
  list: (directory: string) => string[] = directory => { try { return readdirSync(directory) } catch { return [] } }): CodexLaunch | null {
  const windows = platform === 'win32', { join, dirname } = windows ? path.win32 : path.posix
  const home = env.USERPROFILE && windows ? env.USERPROFILE : env.HOME || os.homedir()
  const dirs = (Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] || '').split(windows ? ';' : ':').filter(Boolean)
  const extra = windows ? [join(home, '.local', 'bin'), join(home, '.codex', 'bin'), ...(env.APPDATA ? [join(env.APPDATA, 'npm')] : []), ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'Programs', 'codex')] : [])]
    : [join(home, '.local', 'bin'), join(home, '.codex', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/home/linuxbrew/.linuxbrew/bin', join(home, '.npm-global', 'bin'), join(home, '.volta', 'bin'), join(home, '.bun', 'bin'),
      ...list(join(home, '.nvm', 'versions', 'node')).map(name => join(home, '.nvm', 'versions', 'node', name, 'bin'))]
  const explicit = env.DAILYWORKMATE_CODEX_PATH?.trim()
  for (const candidate of [...(explicit ? [explicit] : []), ...[...dirs, ...extra].flatMap(dir => windows ? [join(dir, 'codex.exe'), join(dir, 'codex.cmd')] : [join(dir, 'codex')])]) {
    if (!exists(candidate)) continue
    if (/\.[cm]?js$/i.test(candidate)) return { file: process.execPath, prefix: [candidate], display: candidate, env: { ELECTRON_RUN_AS_NODE: '1' } }
    if (!candidate.toLowerCase().endsWith('.cmd')) return { file: candidate, prefix: [], display: candidate }
    const script = join(dirname(candidate), 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
    if (exists(script)) return { file: process.execPath, prefix: [script], display: candidate, env: { ELECTRON_RUN_AS_NODE: '1' } }
  }
  return null
}

/** A TOML value for `-c key=value`. JSON strings are valid TOML basic strings. */
export const toml = (value: string | number | boolean) => typeof value === 'string' ? JSON.stringify(value).replace(/\u007f/g, '\\u007f') : String(value)

/** The app's models, for a Codex whose CODEX_HOME is the app's own. */
export interface CodexProvider { baseURL: string; platform?: NodeJS.Platform }
/** Where Codex sends its requests for the app's models or the global routing; `model`, when set, is the model it asks for. */
export interface CodexConnection { baseURL: string; apiKey: string; model?: string }

/**
 * Settings for the app's models. That home has no `[windows] sandbox`, and without one Codex on Windows
 * refuses every command in read-only or workspace-write; the unelevated sandbox needs no setup.
 */
export function codexProviderConfig(provider: CodexProvider): Array<[string, string]> {
  const prefix = 'model_providers.dailyworkmate.'
  return [['model_provider', 'dailyworkmate'], [prefix + 'name', 'DailyWorkMate'], [prefix + 'base_url', provider.baseURL], [prefix + 'env_key', MODEL_KEY_ENV], [prefix + 'wire_api', 'responses'],
    ...((provider.platform ?? process.platform) === 'win32' ? [['windows.sandbox', 'unelevated']] as Array<[string, string]> : [])]
}

/**
 * Interactive Codex leading a Work tab: the folder's sandbox, the commander's rules, and its tools over MCP. Codex 0.179
 * retired the policy that asked before every command: in an editable folder commands run inside its sandbox and
 * anything beyond it asks; a read-only folder never asks, so no approval can open a write. Without commands its shell
 * tool is off.
 */
export function codexWorkArgs(options: { directory: string; folders: string[]; writable: boolean; commands: boolean; model: string; instructions: string; provider?: CodexProvider; toolsUrl?: string }): string[] {
  const server = 'mcp_servers.' + AGENT_MCP_SERVER + '.'
  const config: Array<[string, string | number | boolean]> = [
    ['developer_instructions', options.instructions],
    ...(options.toolsUrl ? [[server + 'url', options.toolsUrl], [server + 'bearer_token_env_var', AGENT_TOKEN_ENV], [server + 'default_tools_approval_mode', 'approve'], [server + 'startup_timeout_sec', 30], [server + 'tool_timeout_sec', 900]] as Array<[string, string | number]> : []),
    ...(options.commands ? [] : [['features.shell_tool', false]] as Array<[string, boolean]>),
    ...(options.provider ? codexProviderConfig(options.provider) : []),
  ]
  return ['--cd', options.directory, '--sandbox', options.writable ? 'workspace-write' : 'read-only', '--ask-for-approval', options.writable ? 'on-request' : 'never',
    ...(options.writable ? options.folders.flatMap(folder => ['--add-dir', folder]) : []),
    ...(options.model ? ['--model', options.model] : []),
    ...config.flatMap(([key, value]) => ['-c', key + '=' + toml(value)])]
}

export function codexArgs(turn: Pick<AgentTurn, 'directory' | 'folders' | 'native' | 'tools' | 'sessionId'>, options: { url: string; output: string; model: string; provider?: CodexProvider }): string[] {
  const server = 'mcp_servers.' + AGENT_MCP_SERVER + '.'
  const config: Array<[string, string | number | boolean]> = [
    // Nobody is there to answer questions; what the sandbox refuses stays refused.
    ['approval_policy', 'never'],
    ...(turn.tools.length ? [[server + 'url', options.url], [server + 'bearer_token_env_var', AGENT_TOKEN_ENV], [server + 'default_tools_approval_mode', 'approve'], [server + 'startup_timeout_sec', 30], [server + 'tool_timeout_sec', 900]] as Array<[string, string | number]> : []),
    ...(turn.native === 'none' ? [['features.shell_tool', false]] as Array<[string, boolean]> : []),
    ...(options.provider ? codexProviderConfig(options.provider) : []),
  ]
  return ['exec', '--json', '--skip-git-repo-check', '--sandbox', turn.native === 'write' ? 'workspace-write' : 'read-only', '--cd', turn.directory,
    ...(turn.native === 'write' ? turn.folders.flatMap(folder => ['--add-dir', folder]) : []),
    ...(options.model ? ['--model', options.model] : []), '--output-last-message', options.output,
    ...config.flatMap(([key, value]) => ['-c', key + '=' + toml(value)]),
    ...(turn.sessionId ? ['resume', turn.sessionId, '-'] : ['-'])]
}

/** Codex keeps its own tool names; these read better next to the other agents'. */
function codexTool(item: Record<string, any>): { name: string; title: string } | undefined {
  if (item.type === 'command_execution') return { name: 'command', title: String(item.command || '').slice(0, 300) }
  if (item.type === 'file_change') return { name: 'edit', title: (Array.isArray(item.changes) ? item.changes : []).map((change: any) => String(change?.path || '')).filter(Boolean).join(', ').slice(0, 300) }
  if (item.type === 'mcp_tool_call') return { name: String(item.tool || 'tool'), title: item.server === AGENT_MCP_SERVER ? '' : String(item.server || '') }
  if (item.type === 'web_search') return { name: 'web_search', title: String(item.query || '').slice(0, 300) }
  return undefined
}

export class CodexRunner implements AgentRunner {
  readonly kind = 'codex' as const
  /** `connect`: the service of an agent on the app's models or the global routing; `model` names the model Codex asks for there. */
  private readonly options: { home: string; server: AgentToolServer; connect: (account: AgentAccount) => Promise<CodexConnection>; locate?: () => CodexLaunch | null
    /** The user's launch environments, for an agent on its own sign-in. */
    environment?: CliEnvironmentApply }
  constructor(options: CodexRunner['options']) { this.options = options }
  private locate() { return (this.options.locate ?? (() => findCodex()))() }
  async program() { await loadLoginPath(); const launch = this.locate(); return { kind: this.kind, available: !!launch, path: launch?.display || '' } }

  async run(turn: AgentTurn): Promise<AgentResult> {
    await loadLoginPath()
    const launch = this.locate()
    if (!launch) throw new Error(CODEX_MISSING)
    const folder = path.join(this.options.home, 'data', 'orchestration', 'tmp')
    await mkdir(folder, { recursive: true })
    // Its random name also identifies this process after a crash.
    const output = path.join(folder, 'codex-' + randomUUID() + '.txt')
    const base: Record<string, string | undefined> = { ...withLoginPath(process.env, [path.dirname(launch.file)]), ...launch.env }
    if (!launch.env?.ELECTRON_RUN_AS_NODE) delete base.ELECTRON_RUN_AS_NODE
    // On its own sign-in, the user's launch environment may choose another CODEX_HOME.
    const env = turn.account === 'own' ? await withCliEnvironment(base, 'codex', turn.environment, this.options.environment) : base
    let provider: { baseURL: string } | undefined, model = turn.model
    if (turn.account !== 'own') {
      const connection = await this.options.connect(turn.account), codexHome = path.join(this.options.home, 'data', 'orchestration', 'codex')
      await mkdir(codexHome, { recursive: true })
      provider = { baseURL: connection.baseURL }
      model = connection.model || model
      Object.assign(env, { CODEX_HOME: codexHome, [MODEL_KEY_ENV]: connection.apiKey })
    }
    const access = await this.options.server.open(turn.tools)
    let sessionId = turn.sessionId, text = '', error = '', usage: AgentUsage | undefined
    // Codex has no separate field for the rules of a session that works in every version; they open its first task.
    const input = turn.sessionId || !turn.instructions ? turn.prompt : turn.instructions + '\n\n---\n\n' + turn.prompt
    try {
      const { code, stderr } = await runJsonLines({ home: this.options.home, kind: 'codex', file: launch.file, cwd: turn.directory, marker: path.basename(output), input, signal: turn.signal,
        args: [...launch.prefix, ...codexArgs(turn, { url: access.url, output, model, provider })], env: { ...env, [AGENT_TOKEN_ENV]: access.token },
        onLine: event => {
          if (event.type === 'thread.started' && typeof event.thread_id === 'string') turn.onEvent({ type: 'session', id: sessionId = event.thread_id })
          else if (event.type === 'turn.completed' && event.usage) usage = { input: Number(event.usage.input_tokens) || 0, output: Number(event.usage.output_tokens) || 0, cached: Number(event.usage.cached_input_tokens) || 0 }
          else if (event.type === 'turn.failed') error = String(event.error?.message || 'Codex failed')
          // Codex also reports a connection it is about to retry as an error; only the end of the turn decides.
          else if (event.type === 'error') error ||= String(event.message || 'Codex failed')
          else if (/^item\./.test(event.type || '') && event.item && typeof event.item === 'object') {
            const item = event.item as Record<string, any>
            if (item.type === 'agent_message' && typeof item.text === 'string') {
              if (event.type !== 'item.completed') turn.onEvent({ type: 'partial', text: item.text })
              else if (item.text.trim()) { text = item.text; turn.onEvent({ type: 'partial', text: '' }); turn.onEvent({ type: 'text', text }) }
              return
            }
            const tool = codexTool(item)
            if (tool) turn.onEvent({ type: 'tool', id: String(item.id || tool.name), ...tool, status: event.type !== 'item.completed' ? 'running' : item.status === 'failed' || item.status === 'declined' || item.error || (typeof item.exit_code === 'number' && item.exit_code !== 0) ? 'error' : 'completed' })
          }
          if (event.type === 'turn.completed') error = ''
        } })
      if (!error && code) error = 'Codex exited (code ' + code + ')' + (stderr ? ': ' + stderr.slice(-1500) : '')
      return { sessionId, text, error: error.slice(0, 4000), usage }
    } finally { access.release(); await rm(output, { force: true }) }
  }
}
