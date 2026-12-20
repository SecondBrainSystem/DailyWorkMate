import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { ConversationRef } from '../../shared/agentBoard.ts'
import type { ModelConnection } from '../../shared/modelConnection'
import { claudeHome, codexHome, TranscriptFollower } from '../agentBoard/transcripts.ts'
import { CLAUDE_MISSING, claudeCodeEnvironment, findClaudeCode, prepareClaudeConfig, type ClaudeCodeLaunch } from '../companion/claudeCode.ts'
import { loadLoginPath, withLoginPath } from '../companion/loginPath.ts'
import { findCodexConversation } from '../terminal/tasks.ts'
import type { AgentTerminals } from './agentTerminals.ts'
import { withCliEnvironment, type CliEnvironmentApply } from './cliEnvironments.ts'
import { claudeRunArgs, ownEnvironment } from './claudeRunner.ts'
import { CODEX_MISSING, codexProviderConfig, findCodex, MODEL_KEY_ENV, toml, type CodexConnection, type CodexLaunch, type CodexProvider } from './codexRunner.ts'
import type { AgentAccount } from '../../shared/orchestration.ts'
import type { AgentResult, AgentRunner, AgentTurn } from './runner.ts'

const PASTE_START = '\x1b[200~', PASTE_END = '\x1b[201~'
/** Longer task texts go to a file: a command line has a length limit, and pasting a long text is slow to show. */
const LONG_PROMPT = 6000
/** The user usually types a correction within this time after interrupting an agent (Esc). */
const INTERRUPT_GRACE = 30_000
export const TURN_INTERRUPTED = '它的这一轮在终端里被中断了（Esc 或 Ctrl+C），没有完成。终端仍开着：用 message_agent 让它继续，或请用户在终端里继续。 / Its turn was interrupted in its terminal (Esc or Ctrl+C) before it finished. The terminal is still open: continue it with message_agent, or ask the user to go on there.'
/**
 * A menu on the screen (a model announcement or a trust question before the conversation starts): what it asks, or ''.
 * Its selected option is marked like the input line (`›` in Codex, `❯` in Claude Code).
 */
export function screenMenu(screen: string): string {
  const lines = screen.split('\n').map(line => line.replace(/[│|]/g, ' ').trim()).filter(Boolean).slice(-16)
  const option = lines.findIndex(line => /^[›❯>]\s*\d+[.)]\s/.test(line))
  if (option < 0) return ''
  const heading = lines.slice(0, option).filter(line => !/^(?:[›❯>]\s*)?\d+[.)]\s/.test(line) && !/^[─━-]{3,}$/.test(line)).slice(-2)
  return (heading.join(' — ') || 'a choice').slice(0, 300)
}
/** The flags of a headless Claude Code run that an interactive one must not get. */
const PRINT_FLAGS = new Set(['-p', '--verbose', '--include-partial-messages'])

export interface TerminalRunnerOptions {
  home: string
  terminals: AgentTerminals
  /** The connection of an agent on the app's models or the global routing (no model there: Claude Code's default). */
  connectClaude: (model: string, account: AgentAccount) => Promise<ModelConnection>
  connectCodex: (account: AgentAccount) => Promise<CodexConnection>
  locateClaude?: () => ClaudeCodeLaunch | null
  locateCodex?: () => CodexLaunch | null
  /** How often the conversation log is read while a turn runs (ms). */
  pollInterval?: number
  /** Pause between a pasted follow-up and the Enter that sends it (ms). */
  pasteDelay?: number
  /** How long an interrupted turn waits for the user to go on in the terminal before it counts as ended (ms). */
  interruptGrace?: number
  /** The headless runner, for a program that cannot be shown in a terminal here. */
  fallback?: AgentRunner
  /** The user's launch environments, for an agent on its own sign-in. */
  environment?: CliEnvironmentApply
}
interface OpenTask { terminal: string; directory: string; conversation?: ConversationRef; codexRoot?: string }
/** The conversation's log as it was before the request was sent: only a later turn answers the request. */
interface Baseline { follower?: TranscriptFollower; turnKey: string }

