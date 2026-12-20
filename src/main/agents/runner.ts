import { spawn, type ChildProcess } from 'node:child_process'
import type { AgentAccount, AgentKind, AgentProgram, AgentUsage } from '../../shared/orchestration.ts'
import { staleProcessesReaped, trackProcess } from '../companion/processRegistry.ts'
import { stopChildProcess } from '../companion/processTree.ts'
import type { AgentTool } from './workspaceTools.ts'

export type AgentEvent =
  | { type: 'session'; id: string }
  /** A complete piece of the reply. */
  | { type: 'text'; text: string }
  /** The piece being written, whole so far; empty once it is complete. */
  | { type: 'partial'; text: string }
  | { type: 'tool'; id: string; name: string; title: string; status: 'running' | 'completed' | 'error' }
  /** The task runs in this visible terminal (see TerminalRunner). */
  | { type: 'terminal'; id: string }
  /** In its terminal, the agent waits for the user's answer (an approval or a question). */
  | { type: 'waiting'; question: string }
export interface AgentTurn {
  prompt: string
  /** Rules for the whole session. */
  instructions: string
  /** The folder the agent works in. */
  directory: string
  /** More folders it may use in the same way. */
  folders: string[]
  /** What its own file and command tools may do in these folders. `none`: only `tools` reach the project. */
  native: 'write' | 'read' | 'none'
  tools: readonly AgentTool[]
  account: AgentAccount
  model: string
  /** A launch environment of the user's (Claude Code or Codex on its own sign-in). */
  environment?: string
  /** '' starts a new session. */
  sessionId: string
  signal: AbortSignal
  onEvent: (event: AgentEvent) => void
  /** The command run task this turn belongs to; a terminal runner keeps one terminal per task. */
  task?: { run: string; task: string; title: string }
}
export interface AgentResult { sessionId: string; text: string; error: string; usage?: AgentUsage }
export interface AgentRunner {
  readonly kind: AgentKind
  program: () => Promise<AgentProgram>
  run: (turn: AgentTurn) => Promise<AgentResult>
}

export const describeArguments = (input: unknown): string => {
  if (!input || typeof input !== 'object') return ''
  const values = input as Record<string, unknown>
  const value = values.title ?? values.file_path ?? values.path ?? values.pattern ?? values.command ?? values.task_id ?? values.url ?? values.query ?? values.description
  return (typeof values.project === 'string' ? values.project + ': ' : '') + (typeof value === 'string' ? value.replace(/\s+/g, ' ').slice(0, 300) : '')
}

/** Runs a command-line agent that takes its task on stdin and prints one JSON event per line. */
export async function runJsonLines(options: {
  home: string; kind: string; file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; input: string
  /** Text on the command line by which a process left over from a crash is recognized. */
  marker: string
  signal: AbortSignal; onLine: (event: Record<string, any>) => void
}): Promise<{ code: number | null; stderr: string }> {
  await staleProcessesReaped(options.home)
  if (options.signal.aborted) throw new Error('Cancelled')
  const spawnedAfter = Date.now()
  const child: ChildProcess = spawn(options.file, options.args, { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  trackProcess(options.home, child, { kind: options.kind, executable: options.file, marker: options.marker, spawnedAfter, spawnedBefore: Date.now(), group: false })
  let stopping: Promise<void> | undefined
  const stop = () => { stopping ||= stopChildProcess(child).catch(() => { child.kill('SIGKILL') }) }
  options.signal.addEventListener('abort', stop, { once: true })
  let buffered = '', stderr = ''
  const line = (value: string) => {
    if (!value.trim()) return
    let event: unknown
    try { event = JSON.parse(value) } catch { stderr = (stderr + value + '\n').slice(-4000); return }
    if (event && typeof event === 'object') options.onLine(event as Record<string, any>)
  }
  child.stdout!.setEncoding('utf8')
  child.stdout!.on('data', (chunk: string) => { buffered += chunk; const lines = buffered.split('\n'); buffered = lines.pop() || ''; lines.forEach(line) })
  child.stderr!.setEncoding('utf8')
  child.stderr!.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4000) })
  child.stdin!.on('error', () => {})
  child.stdin!.end(options.input)
  try {
    const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve) })
    line(buffered)
    await stopping
    if (options.signal.aborted) throw new Error('Cancelled')
    return { code, stderr: stderr.trim() }
  } finally { options.signal.removeEventListener('abort', stop) }
}
