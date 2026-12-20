import { spawn, type ChildProcess } from 'node:child_process'
import { stopChildProcess } from './processTree.ts'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { boundedText, readTerminalCli, type AgentInput, type AgentSnapshot, type AgentTool, type ClaudeCodeStatus, type TerminalInput, type TerminalSnapshot, type WorkspaceGrant, type WorkspaceGroup } from '../../shared/companion.ts'
import { proxyConnection, type ProxyConnection } from './opencodeConfig.ts'
import type { ModelConnection } from '../../shared/modelConnection'
import { workspaceAccess } from './workspaceGroups.ts'
import { closeTerminalProcess, type TerminalProcess, type TerminalSpawn } from './terminalProcess.ts'
import { staleProcessesReaped, trackProcess } from './processRegistry.ts'
import { WorkTerminalMirrors } from '../terminal/workMirrors.ts'
import { appendOutput, emptyOutput, readOutput, type OutputBuffer } from '../terminal/outputBuffer.ts'
import { claudeTranscriptExists } from '../terminal/tasks.ts'
import { loadLoginPath, withLoginPath } from './loginPath.ts'
import { TERMINAL_VARIABLE, writeClaudeHooks } from '../agentBoard/claudeHooks.ts'
import type { CommanderAttach, CommanderLink } from '../agents/commanderHub.ts'
import { AGENT_MCP_SERVER, AGENT_TOKEN_ENV } from '../agents/toolServer.ts'
import { validateCommanderSetup } from '../../shared/commander.ts'
import type { AgentAccount } from '../../shared/orchestration.ts'
import { withCliEnvironment, type CliEnvironmentApply } from '../agents/cliEnvironments.ts'
import { ColorQueryAnswerer, DEFAULT_TERMINAL_COLORS, readTerminalColors, withoutTerminalReplies } from '../../shared/terminalReplies.ts'
import { CODEX_MISSING, codexWorkArgs, MODEL_KEY_ENV, type CodexConnection, type CodexLaunch } from '../agents/codexRunner.ts'

/** How to start Claude Code: a native executable, or npm's script run by this app's own Node runtime. */
export interface ClaudeCodeLaunch { file: string; prefix: string[]; display: string; env?: Record<string, string> }

const folders = (directory: string) => { try { return readdirSync(directory) } catch { return [] } }
/** Where installers put `claude` on macOS and Linux, for when neither PATH lists the folder. Newest Node version first. */
function unixFolders(home: string, env: NodeJS.ProcessEnv, list: (directory: string) => string[]): string[] {
  const { join } = path.posix
  const nvm = join(env.NVM_DIR || join(home, '.nvm'), 'versions', 'node')
  return [join(home, '.local', 'bin'), join(home, '.claude', 'local'), '/opt/homebrew/bin', '/usr/local/bin', '/home/linuxbrew/.linuxbrew/bin',
    ...(env.NPM_CONFIG_PREFIX ? [join(env.NPM_CONFIG_PREFIX, 'bin')] : []), join(home, '.npm-global', 'bin'),
    join(env.VOLTA_HOME || join(home, '.volta'), 'bin'), join(env.BUN_INSTALL || join(home, '.bun'), 'bin'),
    ...list(nvm).filter(name => /^v\d+\.\d+\.\d+$/.test(name)).sort((left, right) => right.localeCompare(left, 'en', { numeric: true })).map(name => join(nvm, name, 'bin'))]
}
/**
 * Claude Code is not bundled (its license does not allow redistribution); use the user's install.
 * npm shims on Windows are batch files, so run their package directly: arguments must never be re-parsed by cmd.exe.
 */
export function findClaudeCode(env: NodeJS.ProcessEnv = withLoginPath(), platform: NodeJS.Platform = process.platform, exists: (file: string) => boolean = existsSync,
  list: (directory: string) => string[] = folders): ClaudeCodeLaunch | null {
  const windows = platform === 'win32'
  const home = env.USERPROFILE || env.HOME || os.homedir()
  const pathValue = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] || ''
  const explicit = env.DAILYWORKMATE_CLAUDE_PATH?.trim()
  const candidates = [
    ...(explicit ? [explicit] : []),
    ...pathValue.split(windows ? ';' : ':').filter(Boolean).flatMap(dir => windows ? [path.join(dir, 'claude.exe'), path.join(dir, 'claude.cmd')] : [path.posix.join(dir, 'claude')]),
    ...(windows ? [path.join(home, '.local', 'bin', 'claude.exe')] : unixFolders(home, env, list).map(dir => path.posix.join(dir, 'claude'))),
    ...(windows && env.APPDATA ? [path.join(env.APPDATA, 'npm', 'claude.cmd')] : []),
  ]
  for (const candidate of candidates) {
    if (!exists(candidate)) continue
    if (!windows || candidate.toLowerCase().endsWith('.exe')) return { file: candidate, prefix: [], display: candidate }
    const pkg = path.join(path.dirname(candidate), 'node_modules', '@anthropic-ai', 'claude-code')
    const native = path.join(pkg, 'bin', 'claude.exe')
    if (exists(native)) return { file: native, prefix: [], display: candidate }
    const script = path.join(pkg, 'cli.js')
    if (exists(script)) return { file: process.execPath, prefix: [script], display: candidate, env: { ELECTRON_RUN_AS_NODE: '1' } }
  }
  return null
}

const MODEL_VARIABLES = ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL']
/**
 * Connect Claude Code to a native Messages endpoint or the internal compatibility service.
 * Every model role uses the chosen model, and an app-owned config folder keeps the user's own
 * Claude Code login, settings, hooks and history untouched.
 */
