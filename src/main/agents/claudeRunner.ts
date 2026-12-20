import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { ModelConnection } from '../../shared/modelConnection'
import type { AgentAccount, AgentUsage } from '../../shared/orchestration.ts'
import { CLAUDE_MISSING, claudeCodeEnvironment, findClaudeCode, ownClaudeEnvironment, prepareClaudeConfig, type ClaudeCodeLaunch } from '../companion/claudeCode.ts'
import { loadLoginPath, withLoginPath } from '../companion/loginPath.ts'
import { withCliEnvironment, type CliEnvironmentApply } from './cliEnvironments.ts'
import { describeArguments, runJsonLines, type AgentResult, type AgentRunner, type AgentTurn } from './runner.ts'
import { AGENT_MCP_SERVER, AGENT_TOKEN_ENV, type AgentToolServer } from './toolServer.ts'

const WRITE_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'EnterWorktree', 'ExitWorktree']
const COMMAND_TOOLS = ['Bash', 'PowerShell']
const TOOL_PREFIX = 'mcp__' + AGENT_MCP_SERVER + '__'

export function claudeRunArgs(turn: Pick<AgentTurn, 'folders' | 'native' | 'instructions' | 'model' | 'tools'>, session: { id: string; resume: boolean }, url: string): string[] {
  const allowed = [...(turn.tools.length ? ['mcp__' + AGENT_MCP_SERVER] : []), ...(turn.native === 'write' ? COMMAND_TOOLS : [])]
  return [
    '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    ...(turn.model ? ['--model', turn.model] : []),
    // Hooks and servers of a project are not loaded: opening a folder must not run programs from it.
    '--setting-sources', 'user', '--strict-mcp-config',
    // The token stays out of the command line, which other programs can read.
    ...(turn.tools.length ? ['--mcp-config', JSON.stringify({ mcpServers: { [AGENT_MCP_SERVER]: { type: 'http', url, headers: { Authorization: 'Bearer ${' + AGENT_TOKEN_ENV + '}' } } } })] : []),
    ...(turn.folders.length ? ['--add-dir', ...turn.folders] : []),
    ...(turn.native === 'none' ? ['--tools', ''] : turn.native === 'read' ? ['--disallowedTools', [...WRITE_TOOLS, ...COMMAND_TOOLS].join(',')] : ['--permission-mode', 'acceptEdits']),
    ...(allowed.length ? ['--allowedTools', allowed.join(',')] : []),
    ...(session.resume ? ['--resume', session.id] : ['--session-id', session.id]),
    ...(turn.instructions ? ['--append-system-prompt', turn.instructions] : []),
  ]
}

/** The user's own sign-in and settings, without what marks a program as running inside another Claude Code. */
export const ownEnvironment: (launch: ClaudeCodeLaunch) => Record<string, string> = ownClaudeEnvironment

export function claudeUsage(usage: any): AgentUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined
  const cached = Number(usage.cache_read_input_tokens) || 0
  return { input: (Number(usage.input_tokens) || 0) + (Number(usage.cache_creation_input_tokens) || 0) + cached, output: Number(usage.output_tokens) || 0, cached }
}

export class ClaudeRunner implements AgentRunner {
  readonly kind = 'claude' as const
  /** `connect`: the connection of an agent on the app's models or the global routing (no model there: Claude Code's default). */
  private readonly options: { home: string; server: AgentToolServer; connect: (model: string, account: AgentAccount) => Promise<ModelConnection>; locate?: () => ClaudeCodeLaunch | null
    /** The user's launch environments, for an agent on its own sign-in. */
    environment?: CliEnvironmentApply }
  constructor(options: ClaudeRunner['options']) { this.options = options }
  private locate() { return (this.options.locate ?? (() => findClaudeCode()))() }
  async program() { await loadLoginPath(); const launch = this.locate(); return { kind: this.kind, available: !!launch, path: launch?.display || '' } }

