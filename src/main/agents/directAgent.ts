import { randomUUID } from 'node:crypto'
import { readDirectAgentInput, type DirectAgentInput, type DirectAgentState } from '../../shared/directAgent.ts'
import type { AgentEntry } from '../../shared/orchestration.ts'
import type { ChatMessage } from './builtinRunner.ts'
import { describeArguments, type AgentEvent, type AgentRunner } from './runner.ts'
import { workspaceTools, type AgentTool, type SshRun, type ToolProject } from './workspaceTools.ts'

/** The folders of a Work session as the built-in agent reaches them. */
export interface DirectScope {
  /** Shown to the model: where it works and what it may do. */
  folders: Array<{ label: string; writable: boolean }>
  projects: ToolProject[]
  /** Whole editable folders may run commands; each one waits for the user's yes. */
  commands: boolean
}
export interface DirectAgentsOptions {
  runner: AgentRunner
  resolve: (input: DirectAgentInput) => Promise<DirectScope>
  /** Saved conversations of the built-in agent. */
  read: (sessionId: string) => Promise<ChatMessage[]>
  ssh?: SshRun
  onChange: (session: string) => void
  now?: () => number
}
interface Agent extends DirectAgentState {
  abort?: AbortController
  partial?: AgentEntry
  decide?: (allow: boolean) => void
}

const MAX_ENTRIES = 400, ENTRY_LIMIT = 8000
const DECLINED = 'The user declined this command; it was not run. Do not run it again unless the user asks for it. Go on without it, or ask the user what to do.'

export function directInstructions(scope: DirectScope): string {
  return ['You are the built-in agent of DailyWorkMate, working with the user in a Work tab. The user talks to you directly.',
    'Folders you work in (use the project names with the tools): ' + scope.projects.map((project, index) => `${project.key} = ${scope.folders[index]?.label || project.path} (${project.writable ? 'read and write' : 'READ ONLY'})`).join('; ') + '.',
    scope.projects.some(project => project.writable) ? 'Change files only with write_file and edit_file, and only when the user asked for it.' : 'The folders are read only: you cannot change files.',
    scope.commands ? 'run_command asks the user first; a declined command is not run.' : 'Commands are not available in this session.',
    'Inspect files with the tools before you answer questions about them. Only claim what tool output confirms. Reply in the user\'s language.'].join('\n')
}

/** Turns a saved conversation into the log a tab shows. */
export function historyEntries(messages: readonly ChatMessage[], at = 0): AgentEntry[] {
  const results = new Map(messages.filter(message => message.role === 'tool').map(message => [message.tool_call_id, message.content || '']))
  return messages.flatMap((message, index): AgentEntry[] => {
    const entry = (kind: AgentEntry['kind'], text: string, extra: Partial<AgentEntry> = {}): AgentEntry => ({ id: 'h' + index + (extra.id || ''), at, kind, text: text.slice(0, ENTRY_LIMIT), ...extra })
    if (message.role === 'user' && message.content) return [entry('user', message.content)]
    if (message.role !== 'assistant') return []
    let args: unknown
    return [...(message.content?.trim() ? [entry('text', message.content)] : []),
      ...(message.tool_calls || []).map(call => {
        try { args = JSON.parse(call.function.arguments) } catch { args = undefined }
        return { ...entry('tool', describeArguments(args)), id: call.id, name: call.function.name, status: (results.get(call.id) || '').startsWith('Error:') ? 'error' as const : 'completed' as const }
      })]
  }).slice(-MAX_ENTRIES)
}

/**
 * The built-in agent of each direct Work tab. A turn runs in the main process, so it goes on while the tab is hidden;
 * the conversation is saved by the runner and continues with the session id the tab keeps.
 */
export class DirectAgents {
  private readonly agents = new Map<string, Agent>()
  private readonly turns = new Set<Promise<void>>()
  private readonly options: DirectAgentsOptions
  constructor(options: DirectAgentsOptions) { this.options = options }
  private now() { return this.options.now?.() ?? Date.now() }

  state(session: string): DirectAgentState {
    const agent = this.agents.get(session)
    if (!agent) return { status: 'idle', entries: [], sessionId: '', error: '' }
    const { abort: _abort, partial: _partial, decide: _decide, ...state } = agent
    return { ...state, entries: [...state.entries] }
  }

  async send(value: unknown): Promise<DirectAgentState> {
    const input = readDirectAgentInput(value)
    const busy = () => this.agents.get(input.session)?.status === 'running'
    const BUSY = '内置代理还在工作，请等它这一轮结束或先停止。 / The agent is still working. Wait for its turn to end, or stop it.'
    if (busy()) throw new Error(BUSY)
    const scope = await this.options.resolve(input)
    // A tab opened again after a restart: its log starts with the saved conversation.
    const saved = !this.agents.has(input.session) && input.sessionId ? await this.history(input.sessionId).catch(() => []) : []
    if (busy()) throw new Error(BUSY)
    const current = this.agents.get(input.session)
    const agent: Agent = current ?? { status: 'idle', entries: saved, sessionId: input.sessionId, error: '' }
    if (!current) this.agents.set(input.session, agent)
    if (!agent.sessionId) agent.sessionId = input.sessionId
    const abort = new AbortController()
    Object.assign(agent, { status: 'running', error: '', abort, approval: undefined, entries: [...agent.entries, this.entry('user', input.message)].slice(-MAX_ENTRIES) })
    this.changed(input.session)
    const running = this.work(input, agent, scope, abort).catch(error => console.error('[Agents] Direct turn:', error instanceof Error ? error.message : String(error)))
      .finally(() => { this.turns.delete(running) })
    this.turns.add(running)
    return this.state(input.session)
  }