export function claudeCodeEnvironment(base: NodeJS.ProcessEnv, proxy: ProxyConnection | ModelConnection, model: string, configDir: string, launch?: ClaudeCodeLaunch): Record<string, string> {
  const connection: ModelConnection = 'baseURL' in proxy ? proxy : { ...proxyConnection(proxy), model, protocol: 'anthropic', direct: false }
  if (connection.protocol !== 'anthropic') throw new Error('Claude Code requires an Anthropic-compatible model connection')
  const { baseURL, apiKey } = connection
  const headers = Object.entries(connection.headers || {})
  if (headers.some(([name, value]) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\r\n\0]/.test(value))) throw new Error('Invalid Claude Code model headers')
  const inherited = Object.fromEntries(Object.entries(base).filter(([key, value]) => value !== undefined
    && !/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE$|CLAUDE_CONFIG_DIR$|ELECTRON_RUN_AS_NODE$)/i.test(key))) as Record<string, string>
  return {
    ...inherited, ...launch?.env,
    ANTHROPIC_BASE_URL: baseURL.replace(/\/v1\/?$/, ''),
    ...(connection.direct ? { ANTHROPIC_API_KEY: apiKey } : { ANTHROPIC_AUTH_TOKEN: apiKey }),
    ...(headers.length ? { ANTHROPIC_CUSTOM_HEADERS: headers.map(([name, value]) => name + ': ' + value).join('\n') } : {}),
    // Without a model (the global routing answers) Claude Code keeps its own model names.
    ...(connection.model ? Object.fromEntries(MODEL_VARIABLES.map(name => [name, connection.model])) : {}),
    CLAUDE_CONFIG_DIR: configDir,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
  }
}

/** npm's `claude` starts with `#!/usr/bin/env node`, and its commands expect the programs of the user's terminal. */
const launchEnvironment = (launch: ClaudeCodeLaunch) => withLoginPath(process.env, [path.dirname(launch.file)])
/** The user's own sign-in and settings, without what marks a program as running inside another Claude Code. */
export function ownClaudeEnvironment(launch: ClaudeCodeLaunch): Record<string, string> {
  return { ...Object.fromEntries(Object.entries(launchEnvironment(launch)).filter(([key, value]) => value !== undefined && !/^(CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|CLAUDE_CODE_SSE_PORT|CLAUDE_CODE_SESSION.*|CLAUDE_CODE_CHILD.*|ELECTRON_RUN_AS_NODE)$/i.test(key))) as Record<string, string>, ...launch.env }
}

/** Claude Code keys its per-folder records by forward-slash paths, e.g. `C:/Users/me/project`. */
export const claudeProjectKey = (dir: string) => path.resolve(dir).replace(/\\/g, '/')
/**
 * Skip the theme/login walkthrough in the app-owned config folder, and record folders the user
 * already authorized in DailyWorkMate as trusted. Claude Code's own trust prompt defaults to "No, exit",
 * which closed Work tabs; project settings, hooks and MCP servers stay disabled by the launch flags.
 */
export async function prepareClaudeConfig(configDir: string, trusted: string[] = []) {
  await mkdir(configDir, { recursive: true })
  const file = path.join(configDir, '.claude.json')
  let config: Record<string, any> = {}
  try { config = JSON.parse(await readFile(file, 'utf8')) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Claude Code 配置文件无法读取 / Cannot read the Claude Code config: ' + file + ': ' + (error instanceof Error ? error.message : String(error)))
  }
  const projects: Record<string, any> = config.projects && typeof config.projects === 'object' ? config.projects : {}
  const keys = [...new Set(trusted.map(claudeProjectKey))]
  if (config.hasCompletedOnboarding === true && keys.every(key => projects[key]?.hasTrustDialogAccepted === true)) return
  const next = { theme: 'dark', ...config, hasCompletedOnboarding: true,
    projects: { ...projects, ...Object.fromEntries(keys.map(key => [key, { ...projects[key], hasTrustDialogAccepted: true }])) } }
  const temp = file + '.' + process.pid + '.' + randomUUID() + '.tmp'
  await writeFile(temp, JSON.stringify(next, null, 2))
  await rename(temp, file)
}

export interface ClaudeCodeScope {
  directory: string; grants: WorkspaceGrant[]
  /** Every folder in scope is editable; mixed groups run read only. */
  writable: boolean
  commands: boolean
}
const WRITE_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'EnterWorktree', 'ExitWorktree']
const COMMAND_TOOLS = ['Bash', 'PowerShell']
/** Folder permissions become hard tool removals; project settings and MCP servers in the folder are not loaded. */
export function claudeCodeArgs(options: { model: string; scope: ClaudeCodeScope; sessionId: string; resume: boolean; print: boolean; systemPrompt?: string }): string[] {
  const { scope } = options
  const denied = [...(scope.writable ? [] : WRITE_TOOLS), ...(scope.commands ? [] : COMMAND_TOOLS)]
  const extra = [...new Set(scope.grants.map(grant => grant.path).filter(dir => path.relative(dir, scope.directory) !== ''))]
  return [
    ...(options.model ? ['--model', options.model] : []),
    '--setting-sources', 'user', '--strict-mcp-config',
    ...(extra.length ? ['--add-dir', ...extra] : []),
    ...(denied.length ? ['--disallowedTools', denied.join(',')] : []),
    // Chat has nobody to answer prompts: writable workspaces accept edits and commands, as OpenCode chat does.
    ...(options.print ? ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      ...(scope.writable ? ['--permission-mode', 'acceptEdits'] : []),
      ...(scope.writable && scope.commands ? ['--allowedTools', COMMAND_TOOLS.join(',')] : [])] : []),
    ...(options.resume ? ['--resume', options.sessionId] : ['--session-id', options.sessionId]),
    ...(options.systemPrompt ? ['--append-system-prompt', options.systemPrompt] : []),
  ]
}