/** Interactive Claude Code arguments: those of a headless run without its print and stream flags, then the prompt. */
export function claudeTerminalArgs(turn: Pick<AgentTurn, 'folders' | 'native' | 'instructions' | 'model' | 'tools'>, session: { id: string; resume: boolean }, prompt: string): string[] {
  const args = claudeRunArgs(turn, session, '')
  const kept: string[] = []
  for (let index = 0; index < args.length; index++) {
    if (PRINT_FLAGS.has(args[index])) continue
    if (args[index] === '--output-format') { index++; continue }
    kept.push(args[index])
  }
  return [...kept, '--', prompt]
}

/** Interactive Codex: it may ask the user (who sees the terminal) before leaving the sandbox. */
export function codexTerminalArgs(turn: Pick<AgentTurn, 'directory' | 'folders' | 'native' | 'sessionId'>, options: { model: string; provider?: CodexProvider; prompt: string }): string[] {
  const config = options.provider ? codexProviderConfig(options.provider) : []
  return [...(turn.sessionId ? ['resume'] : []),
    '--cd', turn.directory, '--sandbox', turn.native === 'write' ? 'workspace-write' : 'read-only', '--ask-for-approval', 'on-request',
    ...(turn.native === 'write' ? turn.folders.flatMap(folder => ['--add-dir', folder]) : []),
    ...(options.model ? ['--model', options.model] : []),
    ...config.flatMap(([key, value]) => ['-c', key + '=' + toml(value)]),
    '--', ...(turn.sessionId ? [turn.sessionId] : []), options.prompt]
}

/** A long log is read in steps; read it to its end before judging. */
async function settle(follower: TranscriptFollower, signal: AbortSignal) {
  do await follower.poll(); while (!follower.settled && !signal.aborted)
}
const WINDOWS_TARGETS: Record<string, [string, string]> = { x64: ['win32-x64', 'x86_64-pc-windows-msvc'], arm64: ['win32-arm64', 'aarch64-pc-windows-msvc'] }
/**
 * What to start in a terminal. On Windows the application's Electron, run as Node, is a GUI program: it gets no console
 * in a pseudo terminal, so nothing it (or a program it starts) writes would show. npm's Codex is started as its native
 * binary, as its own wrapper does; another script runs with a console Node from PATH. null: no way to show it.
 */
export function terminalLaunch<T extends { file: string; prefix: string[]; display: string; env?: Record<string, string> }>(launch: T, env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform, arch: string = process.arch, exists: (file: string) => boolean = existsSync): T | null {
  if (platform !== 'win32' || !launch.env?.ELECTRON_RUN_AS_NODE) return launch
  const { join, dirname, basename } = path.win32
  const { ELECTRON_RUN_AS_NODE: _electron, ...rest } = launch.env
  const script = launch.prefix[0] || '', target = WINDOWS_TARGETS[arch]
  if (target && basename(script).toLowerCase() === 'codex.js' && basename(dirname(script)).toLowerCase() === 'bin') {
    const pkg = dirname(dirname(script)), [platformPackage, triple] = target
    const binary = [join(pkg, 'node_modules', '@openai', 'codex-' + platformPackage), join(dirname(pkg), 'codex-' + platformPackage), pkg]
      .map(root => join(root, 'vendor', triple, 'bin', 'codex.exe')).find(exists)
    // The wrapper tells Codex how it was installed (for its update hints).
    if (binary) return { ...launch, file: binary, prefix: launch.prefix.slice(1), env: { ...rest, CODEX_MANAGED_PACKAGE_ROOT: pkg, CODEX_MANAGED_BY_NPM: '1' } }
  }
  const dirs = (Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] || '').split(';').filter(Boolean)
  const node = dirs.map(dir => join(dir, 'node.exe')).find(exists)
  return node ? { ...launch, file: node, env: rest } : null
}

/** Codex as a terminal can show it; undefined when it is not installed, null when it cannot be shown here. */
export function codexTerminalProgram(locate: () => CodexLaunch | null = () => findCodex()): CodexLaunch | null | undefined {
  const launch = locate()
  return launch ? terminalLaunch(launch, withLoginPath(process.env, [path.dirname(launch.file)])) : undefined
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(done, ms)
  function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
  signal.addEventListener('abort', done, { once: true })
})