  async stop(session: string) {
    const agent = this.agents.get(session)
    agent?.abort?.abort(new Error('Stopped'))
  }
  async answer(session: string, id: string, allow: boolean) {
    const agent = this.agents.get(session)
    if (!agent?.approval || agent.approval.id !== id || !agent.decide) throw new Error('这条命令已不再等待确认。 / This command is no longer waiting for an answer.')
    agent.decide(allow === true)
  }
  async history(sessionId: string): Promise<AgentEntry[]> {
    if (typeof sessionId !== 'string' || !/^[0-9a-f-]{36}$/.test(sessionId)) throw new Error('Invalid agent session')
    return historyEntries(await this.options.read(sessionId), this.now())
  }
  async close(session: string) {
    await this.stop(session)
    this.agents.delete(session)
  }
  async dispose() {
    for (const agent of this.agents.values()) agent.abort?.abort(new Error('Stopped'))
    await Promise.all([...this.turns])
  }

  private tools(session: string, agent: Agent, scope: DirectScope): AgentTool[] {
    const tools = workspaceTools(scope.projects, this.options.ssh).filter(tool => scope.commands || tool.name !== 'run_command')
    return tools.map(tool => tool.name !== 'run_command' ? tool : {
      ...tool,
      run: async (args, signal) => {
        const allowed = await new Promise<boolean>((resolve, reject) => {
          const stop = () => reject(signal.reason ?? new Error('Stopped'))
          if (signal.aborted) return stop()
          agent.approval = { id: randomUUID().slice(0, 8), command: String(args.command ?? '').slice(0, 4000), folder: [args.project, args.path].filter(item => typeof item === 'string' && item).join(': ') }
          agent.decide = allow => { signal.removeEventListener('abort', stop); resolve(allow) }
          signal.addEventListener('abort', stop, { once: true })
          this.changed(session)
        }).finally(() => { agent.approval = undefined; agent.decide = undefined; this.changed(session) })
        return allowed ? tool.run(args, signal) : DECLINED
      },
    })
  }

  private async work(input: DirectAgentInput, agent: Agent, scope: DirectScope, abort: AbortController) {
    let status: DirectAgentState['status']
    try {
      const result = await this.options.runner.run({ prompt: input.message, instructions: directInstructions(scope), directory: scope.projects[0]?.path || '', folders: [], native: 'none',
        tools: this.tools(input.session, agent, scope), account: input.account, model: input.model, sessionId: agent.sessionId, signal: abort.signal, onEvent: event => this.event(input.session, agent, event) })
      if (result.sessionId) agent.sessionId = result.sessionId
      agent.error = abort.signal.aborted ? '' : result.error.slice(0, 4000)
      status = abort.signal.aborted ? 'stopped' : result.error ? 'failed' : 'done'
    } catch (error) {
      status = abort.signal.aborted ? 'stopped' : 'failed'
      agent.error = status === 'stopped' ? '' : (error instanceof Error ? error.message : String(error)).slice(0, 4000)
    }
    const entries = agent.entries.map(entry => entry === agent.partial ? { ...entry, status: undefined } : entry.status === 'running' ? { ...entry, status: 'error' as const } : entry)
    Object.assign(agent, { status, abort: undefined, partial: undefined, approval: undefined, decide: undefined,
      entries: (agent.error ? [...entries, this.entry('error', agent.error)] : entries).slice(-MAX_ENTRIES) })
    this.changed(input.session)
  }

  private entry(kind: AgentEntry['kind'], value: string, extra: Partial<AgentEntry> = {}): AgentEntry {
    return { id: Math.random().toString(36).slice(2, 10), at: this.now(), kind, text: value.length <= ENTRY_LIMIT ? value : value.slice(0, ENTRY_LIMIT - 1) + '…', ...extra }
  }
  private event(session: string, agent: Agent, event: AgentEvent) {
    if (event.type === 'session') { agent.sessionId = event.id; this.changed(session); return }
    if (event.type === 'terminal' || event.type === 'waiting') return
    if (event.type === 'partial') {
      if (!event.text) { if (agent.partial) agent.entries = agent.entries.filter(entry => entry !== agent.partial); agent.partial = undefined }
      else if (agent.partial) agent.partial.text = event.text.slice(-ENTRY_LIMIT)
      else { agent.partial = this.entry('text', event.text, { status: 'running' }); agent.entries = [...agent.entries, agent.partial] }
    } else if (event.type === 'text') agent.entries = [...agent.entries, this.entry('text', event.text)]
    else {
      const existing = agent.entries.findLast(entry => entry.kind === 'tool' && entry.id === event.id && entry.status === 'running')
      if (existing) Object.assign(existing, { status: event.status, ...(event.title ? { text: event.title } : {}) })
      else agent.entries = [...agent.entries, { ...this.entry('tool', event.title), id: event.id, name: event.name, status: event.status }]
    }
    if (agent.entries.length > MAX_ENTRIES) agent.entries = agent.entries.slice(-MAX_ENTRIES)
    this.changed(session)
  }
  private changed(session: string) {
    try { this.options.onChange(session) } catch (error) { console.error('[Agents] Direct change listener:', error instanceof Error ? error.message : String(error)) }
  }
}