const sessionPrefix = (scope: string) => 'cc:' + createHash('sha256').update(scope).digest('hex').slice(0, 16) + ':'
/**
 * Public session IDs carry their folder scope, so a session never moves to other folders by accident; only when the
 * user moved its tab (`moved`) does a session of another scope go on in this one.
 */
export function claudeSessionId(publicId: string, scope: string, moved = false): string {
  if (!publicId.startsWith('cc:')) return ''
  const prefix = moved ? /^cc:[0-9a-f]{16}:/.exec(publicId)?.[0] ?? '' : sessionPrefix(scope)
  if (!prefix || !publicId.startsWith(prefix)) throw new Error(moved ? 'Invalid Claude Code session' : '此会话的工作范围已变化。请新建会话。 / This session belongs to another workspace scope. Start a new conversation.')
  const id = publicId.slice(prefix.length)
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) throw new Error('Invalid Claude Code session')
  return id
}
type Storage = { home: string; get: () => Promise<{ workspaces: WorkspaceGrant[]; groups?: WorkspaceGroup[] }> }
type ScopeInput = Pick<AgentInput, 'workspaceId' | 'groupId' | 'accessScope' | 'relativePath'>
/** The folders of a Work scope on this computer, with the permissions every program of a Work tab gets. */
export async function resolveScope(storage: Storage, input: ScopeInput) {
  if (input.workspaceId === '') {
    if (input.groupId || input.relativePath || (input.accessScope && input.accessScope !== 'group')) throw new Error('Select a workspace before specifying a group or folder scope')
    const directory = path.join(storage.home, 'data', 'claude-code', 'chat-workspace')
    await mkdir(directory, { recursive: true })
    return { scope: { directory, grants: [], writable: false, commands: false }, sessionScope: 'chat', plainChat: true, group: undefined }
  }
  const saved = await storage.get()
  const { selected, grants, group, sessionScope } = await workspaceAccess(saved.workspaces, saved.groups || [], input)
  const writable = selected.writable && grants.every(grant => grant.writable)
  // Commands run as the user, so only whole editable folders get them (in the TUI each one is confirmed).
  const scope: ClaudeCodeScope = { directory: selected.path, grants, writable, commands: writable && (input.accessScope ?? 'group') === 'group' }
  return { scope, sessionScope, plainChat: false, group }
}
function workspaceInstructions(scope: ClaudeCodeScope, plainChat: boolean, groupName?: string) {
  if (plainChat) return 'No user workspace is connected. The current directory is an empty internal folder. If a request needs local files, ask the user to select a workspace in the chat interface. Do not claim you inspected files or completed actions without tool evidence.'
  return 'DailyWorkMate workspace. Current directory: ' + scope.directory + (groupName ? '\nWorkspace group: ' + groupName : '')
    + '\nAuthorized folders (path and permission): ' + JSON.stringify(scope.grants.map(grant => ({ path: grant.path, permission: grant.writable ? 'read and write' : 'READ ONLY' })))
    + (scope.writable ? '' : '\nEditing tools are disabled for this scope.') + (scope.commands ? '' : '\nShell commands are disabled for this scope.')
    + '\nInspect files with tools before answering questions about them. Only claim actions confirmed by tool output. Reply in the user\'s language.'
}
const killTree = stopChildProcess

const empty = (): AgentSnapshot => ({ sessionId: '', running: false, text: '', error: '', tools: [], permissions: [] })
const describeInput = (input: Record<string, unknown> | undefined) => {
  const value = input?.file_path ?? input?.path ?? input?.pattern ?? input?.command ?? input?.url ?? input?.description
  return typeof value === 'string' ? value.slice(0, 300) : ''
}
/** Collects one `--output-format stream-json` run into the chat's agent snapshot. */
export class ClaudeStreamState {
  private texts: string[] = []
  private partial = ''
  private tools: AgentTool[] = []
  phase: AgentSnapshot['phase']
  sessionId = ''
  result: { error: boolean; text: string } | null = null
  accept(event: any) {
    if (!event || typeof event !== 'object') return
    if (typeof event.session_id === 'string' && !this.sessionId) this.sessionId = event.session_id
    if (event.type === 'stream_event') {
      const inner = event.event
      if (inner?.type === 'content_block_start') {
        if (inner.content_block?.type === 'text') { this.partial = ''; this.phase = 'responding' }
        else if (inner.content_block?.type === 'thinking') this.phase = 'thinking'
        else if (inner.content_block?.type === 'tool_use') this.phase = 'tool'
      } else if (inner?.type === 'content_block_delta' && inner.delta?.type === 'text_delta' && typeof inner.delta.text === 'string') {
        this.partial += inner.delta.text; this.phase = 'responding'
      }
    } else if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) { this.texts.push(block.text); this.partial = '' }
        if (block?.type === 'tool_use' && typeof block.id === 'string' && !this.tools.some(tool => tool.id === block.id)) {
          this.tools.push({ id: block.id, name: String(block.name || 'tool'), status: 'running', title: describeInput(block.input) })
          this.phase = 'tool'
        }
      }
    } else if (event.type === 'user' && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (block?.type !== 'tool_result') continue
        this.tools = this.tools.map(tool => tool.id === block.tool_use_id ? { ...tool, status: block.is_error ? 'error' : 'completed' } : tool)
      }
    } else if (event.type === 'result') {
      const text = typeof event.result === 'string' ? event.result : ''
      const failed = event.is_error === true || (typeof event.subtype === 'string' && event.subtype !== 'success')
      this.result = { error: failed, text: failed ? text || (Array.isArray(event.errors) ? event.errors.join('\n') : '') || String(event.subtype || 'Claude Code failed') : text }
      if (!failed && !this.texts.length && text.trim()) this.texts.push(text)
      this.partial = ''
    }
  }
  snapshot(): Pick<AgentSnapshot, 'text' | 'tools' | 'phase'> {
    return { text: [...this.texts, this.partial].filter(text => text.trim()).join('\n\n'), tools: this.tools.map(tool => ({ ...tool })), phase: this.phase }
  }
}