/**
 * Runs a task of a command run in a visible, interactive Claude Code or Codex terminal instead of a headless process.
 * The user can watch, answer its questions and step in; when the turn ends, its last reply goes back to the commander,
 * like Fibo's `fibo run`. A later message for the same task is typed into the same terminal while it runs.
 *
 * Adapted from majiayu000/fibo (MIT): crates/fibo-host/src/control/run_agent.rs (`fibo run`: start an agent in its own
 * terminal and hand it the task), crates/fibo-host/src/host/report_back.rs (report each turn it ends to the starter) and
 * crates/fibo-host/src/agents (the turn read from the agent's own conversation log). Re-implemented; see ref/README.md.
 */
export class TerminalRunner implements AgentRunner {
  readonly kind: 'claude' | 'codex'
  private readonly options: TerminalRunnerOptions
  /** `run/task` → its terminal. */
  private readonly tasks = new Map<string, OpenTask>()
  constructor(kind: 'claude' | 'codex', options: TerminalRunnerOptions) { this.kind = kind; this.options = options }

  private locate(): ClaudeCodeLaunch | CodexLaunch | null {
    return this.kind === 'claude' ? (this.options.locateClaude ?? (() => findClaudeCode()))() : (this.options.locateCodex ?? (() => findCodex()))()
  }
  /** The program as a terminal can show it; undefined when it is not installed, null when it cannot be shown. */
  private terminalProgram(): ClaudeCodeLaunch | CodexLaunch | null | undefined {
    const launch = this.locate()
    return launch ? terminalLaunch(launch, withLoginPath(process.env, [path.dirname(launch.file)])) : undefined
  }
  async program() { await loadLoginPath(); const launch = this.locate(); return { kind: this.kind, available: !!launch, path: launch?.display || '' } }

  /** A task's terminal ends with its working copy. */
  async closeTask(run: string, task: string) {
    const key = run + '/' + task, open = this.tasks.get(key)
    if (!open) return
    this.tasks.delete(key)
    await this.options.terminals.close(open.terminal)
  }
  /** The terminals of a run's tasks end with the run. */
  async closeRun(run: string) {
    for (const [key, task] of [...this.tasks]) if (key.startsWith(run + '/')) { this.tasks.delete(key); await this.options.terminals.close(task.terminal) }
  }

  async run(turn: AgentTurn): Promise<AgentResult> {
    if (turn.native === 'none') throw new Error('A task terminal needs a local folder')
    turn.signal.throwIfAborted()
    const key = turn.task ? turn.task.run + '/' + turn.task.task : randomUUID(), started = Date.now()
    if (!this.tasks.has(key) && this.options.fallback) {
      await loadLoginPath()
      if (this.terminalProgram() === null) {
        console.warn('[Agents] ' + (this.kind === 'claude' ? 'Claude Code' : 'Codex') + ' cannot be shown in a terminal here (no native program and no Node on PATH); the task runs without one.')
        return this.options.fallback.run(turn)
      }
    }
    let task = this.tasks.get(key), baseline: Baseline
    if (task && turn.sessionId && this.options.terminals.running(task.terminal)) {
      baseline = await this.baseline(task.conversation, turn.signal)
      await this.type(task.terminal, await this.promptText(turn, turn.prompt), turn.signal)
    } else {
      if (task) { this.tasks.delete(key); await this.options.terminals.close(task.terminal) }
      const opened = await this.launch(turn)
      task = opened.task; baseline = opened.baseline
      this.tasks.set(key, task)
    }
    turn.onEvent({ type: 'terminal', id: task.terminal })
    if (task.conversation) turn.onEvent({ type: 'session', id: task.conversation.id })
    const current = task
    // Cancelling the task ends its agent.
    const abort = () => { if (this.tasks.get(key) === current) this.tasks.delete(key); void this.options.terminals.close(current.terminal) }
    turn.signal.addEventListener('abort', abort, { once: true })
    try { return await this.follow(turn, current, started, baseline) }
    finally { turn.signal.removeEventListener('abort', abort) }
  }

