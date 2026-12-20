import type { ConversationRef } from '../../shared/agentBoard.ts'
import { ColorQueryAnswerer, DEFAULT_TERMINAL_COLORS, withoutTerminalReplies } from '../../shared/terminalReplies.ts'
import type { TerminalSnapshot } from '../../shared/companion.ts'
import type { TerminalTaskLink } from '../../shared/terminalBrain.ts'
import { TERMINAL_VARIABLE } from '../agentBoard/claudeHooks.ts'
import { closeTerminalProcess, type TerminalProcess, type TerminalSpawn } from '../companion/terminalProcess.ts'
import { WorkTerminalMirrors } from '../terminal/workMirrors.ts'

const OUTPUT_LIMIT = 2 * 1024 * 1024
export const MAX_AGENT_TERMINALS = 12

export interface AgentTerminalInput {
  id: string
  agent: 'claude' | 'codex'
  file: string; args: string[]; cwd: string; env: Record<string, string>
  label: string
  task?: TerminalTaskLink
  conversation?: ConversationRef
  cols?: number; rows?: number
}
interface Entry {
  pty: TerminalProcess | null
  current: TerminalSnapshot
  output: string
  cursor: number
  exit: Promise<number | null>
  finish: (code: number | null) => void
}

/**
 * The terminals in which Claude Code and Codex work on the tasks of a command run. They belong to the run, not to a
 * view: the Work tab of the run shows them (and the user may type into them), and closing that view leaves them
 * running. Like Work tabs they are mirrored, so the agent board and terminal access see them.
 */
export class AgentTerminals {
  readonly mirrors = new WorkTerminalMirrors()
  private readonly entries = new Map<string, Entry>()
  private readonly spawn: () => TerminalSpawn
  constructor(spawn: () => TerminalSpawn) { this.spawn = spawn }

  has(id: string) { return this.entries.has(id) }
  running(id: string) { return !!this.entries.get(id)?.pty }

  open(input: AgentTerminalInput): TerminalSnapshot {
    if (this.entries.has(input.id)) throw new Error('This task terminal is already open')
    if ([...this.entries.values()].filter(entry => entry.pty).length >= MAX_AGENT_TERMINALS) throw new Error(`最多同时运行 ${MAX_AGENT_TERMINALS} 个任务终端。 / At most ${MAX_AGENT_TERMINALS} task terminals can run at once.`)
    const cols = input.cols ?? 120, rows = input.rows ?? 32
    const terminal = this.spawn()(input.file, input.args, { name: 'xterm-256color', cols, rows, cwd: input.cwd, useConptyDll: process.platform === 'win32',
      // The terminal ID lets Claude Code's status hooks name this terminal (see agentBoard/claudeHooks).
      env: { ...input.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', [TERMINAL_VARIABLE]: input.id } })
    let finish!: (code: number | null) => void
    const entry: Entry = { pty: terminal, output: '', cursor: 0, exit: new Promise(resolve => { finish = resolve }), finish: code => finish(code),
      current: { id: input.id, sessionId: input.conversation?.id || '', running: true, starting: false, data: '', cursor: 0, error: '', reset: false } }
    this.entries.set(input.id, entry)
    // No view may be attached when the agent asks the terminal something: the main process answers (see terminalReplies.ts).
    this.mirrors.open(input.id, { source: input.agent, directory: input.cwd, label: input.label, cols, rows, task: input.task, conversation: input.conversation,
      reply: data => { if (entry.pty === terminal) terminal.write(data) } })
    const colors = new ColorQueryAnswerer(DEFAULT_TERMINAL_COLORS)
    terminal.onData(chunk => {
      if (this.entries.get(input.id) !== entry) return
      const replies = colors.replies(chunk)
      if (replies) terminal.write(replies)
      entry.output = (entry.output + chunk).slice(-OUTPUT_LIMIT)
      entry.cursor += chunk.length
      this.mirrors.data(input.id, chunk)
    })
    terminal.onExit(({ exitCode }) => {
      if (entry.pty !== terminal) return
      entry.pty = null
      this.mirrors.ended(input.id)
      if (process.platform === 'win32') { try { terminal.kill() } catch { /* already released */ } }
      entry.current = { ...entry.current, running: false, error: exitCode ? (input.agent === 'claude' ? 'Claude Code' : 'Codex') + ' exited (code ' + exitCode + ')' : '' }
      entry.finish(exitCode ?? null)
    })
    return this.poll(input.id, 0)
  }
  private entry(id: string) {
    const entry = typeof id === 'string' ? this.entries.get(id) : undefined
    if (!entry) throw new Error('Terminal is no longer active')
    return entry
  }
  poll(id: string, cursor: number): TerminalSnapshot {
    const entry = this.entry(id)
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > entry.cursor) throw new Error('Invalid terminal output cursor')
    const start = entry.cursor - entry.output.length
    return { ...entry.current, cursor: entry.cursor, reset: cursor < start, data: entry.output.slice(Math.max(0, cursor - start)) }
  }
  write(id: string, data: string, source: 'user' | 'brain' = 'user', command?: string) {
    const entry = this.entry(id)
    if (typeof data !== 'string' || data.length > 65536) throw new Error('Invalid terminal input')
    // A view's answers to queries, given already, would reach the agent as typed text, and their Esc stops its turn.
    data = withoutTerminalReplies(data)
    if (!data) return
    if (!entry.pty) throw new Error('这个任务终端已经结束。 / This task terminal has ended.')
    this.mirrors.input(id, data, source, command)
    entry.pty.write(data)
  }
  resize(id: string, cols: number, rows: number) {
    const entry = this.entry(id)
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || cols > 500 || rows < 2 || rows > 250) throw new Error('Invalid terminal dimensions')
    entry.pty?.resize(cols, rows)
    this.mirrors.resize(id, cols, rows)
  }
  label(id: string, label: string) { this.entry(id); this.mirrors.label(id, label) }
  /** Resolves with the exit code when the program ends (at once for an ended one). */
  exited(id: string): Promise<number | null> { return this.entry(id).exit }
  conversation(id: string, conversation: ConversationRef) {
    const entry = this.entries.get(id)
    if (!entry) return
    entry.current = { ...entry.current, sessionId: conversation.id }
    this.mirrors.conversation(id, conversation)
  }
  async close(id: string) {
    const entry = this.entries.get(id)
    if (!entry) return
    this.entries.delete(id)
    this.mirrors.close(id)
    const terminal = entry.pty
    entry.pty = null
    entry.finish(null)
    await closeTerminalProcess(terminal)
  }
  async closeAll() { await Promise.all([...this.entries.keys()].map(id => this.close(id))) }
}