/** Chat turns run Claude Code headless (`-p` with stream-json); each turn resumes the same Claude session. */
export class ClaudeCodeAgent {
  private current = empty()
  private child: ChildProcess | null = null
  private attempt = 0
  private readonly storage: Storage
  private readonly getProxyConfig: () => ProxyConnection
  private readonly locate: () => ClaudeCodeLaunch | null
  private readonly resolveConnection?: (model: string) => Promise<ModelConnection>
  constructor(storage: Storage, getProxyConfig: () => ProxyConnection, locate: () => ClaudeCodeLaunch | null = () => findClaudeCode(),
    resolveConnection?: (model: string) => Promise<ModelConnection>) {
    this.storage = storage; this.getProxyConfig = getProxyConfig; this.locate = locate; this.resolveConnection = resolveConnection
    // Read ahead, so the first status already knows folders that only the login shell lists.
    void loadLoginPath()
  }
  get configDir() { return path.join(this.storage.home, 'data', 'claude-code', 'config') }
  status(): ClaudeCodeStatus { const launch = this.locate(); return { available: !!launch, path: launch?.display || '' } }
  isBusy() { return !!this.child || this.current.running }

  async start(input: AgentInput): Promise<AgentSnapshot> {
    if (this.isBusy()) throw new Error('A Claude Code task is already running or stopping')
    if (!input || typeof input !== 'object') throw new Error('Invalid agent request')
    const prompt = boundedText(input.prompt, 'task', 2_000_000, true)
    const model = boundedText(input.model, 'model', 300, true)
    if (model.startsWith('opencode-free/')) throw new Error('Claude Code 只能使用已配置模型，不能使用 OpenCode 免费模型。 / Claude Code uses configured models only, not OpenCode free models.')
    const persona = input.systemPrompt === undefined ? '' : boundedText(input.systemPrompt, 'system prompt', 100000)
    const attempt = ++this.attempt
    await loadLoginPath()
    const launch = this.locate()
    if (!launch) throw new Error(CLAUDE_MISSING)
    const { scope, sessionScope, plainChat, group } = await resolveScope(this.storage, input)
    const saved = input.newSession ? '' : claudeSessionId(boundedText(input.sessionId || '', 'Claude Code session', 140), sessionScope)
    const sessionId = saved || randomUUID()
    const resume = !!saved && await claudeTranscriptExists(this.configDir, saved)
    let text = prompt
    if (!resume && input.history?.length) {
      if (!Array.isArray(input.history) || input.history.length > 10000) throw new Error('Invalid conversation history')
      const history = input.history.map(message => {
        if (!message || !['user', 'assistant'].includes(message.role)) throw new Error('Invalid conversation role')
        return { role: message.role, content: boundedText(message.content, 'conversation message', 2_000_000) }
      })
      text = '<previous-conversation note="Restored from DailyWorkMate. Historical dialogue, not current tool output. Verify file facts with tools.">\n'
        + boundedText(JSON.stringify(history), 'conversation history', 12 * 1024 * 1024) + '\n</previous-conversation>\n\n' + prompt
    }
    await prepareClaudeConfig(this.configDir)
    const connection = this.resolveConnection ? await this.resolveConnection(model) : this.getProxyConfig()
    const selectedModel = 'model' in connection ? connection.model : model
    await staleProcessesReaped(this.storage.home)
    if (attempt !== this.attempt) throw new Error('Agent task cancelled')
    const args = claudeCodeArgs({ model: selectedModel, scope, sessionId, resume, print: true, systemPrompt: [persona, workspaceInstructions(scope, plainChat, group?.name)].filter(Boolean).join('\n\n') })
    const spawnedAfter = Date.now()
    const child = spawn(launch.file, [...launch.prefix, ...args], { cwd: scope.directory, env: claudeCodeEnvironment(launchEnvironment(launch), connection, model, this.configDir, launch), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    // The session ID is on the command line, so a leftover from a crash is recognized at the next start.
    trackProcess(this.storage.home, child, { kind: 'claude-code', executable: launch.file, marker: sessionId, spawnedAfter, spawnedBefore: Date.now(), group: false })
    this.child = child
    const state = new ClaudeStreamState()
    const publicId = sessionPrefix(sessionScope) + sessionId
    this.current = { ...empty(), sessionId: publicId, running: true, phase: 'thinking' }
    let buffered = '', stderr = ''
    const update = () => { if (this.child === child) this.current = { ...this.current, ...state.snapshot() } }
    child.stdout!.setEncoding('utf8')
    child.stdout!.on('data', (chunk: string) => {
      buffered += chunk
      const lines = buffered.split('\n')
      buffered = lines.pop() || ''
      for (const line of lines) { if (line.trim()) { try { state.accept(JSON.parse(line)) } catch { stderr = (stderr + line + '\n').slice(-4000) } } }
      update()
    })
    child.stderr!.setEncoding('utf8')
    child.stderr!.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4000) })
    child.stdin!.on('error', () => {})
    child.stdin!.end(text)
    const finish = (error: string) => {
      if (this.child !== child) return
      this.child = null
      if (buffered.trim()) { try { state.accept(JSON.parse(buffered)) } catch { /* partial final line */ } }
      update()
      this.current = { ...this.current, running: false, phase: undefined, permissions: [], error }
    }
    child.once('error', error => finish('无法启动 Claude Code / Unable to start Claude Code: ' + error.message))
    child.once('close', code => {
      const result = state.result
      finish(result?.error ? 'Claude Code: ' + result.text.slice(0, 2000) : code && !result ? 'Claude Code exited (code ' + code + ')' + (stderr.trim() ? ': ' + stderr.trim().slice(-1500) : '') : '')
    })
    return structuredClone(this.current)
  }
  async poll(): Promise<AgentSnapshot> { return structuredClone(this.current) }
  async stop() {
    this.attempt++
    const child = this.child
    if (child) await killTree(child)
    if (this.child === child) this.child = null
    this.current = { ...this.current, running: false, phase: undefined, permissions: [] }
  }
  async reply(_id: string, _allow: boolean) { throw new Error('Claude Code chat does not ask for per-command approval') }
  dispose() { return this.stop() }
}
export const CLAUDE_MISSING = '未找到 Claude Code。请先安装（PowerShell：irm https://claude.ai/install.ps1 | iex，或 npm i -g @anthropic-ai/claude-code），然后重新打开助手。 / Claude Code was not found. Install it, then reopen the assistant.'