  private async promptText(turn: AgentTurn, text: string): Promise<string> {
    if (text.length <= LONG_PROMPT) return text
    const folder = this.promptFolder()
    await mkdir(folder, { recursive: true })
    const file = path.join(folder, 'task-' + randomUUID() + '.md')
    await writeFile(file, text)
    return 'Your task is written in this file. Read all of it first, then do it: ' + file
  }
  private promptFolder() { return path.join(this.options.home, 'data', 'orchestration', 'tasks') }
  private async baseline(conversation: ConversationRef | undefined, signal: AbortSignal): Promise<Baseline> {
    if (!conversation) return { turnKey: '' }
    const follower = new TranscriptFollower(conversation)
    await settle(follower, signal)
    return { follower, turnKey: follower.state.turnKey }
  }

  private async launch(turn: AgentTurn): Promise<{ task: OpenTask; baseline: Baseline }> {
    await loadLoginPath()
    const launch = this.terminalProgram()
    if (launch === undefined) throw new Error(this.kind === 'claude' ? CLAUDE_MISSING : CODEX_MISSING)
    if (launch === null) throw new Error('这个程序在这里无法显示在终端中：请安装 Node.js。 / This program cannot be shown in a terminal here: install Node.js.')
    const id = randomUUID(), label = turn.task?.title.replace(/\s+/g, ' ').slice(0, 80) || (this.kind === 'claude' ? 'Claude Code' : 'Codex')
    const link = turn.task ? { run: turn.task.run, task: turn.task.task } : undefined
    const folders = [...turn.folders, this.promptFolder()]
    if (this.kind === 'claude') {
      let env: Record<string, string>, model = turn.model, home: string
      // Its conversation is read from the folder the launch environment chose.
      if (turn.account === 'own') { env = await withCliEnvironment(ownEnvironment(launch), 'claude', turn.environment, this.options.environment); home = env.CLAUDE_CONFIG_DIR || claudeHome() }
      else {
        home = path.join(this.options.home, 'data', 'claude-code', 'config')
        const connection = await this.options.connectClaude(turn.model, turn.account)
        // The app's own Claude Code settings trust these folders, so no trust question stops the task.
        await prepareClaudeConfig(home, [turn.directory, ...folders])
        env = claudeCodeEnvironment(withLoginPath(process.env, [path.dirname(launch.file)]), connection, turn.model, home, launch)
        model = connection.model
      }
      const session = turn.sessionId || randomUUID(), conversation: ConversationRef = { agent: 'claude', id: session, home }
      const args = claudeTerminalArgs({ ...turn, model, folders }, { id: session, resume: !!turn.sessionId }, await this.promptText(turn, turn.prompt))
      const baseline = turn.sessionId ? await this.baseline(conversation, turn.signal) : { turnKey: '' }
      this.options.terminals.open({ id, agent: 'claude', file: launch.file, args: [...launch.prefix, ...args], cwd: turn.directory, env, label, task: link, conversation })
      return { task: { terminal: id, directory: turn.directory, conversation }, baseline }
    }
    const base: Record<string, string | undefined> = { ...withLoginPath(process.env, [path.dirname(launch.file)]), ...launch.env }
    if (!launch.env?.ELECTRON_RUN_AS_NODE) delete base.ELECTRON_RUN_AS_NODE
    // On its own sign-in, the launch environment may choose another CODEX_HOME, where its conversation is then found.
    const env: Record<string, string | undefined> = turn.account === 'own' ? await withCliEnvironment(base, 'codex', turn.environment, this.options.environment) : base
    let provider: { baseURL: string } | undefined, root = env.CODEX_HOME || codexHome(), model = turn.model
    if (turn.account !== 'own') {
      const connection = await this.options.connectCodex(turn.account)
      model = connection.model || model
      root = path.join(this.options.home, 'data', 'orchestration', 'codex')
      await mkdir(root, { recursive: true })
      provider = { baseURL: connection.baseURL }
      Object.assign(env, { CODEX_HOME: root, [MODEL_KEY_ENV]: connection.apiKey })
    }
    // Codex has no separate field for the rules of a session that works in every version; they open its first task.
    const text = turn.sessionId || !turn.instructions ? turn.prompt : turn.instructions + '\n\n---\n\n' + turn.prompt
    const args = codexTerminalArgs(turn, { model, provider, prompt: await this.promptText(turn, text) })
    const conversation: ConversationRef | undefined = turn.sessionId ? { agent: 'codex', id: turn.sessionId, home: root } : undefined
    const baseline = await this.baseline(conversation, turn.signal)
    this.options.terminals.open({ id, agent: 'codex', file: launch.file, args: [...launch.prefix, ...args], cwd: turn.directory,
      env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)), label, task: link, conversation })
    return { task: { terminal: id, directory: turn.directory, conversation, codexRoot: root }, baseline }
  }

  /** A follow-up while the agent runs: pasted as one block, then sent. */
  private async type(terminal: string, text: string, signal: AbortSignal) {
    this.options.terminals.write(terminal, PASTE_START + text.replace(/\x1b\[20[01]~/g, '') + PASTE_END, 'brain')
    await sleep(this.options.pasteDelay ?? 250, signal)
    this.options.terminals.write(terminal, '\r', 'brain')
  }

  /**
   * Waits for the first turn after `baseline` to end (the request, or what the user typed instead), reading the conversation
   * log. A turn that waits for an answer is not an end: the user has the terminal. Nor is an interruption at first: the
   * user may go on with a correction, whose turn is then followed; one that stays interrupted ends the task's turn, so
   * that whoever started it hears of it instead of waiting for ever.
   */
  private async follow(turn: AgentTurn, task: OpenTask, started: number, baseline: Baseline): Promise<AgentResult> {
    const terminals = this.options.terminals, interval = this.options.pollInterval ?? 1000
    let follower = baseline.follower ?? (task.conversation ? new TranscriptFollower(task.conversation) : undefined)
    let ended = false, asked = '', menu = '', interrupted: { key: string; at: number } | undefined
    void terminals.exited(task.terminal).then(() => { ended = true }, () => { ended = true })
    for (;;) {
      if (turn.signal.aborted) throw new Error('Cancelled')
      const last = ended
      if (!follower && task.codexRoot) {
        const taken = new Set([...this.tasks.values()].flatMap(item => item.conversation ? [item.conversation.id] : []))
        const id = await findCodexConversation(task.codexRoot, started, task.directory, taken)
        if (id) {
          task.conversation = { agent: 'codex', id, home: task.codexRoot }
          terminals.conversation(task.terminal, task.conversation)
          turn.onEvent({ type: 'session', id })
          follower = new TranscriptFollower(task.conversation)
        }
      }
      if (follower) {
        await settle(follower, turn.signal)
        const state = follower.state
        if (state.turnKey && state.turnKey !== baseline.turnKey && (state.turn === 'completed' || state.turn === 'error')) {
          if (state.lastReply) turn.onEvent({ type: 'text', text: state.lastReply })
          return { sessionId: task.conversation!.id, text: state.lastReply, error: state.turn === 'error' ? state.error || 'The agent reported an error' : '' }
        }
        if (state.turnKey && state.turnKey !== baseline.turnKey && state.turn === 'interrupted') {
          if (interrupted?.key !== state.turnKey) interrupted = { key: state.turnKey, at: Date.now() }
          else if (Date.now() - interrupted.at >= (this.options.interruptGrace ?? INTERRUPT_GRACE)) {
            // Its last reply may belong to an earlier turn.
            return { sessionId: task.conversation!.id, text: '', error: TURN_INTERRUPTED }
          }
        } else interrupted = undefined
        // Said once per question: whoever started the task may tell the user (Fibo reports `waiting` to the starter).
        const question = state.turnKey !== baseline.turnKey && state.turn === 'waiting' ? state.turnKey + '\n' + state.question : ''
        if (question && question !== asked) { asked = question; turn.onEvent({ type: 'waiting', question: state.question }) }
      }
      // Before its conversation has a turn, nothing but the screen tells that the program waits for a choice (Codex
      // announcing a model, Claude Code asking to trust a folder): whoever started the task hears of it once.
      if (!follower?.state.turnKey) {
        const shown = screenMenu(terminals.mirrors.screen(task.terminal))
        if (shown && shown !== menu) turn.onEvent({ type: 'waiting', question: 'a menu in its terminal: ' + shown })
        // Answered: no longer waiting.
        else if (!shown && menu) turn.onEvent({ type: 'partial', text: '' })
        menu = shown
      }
      if (last) return { sessionId: task.conversation?.id || '', text: '', error: '终端在任务完成前结束了。 / The terminal ended before the task was finished.' }
      await sleep(interval, turn.signal)
    }
  }
}