  async run(turn: AgentTurn): Promise<AgentResult> {
    await loadLoginPath()
    const launch = this.locate()
    if (!launch) throw new Error(CLAUDE_MISSING)
    let env: Record<string, string>, model = turn.model
    if (turn.account === 'own') env = await withCliEnvironment(ownEnvironment(launch), 'claude', turn.environment, this.options.environment)
    else {
      const configDir = path.join(this.options.home, 'data', 'claude-code', 'config'), connection = await this.options.connect(turn.model, turn.account)
      await prepareClaudeConfig(configDir)
      env = claudeCodeEnvironment(withLoginPath(process.env, [path.dirname(launch.file)]), connection, turn.model, configDir, launch)
      model = connection.model
    }
    const access = await this.options.server.open(turn.tools)
    const session = { id: turn.sessionId || randomUUID(), resume: !!turn.sessionId }
    const texts: string[] = [], open = new Map<string, string>()
    let partial = '', outcome: { error: string; text: string } | undefined, usage: AgentUsage | undefined
    try {
      const { code, stderr } = await runJsonLines({ home: this.options.home, kind: 'claude-code', file: launch.file, args: [...launch.prefix, ...claudeRunArgs({ ...turn, model }, session, access.url)], cwd: turn.directory,
        env: { ...env, [AGENT_TOKEN_ENV]: access.token, MCP_TIMEOUT: '30000', MCP_TOOL_TIMEOUT: String(15 * 60 * 1000) }, input: turn.prompt, marker: session.id, signal: turn.signal,
        onLine: event => {
          // Claude Code's own helpers report through it; their inner steps are not the reply.
          if (event.parent_tool_use_id) return
          if (event.type === 'system' && event.subtype === 'init' && typeof event.session_id === 'string') turn.onEvent({ type: 'session', id: session.id = event.session_id })
          else if (event.type === 'stream_event') {
            const inner = event.event
            if (inner?.type === 'content_block_start') partial = ''
            else if (inner?.type === 'content_block_delta' && inner.delta?.type === 'text_delta' && typeof inner.delta.text === 'string') turn.onEvent({ type: 'partial', text: partial += inner.delta.text })
          } else if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
            for (const block of event.message.content) {
              if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) { texts.push(block.text); partial = ''; turn.onEvent({ type: 'partial', text: '' }); turn.onEvent({ type: 'text', text: block.text }) }
              if (block?.type === 'tool_use' && typeof block.id === 'string' && !open.has(block.id)) {
                const name = String(block.name || 'tool').replace(TOOL_PREFIX, '')
                open.set(block.id, name)
                turn.onEvent({ type: 'tool', id: block.id, name, title: describeArguments(block.input), status: 'running' })
              }
            }
          } else if (event.type === 'user' && Array.isArray(event.message?.content)) {
            for (const block of event.message.content) if (block?.type === 'tool_result' && open.has(block.tool_use_id)) turn.onEvent({ type: 'tool', id: block.tool_use_id, name: open.get(block.tool_use_id)!, title: '', status: block.is_error ? 'error' : 'completed' })
          } else if (event.type === 'result') {
            const text = typeof event.result === 'string' ? event.result : ''
            const failed = event.is_error === true || (typeof event.subtype === 'string' && event.subtype !== 'success')
            outcome = { text, error: failed ? text || (Array.isArray(event.errors) ? event.errors.join('\n') : '') || String(event.subtype || 'Claude Code failed') : '' }
            usage = claudeUsage(event.usage)
          }
        } })
      const error = outcome?.error || (!outcome ? 'Claude Code exited (code ' + code + ')' + (stderr ? ': ' + stderr.slice(-1500) : '') : '')
      if (!error && !texts.length && outcome?.text.trim()) turn.onEvent({ type: 'text', text: outcome.text })
      return { sessionId: session.id, text: outcome && !outcome.error ? outcome.text || texts.at(-1) || '' : texts.at(-1) || '', error: error.slice(0, 4000), usage }
    } finally { access.release() }
  }
}