const OUTPUT_LIMIT = 2 * 1024 * 1024
// Output is kept in chunks (terminal/outputBuffer), like the OpenCode Work tabs: one growing string was copied
// whole on every chunk once it reached the limit, and flattened on every poll before that.
interface Entry { pty: TerminalProcess | null; current: TerminalSnapshot; output: OutputBuffer; input: TerminalInput; access: string; program: string
  /** A folder on a server: its tools end with this terminal. */
  remote?: true; release?: () => void
  /** The Work session of a commander tab, whose agent tools end with this terminal. */
  commander?: string }
/** The commander's tools (see agents/commanderHub). */
export interface CommanderPort {
  attach: (input: CommanderAttach) => Promise<CommanderLink>
  detach: (session: string, terminal: string) => void
}
/** Codex, and the sign-ins other than the tab's model of this app (see TerminalCli). */
export interface TerminalPrograms {
  /** Codex as a terminal can show it: undefined when it is not installed, null when it cannot be shown here. */
  locateCodex: () => CodexLaunch | null | undefined
  /** Claude Code on the global routing: the local API service and no model. */
  connectClaude: (model: string, account: AgentAccount) => Promise<ModelConnection>
  connectCodex: (account: AgentAccount) => Promise<CodexConnection>
  /** The server folder of a Work tab; undefined when its folder is on this computer. */
  describeRemote?: (input: TerminalInput) => Promise<RemoteWorkScope | undefined>
  /** The tools on a server folder for one terminal; `release` ends them. */
  openRemoteTools?: (scope: RemoteWorkScope) => Promise<{ url: string; token: string; release: () => void }>
  /** The folders of a Work tab's group that are on SSH servers (none for one folder or a folder on a server). */
  groupServers?: (input: TerminalInput) => Promise<GroupServerFolder[]>
  /** Reading tools on a group's server folders for one terminal; `release` ends them. */
  openServerTools?: (folders: GroupServerFolder[]) => Promise<{ url: string; token: string; release: () => void }>
  /** The user's launch environments, for a program on its own sign-in. */
  environment?: CliEnvironmentApply
}
/** A folder of an SSH server a Work tab opens: Claude Code runs here and reaches it only through the app's tools. */
export interface RemoteWorkScope { workspaceId: string; name: string; hostId: string; hostName: string; path: string; writable: boolean; commands: boolean }
/** A server folder of a group: `key` names it as the project of the tools. */
export type GroupServerFolder = RemoteWorkScope & { key: string }
/** A group's server folders in a tab on this computer: read through the app's tools (editing needs a tab of its own). */
function serverFolderInstructions(folders: GroupServerFolder[]) {
  return '\nThe group also has folders on SSH servers, which your own tools cannot reach: ' + folders.map(folder => folder.key + ' = ' + folder.hostName + ':' + folder.path).join('; ')
    + '. Read them with the ' + AGENT_MCP_SERVER + ' MCP tools ' + REMOTE_READ_TOOLS.join(', ') + ' (project: the name before "="; paths relative to that folder). To change files there, the user opens that server folder in a Work tab of its own.'
    + '\nWhen the user speaks of the group or all of its projects, include these folders.'
}
/** Tools on a server folder that run without asking; editing and commands are confirmed in the terminal. */
const REMOTE_READ_TOOLS = ['list_files', 'find_files', 'search_text', 'read_file']
function remoteInstructions(remote: RemoteWorkScope) {
  const tools = [...REMOTE_READ_TOOLS, ...(remote.writable ? ['write_file', 'edit_file'] : []), ...(remote.commands ? ['run_command (bash or sh on the server)'] : [])]
  return 'DailyWorkMate workspace on an SSH server: ' + remote.hostName + ':' + remote.path + ' (' + (remote.writable ? 'read and write' : 'READ ONLY') + ').'
    + '\nThe current directory is an empty local folder of this application, not the project. Reach the server folder only through the tools of the ' + AGENT_MCP_SERVER + ' MCP server: ' + tools.join(', ') + '. Their paths are relative to the server folder.'
    + (remote.writable ? '' : '\nThe folder is read only.') + (remote.commands ? '' : '\nCommands cannot be run in this folder.')
    + '\nInspect files with tools before answering questions about them. Only claim actions confirmed by tool output. Reply in the user\'s language.'
}
const MAX_CLAUDE_TERMINALS = 8
/** Interactive Claude Code in Work tabs. Commands and edits are confirmed inside Claude Code itself. */
export class ClaudeCodeTerminalService {
  private entries = new Map<string, Entry>()
  /** By Work session: a terminal of it that is being closed. */
  private readonly ending = new Map<string, Promise<void>>()
  private readonly storage: Storage
  private readonly getProxyConfig: () => ProxyConnection
  private readonly loadPty: () => TerminalSpawn
  private readonly locate: () => ClaudeCodeLaunch | null
  private readonly resolveConnection?: (model: string) => Promise<ModelConnection>
  readonly mirrors: WorkTerminalMirrors
  /** The agent board's hook endpoint; Work tabs report their turns there when it is set. */
  hookUrl: () => string | undefined = () => undefined
  /** Commander tabs get the tools to start other agents from it. */
  commander: CommanderPort | undefined
  /** Codex and the other sign-ins; without it, only Claude Code on the app's models. */
  programs: TerminalPrograms | undefined
  constructor(storage: Storage, getProxyConfig: () => ProxyConnection, loadPty: () => TerminalSpawn, locate: () => ClaudeCodeLaunch | null = () => findClaudeCode(),
    resolveConnection?: (model: string) => Promise<ModelConnection>, mirrors = new WorkTerminalMirrors()) {
    this.mirrors = mirrors
    this.storage = storage; this.getProxyConfig = getProxyConfig; this.loadPty = loadPty; this.locate = locate; this.resolveConnection = resolveConnection
  }
  get configDir() { return path.join(this.storage.home, 'data', 'claude-code', 'config') }
  has(id: string) { return this.entries.has(id) }
  busy() { return [...this.entries.values()].some(entry => entry.current.running) }

  async open(input: TerminalInput): Promise<TerminalSnapshot> {
    if (!input || typeof input !== 'object') throw new Error('Invalid terminal request')
    if (!Number.isInteger(input.cols) || !Number.isInteger(input.rows) || input.cols < 2 || input.cols > 500 || input.rows < 2 || input.rows > 250) throw new Error('Invalid terminal dimensions')
    const id = boundedText(input.terminalId ?? randomUUID(), 'terminal ID', 36, true)
    if (!/^[a-f0-9-]{32,36}$/.test(id)) throw new Error('Invalid terminal ID')
    if (this.entries.has(id)) throw new Error('This Claude Code terminal is already open')
    if (this.entries.size >= MAX_CLAUDE_TERMINALS) throw new Error(`最多同时打开 ${MAX_CLAUDE_TERMINALS} 个 Claude Code 标签。 / At most ${MAX_CLAUDE_TERMINALS} Claude Code tabs can be open at once.`)
    const cli = readTerminalCli(input.cli), program = cli.kind === 'codex' ? 'Codex' : 'Claude Code'
    // Only a model of this app is required; the program's own account has a default, the global routing decides.
    const model = cli.account === 'global' ? '' : boundedText(input.model, 'model', 300, cli.account === 'app').trim()
    if (cli.account === 'app' && model.startsWith('opencode-free/')) throw new Error(program + ' 只能使用已配置模型。 / ' + program + ' uses configured models only.')
    if ((cli.kind === 'codex' || cli.account !== 'app') && !this.programs) throw new Error('This program is not available yet; try again shortly')
    if (!input.workspaceId) throw new Error('Select an authorized folder for ' + program)
    const setup = input.commander === undefined ? undefined : validateCommanderSetup(input.commander)
    const commanderSession = setup ? boundedText(input.workSession, 'Work session', 80, true) : undefined
    if (setup && !this.commander) throw new Error('The commander is not available yet; try again shortly')
    const entry: Entry = { pty: null, current: { id, sessionId: '', running: false, starting: true, data: '', cursor: 0, error: '', reset: false }, output: emptyOutput(), input, access: '', program }
    this.entries.set(id, entry)
    try {
      await loadLoginPath()
      const launch = cli.kind === 'codex' ? this.programs!.locateCodex() : this.locate() ?? undefined
      if (launch === undefined) throw new Error(cli.kind === 'codex' ? CODEX_MISSING : CLAUDE_MISSING)
      if (launch === null) throw new Error('这个程序在这里无法显示在终端中：请安装 Node.js。 / This program cannot be shown in a terminal here: install Node.js.')
      const remote = this.programs?.describeRemote ? await this.programs.describeRemote(input) : undefined
      if (remote && cli.kind !== 'claude') throw new Error('服务器上的文件夹只能用 Claude Code 打开。 / A folder on a server opens in Claude Code only.')
      if (remote && setup) throw new Error('总指挥只在本机文件夹里工作。 / A commander works in folders on this computer only.')
      const { scope, sessionScope, group } = remote ? await this.remoteScope(remote) : await resolveScope(this.storage, input)
      // A group's folders on servers are not lost: the commander and the tab's program read them through the app's tools.
      const servers = !remote && input.groupId && (input.accessScope ?? 'group') === 'group' && this.programs?.groupServers ? await this.programs.groupServers(input) : []
      entry.access = JSON.stringify(remote ?? scope)
      if (remote) entry.remote = true
      const own = cli.account === 'own'
      // The user's own Claude Code keeps its configuration, conversations and trust questions where they are.
      const ownEnv = cli.kind === 'claude' && own ? await withCliEnvironment(ownClaudeEnvironment(launch), 'claude', cli.environment, this.programs?.environment) : undefined
      const configDir = ownEnv ? ownEnv.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude') : this.configDir
      const saved = cli.kind === 'codex' || input.newSession ? '' : claudeSessionId(boundedText(input.sessionId || '', 'Claude Code session', 140), sessionScope, input.movedSession === true)
      const sessionId = saved || randomUUID()
      // A tab moved to other folders restarts: its previous process must be gone before the conversation goes on.
      const ending = input.workSession ? this.ending.get(input.workSession) : undefined
      if (ending) await ending
      const resume = !!saved && await claudeTranscriptExists(configDir, saved)
      if (cli.kind === 'claude' && !own) {
        await prepareClaudeConfig(this.configDir, [scope.directory, ...scope.grants.map(grant => grant.path)])
        // Without hooks the board still reads the conversation log and the screen.
        await writeClaudeHooks(this.configDir, this.hookUrl()).catch(error => console.error('[Claude Code] Status hooks:', error instanceof Error ? error.message : String(error)))
      }
      const spawnPty = this.loadPty()
      if (this.entries.get(id) !== entry) throw new Error('Terminal startup cancelled')
      // A commander gets its agent tools under a token of its own; they end with this terminal.
      let link: CommanderLink | undefined
      if (setup && commanderSession && this.commander) {
        const folders = scope.grants.map(grant => ({ path: grant.path, writable: grant.writable }))
        if (!folders.some(folder => path.relative(folder.path, scope.directory) === '')) folders.unshift({ path: scope.directory, writable: scope.writable })
        link = await this.commander.attach({ session: commanderSession, terminal: id, workers: setup.workers, models: setup.models,
          scope: { directory: scope.directory, folders, commands: scope.commands, servers: servers.map(({ key, hostId, hostName, path: where, writable, commands }) => ({ key, hostId, hostName, path: where, writable, commands })) } })
        entry.commander = commanderSession
        if (this.entries.get(id) !== entry) { this.commander.detach(commanderSession, id); throw new Error('Terminal startup cancelled') }
      }
      const instructions = (remote ? remoteInstructions(remote) : workspaceInstructions(scope, false, group?.name) + (servers.length && !link ? serverFolderInstructions(servers) : ''))
        + (link ? '\n\n' + link.instructions : '')
      // A server folder: no tools of Claude Code's own (they would see the empty local folder), the app's tools instead.
      const remoteTools = remote ? await this.programs!.openRemoteTools!(remote)
        : servers.length && !link && this.programs?.openServerTools ? await this.programs.openServerTools(servers) : undefined
      if (remoteTools) entry.release = remoteTools.release
      const tools: { url: string; token: string } | undefined = remoteTools ?? link
      if (this.entries.get(id) !== entry) { entry.release?.(); throw new Error('Terminal startup cancelled') }
      const terminalEnv = { TERM: 'xterm-256color', COLORTERM: 'truecolor', [TERMINAL_VARIABLE]: id }
      let args: string[], env: Record<string, string>
      if (cli.kind === 'claude') {
        const connection = own ? undefined : cli.account === 'global' ? await this.programs!.connectClaude('', 'global') : this.resolveConnection ? await this.resolveConnection(model) : this.getProxyConfig()
        const selectedModel = connection && 'model' in connection ? connection.model : model
        args = [...claudeCodeArgs({ model: selectedModel, scope, sessionId, resume, print: false, systemPrompt: instructions }),
          // Claude Code's own default may be its auto mode, which approves edits and commands by itself; the folder's
          // permissions promise that they are asked for (Shift+Tab still changes it for this session).
          '--permission-mode', 'default',
          // The token stays out of the command line, which other programs can read.
          ...(remote ? ['--tools', ''] : []),
          ...(tools ? ['--mcp-config', JSON.stringify({ mcpServers: { [AGENT_MCP_SERVER]: { type: 'http', url: tools.url, headers: { Authorization: 'Bearer ${' + AGENT_TOKEN_ENV + '}' } } } }),
            '--allowedTools', link ? 'mcp__' + AGENT_MCP_SERVER : REMOTE_READ_TOOLS.map(name => 'mcp__' + AGENT_MCP_SERVER + '__' + name).join(',')] : [])]
        env = { ...(ownEnv ?? claudeCodeEnvironment(launchEnvironment(launch), connection!, model, this.configDir, launch)), ...terminalEnv,
          // wait_agents may block for up to ten minutes.
          ...(tools ? { [AGENT_TOKEN_ENV]: tools.token, MCP_TIMEOUT: '30000', MCP_TOOL_TIMEOUT: String(15 * 60 * 1000) } : {}) }
      } else {
        const start: Record<string, string | undefined> = { ...launchEnvironment(launch), ...launch.env }
        if (!launch.env?.ELECTRON_RUN_AS_NODE) delete start.ELECTRON_RUN_AS_NODE
        // On its own sign-in, the launch environment may choose another CODEX_HOME.
        const base: Record<string, string | undefined> = own ? await withCliEnvironment(start, 'codex', cli.environment, this.programs?.environment) : start
        let provider: { baseURL: string } | undefined, codexModel = model
        if (!own) {
          // The app's own CODEX_HOME, as for the agents it starts: the user's sign-in and settings stay untouched.
          const connection = await this.programs!.connectCodex(cli.account), root = path.join(this.storage.home, 'data', 'orchestration', 'codex')
          await mkdir(root, { recursive: true })
          provider = { baseURL: connection.baseURL }; codexModel = connection.model || model
          Object.assign(base, { CODEX_HOME: root, [MODEL_KEY_ENV]: connection.apiKey })
        }
        const folders = [...new Set(scope.grants.map(grant => grant.path).filter(dir => path.relative(dir, scope.directory) !== ''))]
        args = codexWorkArgs({ directory: scope.directory, folders, writable: scope.writable, commands: scope.commands, model: codexModel, instructions, provider, toolsUrl: tools?.url })
        env = { ...Object.fromEntries(Object.entries(base).filter((item): item is [string, string] => item[1] !== undefined)), ...terminalEnv, ...(tools ? { [AGENT_TOKEN_ENV]: tools.token } : {}) }
      }
      const terminal = spawnPty(launch.file, [...launch.prefix, ...args], { name: 'xterm-256color', cols: input.cols, rows: input.rows, cwd: scope.directory, useConptyDll: process.platform === 'win32', env })
      entry.pty = terminal
      // Answered here with the view's colours: the view's own reply would come too late (see terminalReplies.ts).
      const colors = new ColorQueryAnswerer(readTerminalColors(input.colors) ?? DEFAULT_TERMINAL_COLORS)
      entry.current = { ...entry.current, sessionId: cli.kind === 'claude' ? sessionPrefix(sessionScope) + sessionId : '', running: true, starting: false }
      this.mirrors.open(id, { source: cli.kind, directory: remote ? remote.hostName + ':' + remote.path : scope.directory, label: input.label, cols: input.cols, rows: input.rows, workSession: input.workSession,
        ...(cli.kind === 'claude' ? { conversation: { agent: 'claude' as const, id: sessionId, home: configDir } } : {}),
        // The main process answers the program's queries at once (see terminalReplies.ts).
        reply: data => { if (entry.pty === terminal) terminal.write(data) } })
      terminal.onData(chunk => {
        if (this.entries.get(id) !== entry) return
        const replies = colors.replies(chunk)
        if (replies) terminal.write(replies)
        entry.output = appendOutput(entry.output, chunk, OUTPUT_LIMIT)
        this.mirrors.data(id, chunk)
      })
      terminal.onExit(({ exitCode }) => {
        if (entry.pty !== terminal) return
        entry.pty = null
        this.mirrors.ended(id)
        if (entry.commander) this.commander?.detach(entry.commander, id)
        entry.release?.()
        if (process.platform === 'win32') { try { terminal.kill() } catch { /* already released */ } }
        entry.current = { ...entry.current, running: false, starting: false, error: exitCode ? program + ' exited (code ' + exitCode + ')' : '' }
      })
      return this.poll(id, 0)
    } catch (error) {
      if (this.entries.get(id) === entry) this.entries.delete(id)
      if (entry.commander) this.commander?.detach(entry.commander, id)
      entry.release?.()
      throw error
    }
  }
  /** An empty folder of this app, one per server folder, where Claude Code runs for it. */
  private async remoteScope(remote: RemoteWorkScope) {
    const directory = path.join(this.storage.home, 'data', 'claude-code', 'remote', createHash('sha256').update(remote.workspaceId + '\0' + remote.path).digest('hex').slice(0, 16))
    await mkdir(directory, { recursive: true })
    return { scope: { directory, grants: [], writable: false, commands: false } as ClaudeCodeScope, sessionScope: 'remote:' + remote.workspaceId + ':' + remote.path, group: undefined }
  }
  private entry(id: string) {
    boundedText(id, 'terminal ID', 36, true)
    const entry = this.entries.get(id)
    if (!entry) throw new Error('Terminal is no longer active')
    return entry
  }
  poll(id: string, cursor: number): TerminalSnapshot {
    const entry = this.entry(id)
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > entry.output.cursor) throw new Error('Invalid terminal output cursor')
    const { data, reset } = readOutput(entry.output, cursor, OUTPUT_LIMIT)
    return { ...entry.current, cursor: entry.output.cursor, reset, data }
  }
  write(id: string, data: string, source: 'user' | 'brain' = 'user', command?: string) {
    const entry = this.entry(id)
    if (typeof data !== 'string' || data.length > 65536) throw new Error('Invalid terminal input')
    // The view's answers to queries, given already, would reach the program as typed text, and their Esc stops its turn.
    data = withoutTerminalReplies(data)
    if (!data) return
    if (!entry.current.running || !entry.pty) throw new Error(entry.current.starting
      ? 'Claude Code 终端仍在启动，请稍候。 / Claude Code terminal is still starting; wait before typing.'
      : 'Claude Code 已退出，无法接回原进程。重新启动会创建新进程，先前任务不会自动继续。 / Claude Code has exited. Starting again creates a new process; the previous task will not resume automatically.')
    this.mirrors.input(id, data, source, command)
    entry.pty.write(data)
  }
  resize(id: string, cols: number, rows: number) {
    const entry = this.entry(id)
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || cols > 500 || rows < 2 || rows > 250) throw new Error('Invalid terminal dimensions')
    entry.pty?.resize(cols, rows)
    this.mirrors.resize(id, cols, rows)
  }
  /** The Work session was renamed in the renderer. */
  label(id: string, label: string) { this.entry(id); this.mirrors.label(id, label) }
  /** End tabs whose folders or permissions changed; each view reconnects under the current grants. */
  async refreshAccess() {
    for (const entry of this.entries.values()) {
      if (!entry.pty) continue
      const now = entry.remote ? await (this.programs?.describeRemote?.(entry.input) ?? Promise.resolve(undefined)).then(value => value ? JSON.stringify(value) : '', () => '')
        : await resolveScope(this.storage, entry.input).then(result => JSON.stringify(result.scope), () => '')
      if (now === entry.access) continue
      const terminal = entry.pty
      entry.pty = null
      this.mirrors.ended(entry.current.id)
      if (entry.commander) this.commander?.detach(entry.commander, entry.current.id)
      entry.release?.()
      entry.current = { ...entry.current, running: false, starting: false, error: '', accessChanged: true }
      try { terminal.kill() } catch (error) { console.error('[Claude Code] End terminal after permission change:', error instanceof Error ? error.message : String(error)) }
    }
  }
  async close(id?: string) {
    const ids = id === undefined ? [...this.entries.keys()] : [boundedText(id, 'terminal ID', 36, true)]
    for (const key of ids) {
      const entry = this.entries.get(key)
      if (!entry) continue
      this.entries.delete(key)
      this.mirrors.close(key)
      if (entry.commander) this.commander?.detach(entry.commander, key)
      entry.release?.()
      const terminal = entry.pty
      entry.pty = null
      const done = closeTerminalProcess(terminal), settled = done.then(() => undefined, () => undefined)
      const session = entry.input.workSession
      if (session) this.ending.set(session, settled)
      try { await done } finally { if (session && this.ending.get(session) === settled) this.ending.delete(session) }
    }
  }
}
