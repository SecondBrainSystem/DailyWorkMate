import { createReadStream, existsSync } from 'node:fs'
import { readdir, readFile, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import type { TerminalLiveInfo } from '../../shared/terminalBrain'
import { processAlive } from '../companion/processTree.ts'
import { discoverPsmux } from './psmux.ts'

/**
 * What a terminal is in the middle of, so the next start can reopen it: the conversation of a coding agent, or an
 * attached psmux session. Ordinary commands are never repeated; running them twice can do damage.
 */
export interface TerminalTask {
  program: 'claude' | 'codex' | 'psmux'
  /** Conversation ID, or psmux session name. Unknown: the most recent one in the folder. */
  session?: string
  /** Claude Code's process, whose session file names the current conversation. */
  pid?: number
}
type AgentProgram = Exclude<TerminalTask['program'], 'psmux'>
interface Running extends TerminalTask { since: number }
interface Entry {
  directory: string
  running?: Running
  /** From the previous run of the application. */
  saved?: TerminalTask
  /** `saved` still waits for its shell to start. */
  waiting?: boolean
  /** Typed at the first prompt of a restored shell, or of one opened with an AI account. */
  command?: string
  /** What `command` starts, for a program started with an AI account. */
  starts?: TerminalTask
  ending?: ReturnType<typeof setTimeout>
  looking?: ReturnType<typeof setTimeout>
}

const ID = '[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}'
const CONVERSATION = new RegExp('^' + ID + '$')
const PSMUX_NAME = /^[\w.][\w.-]{0,63}$/
const PROGRAMS: Record<string, TerminalTask['program']> = { claude: 'claude', codex: 'codex', ...(process.platform === 'win32' ? { psmux: 'psmux', pmux: 'psmux', tmux: 'psmux' } as const : {}) }
/**
 * Shutting the computer down ends the agent before this process, which looks like the user leaving it. The task is
 * therefore forgotten only when the shell stays at its prompt for a while.
 */
export const ENDED_AFTER = 10000
const LOOK_AFTER = 2000
/** Claude Code starts at once; a later one in the same folder belongs to another window. */
const STARTED_WITHIN = 60000
/** Lets the shell finish drawing its prompt. */
const TYPE_AFTER = 200
const TYPE_UNMARKED_AFTER = 1000

/** Where the programs keep their conversations: another folder in a terminal with an AI account. */
export interface AgentHomes { claude: string; codex: string }
export const agentHomes = (value: (name: string) => string | undefined = name => process.env[name]): AgentHomes => ({
  claude: value('CLAUDE_CONFIG_DIR') || path.join(os.homedir(), '.claude'), codex: value('CODEX_HOME') || path.join(os.homedir(), '.codex') })
const entries = async (directory: string) => { try { return await readdir(directory) } catch { return [] } }
const real = async (directory: string) => { try { return await realpath(directory) } catch { return path.resolve(directory) } }
const folderKey = (directory: string) => process.platform === 'win32' ? directory.toLowerCase() : directory
async function sameFolder(left: string, right: string) { return folderKey(await real(left)) === folderKey(await real(right)) }

export async function claudeTranscriptExists(configDir: string, id: string): Promise<boolean> {
  return (await entries(path.join(configDir, 'projects'))).some(project => existsSync(path.join(configDir, 'projects', project, id + '.jsonl')))
}

/** A saved task that can be trusted: its session is typed into a shell. */
export function readTask(value: unknown): TerminalTask | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { program, session, pid } = value as Record<string, unknown>
  if (program !== 'claude' && program !== 'codex' && program !== 'psmux') return undefined
  const valid = typeof session === 'string' && (program === 'psmux' ? PSMUX_NAME : CONVERSATION).test(session)
  return { program, ...(valid ? { session: session as string } : {}), ...(Number.isSafeInteger(pid) && Number(pid) > 0 ? { pid: Number(pid) } : {}) }
}

/** The task a command line starts. Aliases and commands behind `cd … &&` are not recognised. */
export function commandTask(text: string): TerminalTask | undefined {
  const [first = '', ...rest] = text.trim().replace(/^&\s*/, '').match(/"[^"]*"|'[^']*'|\S+/g) || []
  const name = first.replace(/^["']|["']$/g, '').split(/[\\/]/).pop()!.replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase()
  const program = Object.hasOwn(PROGRAMS, name) ? PROGRAMS[name] : undefined
  if (!program) return undefined
  if (program !== 'psmux') return readTask({ program, session: text.match(new RegExp('(?:resume|-r)[ =](' + ID + ')\\b'))?.[1] })
  // Another server (-L, -S) is out of reach, and a detached session is not on this screen.
  if (rest.some(word => /^-[LSd]/.test(word))) return undefined
  const index = rest.findIndex(word => word === '-t' || word === '-s')
  return readTask({ program, session: index < 0 ? undefined : rest[index + 1]?.split(':')[0] })
}
function runningTask(info: TerminalLiveInfo): TerminalTask | undefined {
  const task = commandTask(info.lastCommand!.text)
  // `claude update` or `codex exec` holds no conversation: the agent's own screen must have appeared.
  return task && (task.program === 'psmux' || info.program === task.program) ? task : undefined
}

interface ClaudeSession { sessionId: string; cwd: string; startedAt: number; pid: number }
async function claudeSessions(root: string, files?: string[]): Promise<ClaudeSession[]> {
  const home = path.join(root, 'sessions')
  const found = await Promise.all((files || await entries(home)).filter(file => /^\d+\.json$/.test(file)).map(async file => {
    try {
      const value = JSON.parse(await readFile(path.join(home, file), 'utf8')) as ClaudeSession
      return CONVERSATION.test(value.sessionId) && typeof value.cwd === 'string' && Number.isFinite(value.startedAt) ? { ...value, pid: Number(file.slice(0, -5)) } : undefined
    } catch { return undefined }
  }))
  return found.filter(session => session !== undefined)
}
/** Claude Code lists its running processes with their current conversation, which /clear and /resume change. */
async function locateClaude({ since, pid }: Running, directory: string, taken: ReadonlySet<unknown>, { claude: root }: AgentHomes): Promise<Partial<TerminalTask>> {
  const started = (item: ClaudeSession) => item.startedAt >= since - 1000 && item.startedAt <= since + STARTED_WITHIN
  let session: ClaudeSession | undefined
  if (pid) session = (await claudeSessions(root, [pid + '.json'])).find(started)
  else for (const item of (await claudeSessions(root)).filter(started).sort((a, b) => a.startedAt - b.startedAt)) {
    if (!taken.has(item.pid) && await sameFolder(item.cwd, directory)) { session = item; break }
  }
  if (!session) return {}
  // A continued conversation can stay in its old file under another ID, and an empty one has no file yet.
  return { pid: session.pid, ...(await claudeTranscriptExists(root, session.sessionId) ? { session: session.sessionId } : {}) }
}

async function firstLine(file: string): Promise<string> {
  const stream = createReadStream(file, { encoding: 'utf8', end: 1024 * 1024 }), lines = createInterface({ input: stream })
  try { for await (const line of lines) return line } finally { lines.close(); stream.destroy() }
  return ''
}
/** The newest conversation started in this folder since the command, e.g. after /new. */
async function locateCodex({ since }: Running, directory: string, taken: ReadonlySet<unknown>, homes: AgentHomes): Promise<Partial<TerminalTask>> {
  const session = await findCodexConversation(homes.codex, since, directory, taken)
  return session ? { session } : {}
}
/** The newest interactive Codex conversation in `directory` started since `since` (ms), under a Codex home. */
export async function findCodexConversation(codexRoot: string, since: number, directory: string, taken: ReadonlySet<unknown> = new Set()): Promise<string | undefined> {
  const two = (value: number) => String(value).padStart(2, '0')
  const home = path.join(codexRoot, 'sessions')
  const files: Array<{ file: string; id: string; at: number }> = []
  // Conversations are filed under their local start date.
  for (const day = new Date(since), last = Date.now(); ; day.setDate(day.getDate() + 1)) {
    day.setHours(0, 0, 0, 0)
    if (day.getTime() > last) break
    const folder = path.join(home, String(day.getFullYear()), two(day.getMonth() + 1), two(day.getDate()))
    for (const file of await entries(folder)) {
      const match = file.match(new RegExp('^rollout-(\\d{4}-\\d\\d-\\d\\d)T(\\d\\d)-(\\d\\d)-(\\d\\d)-(' + ID + ')\\.jsonl$'))
      const at = match ? new Date(match[1] + 'T' + match.slice(2, 5).join(':')).getTime() : NaN
      if (match && at >= since - 1000 && !taken.has(match[5])) files.push({ file: path.join(folder, file), id: match[5], at })
    }
  }
  for (const { file, id } of files.sort((a, b) => b.at - a.at)) {
    try {
      const { payload } = JSON.parse(await firstLine(file)) as { payload?: { cwd?: unknown; source?: unknown } }
      // Editors and sub-agents write the same kind of file.
      if (payload?.source === 'cli' && typeof payload.cwd === 'string' && await sameFolder(payload.cwd, directory)) return id
    } catch { /* still being written */ }
  }
  return undefined
}

/** `shared`: another restored terminal may hold the most recent conversation of this folder. */
export async function resumeCommand(task: TerminalTask, shared: boolean, homes: AgentHomes = agentHomes()): Promise<string | undefined> {
  if (task.program === 'codex') return task.session ? 'codex resume ' + task.session : shared ? 'codex resume' : 'codex resume --last'
  if (task.program === 'psmux') {
    // Sessions end with the computer; attaching would then only print an error.
    const alive = (await discoverPsmux()).filter(session => !session.name.includes('__'))
    if (task.session) return alive.some(session => session.name === task.session) ? 'psmux attach -t ' + task.session : undefined
    return alive.length && !shared ? 'psmux attach' : undefined
  }
  if (!task.session || !await claudeTranscriptExists(homes.claude, task.session)) return shared ? 'claude --resume' : 'claude --continue'
  // The user already went on with it in another window; two processes would both write to it.
  if ((await claudeSessions(homes.claude)).some(item => item.sessionId === task.session && item.pid !== task.pid && processAlive(item.pid))) return undefined
  return 'claude --resume ' + task.session
}

/** What an AI account changes for the tasks of its terminal. */
export interface TaskAccounts {
  /** Undefined: the terminal uses the programs' usual folders. */
  homes: (id: string) => AgentHomes | undefined
  /** The line that reopens a task, with the account's own commands before it. */
  line: (id: string, command: string) => string
}
/** The tasks of all terminals, followed while they run and reopened after a restart. */
export class TerminalTasks {
  private readonly items = new Map<string, Entry>()
  private disposed = false
  /** The saved state is out of date. */
  private readonly changed: () => void
  /** Enter a command at the terminal's prompt. */
  private readonly type: (id: string, command: string) => void
  private readonly accounts?: TaskAccounts
  constructor(changed: () => void, type: (id: string, command: string) => void, accounts?: TaskAccounts) { this.changed = changed; this.type = type; this.accounts = accounts }
  private homes(id: string) { return this.accounts?.homes(id) ?? agentHomes() }

  /** `line` starts `task`, a program with an AI account: typed at the shell's first prompt, unless it was `typed` already. */
  begin(id: string, directory: string, line: string, task: TerminalTask | undefined, typed = false) {
    this.forget(id)
    this.items.set(id, { directory, command: line, waiting: !typed, ...(task ? { starts: task } : {}) })
  }
  /** A shell that does not mark its prompts: a waiting command is typed once it had time to start. */
  unmarked(id: string) {
    const entry = this.items.get(id)
    if (entry?.waiting && entry.command) this.enter(id, entry, TYPE_UNMARKED_AFTER)
  }
  private enter(id: string, entry: Entry, after: number) {
    setTimeout(() => {
      if (this.disposed || this.items.get(id) !== entry || !entry.waiting) return
      // Until the agent shows its screen, the typed command stands for it.
      entry.waiting = false
      this.type(id, entry.command!)
    }, after)
  }

  load(id: string, directory: string, value: unknown) {
    const saved = readTask(value)
    if (saved) this.items.set(id, { directory, saved, waiting: true })
  }
  /** What to write to disk: a restored terminal that was not opened yet keeps its task. */
  saved(id: string): TerminalTask | undefined {
    const entry = this.items.get(id)
    if (!entry?.running) return entry?.waiting ? entry.saved : undefined
    const { since: _since, ...task } = entry.running
    return task
  }
  waiting(): string[] { return [...this.items].filter(([, entry]) => entry.waiting && entry.saved).map(([id]) => id) }
  /** The agent conversation running in the terminal now, once it was identified. */
  conversation(id: string): { agent: AgentProgram; id: string; home?: string } | undefined {
    const running = this.items.get(id)?.running, homes = this.accounts?.homes(id)
    return running && running.program !== 'psmux' && running.session ? { agent: running.program, id: running.session, ...(homes ? { home: homes[running.program] } : {}) } : undefined
  }
  /** The terminal's shell is about to start: work out how to reopen what ran there. */
  async prepare(id: string, reopen: boolean) {
    const entry = this.items.get(id)
    if (!entry?.waiting || !entry.saved) return
    if (!reopen) { entry.waiting = false; return }
    const ids = [...this.items.keys()], saved = entry.saved, homes = this.homes(id)
    const place = (item: Entry, at: AgentHomes) => folderKey(item.directory) + '\n' + (saved.program === 'psmux' ? '' : folderKey(at[saved.program]))
    const shared = ids.some(other => {
      const item = this.items.get(other)!
      return other !== id && item.saved?.program === saved.program && place(item, this.homes(other)) === place(entry, homes) && (!!item.saved.session || ids.indexOf(other) < ids.indexOf(id))
    })
    try {
      const command = await resumeCommand(saved, shared, homes)
      entry.command = command && (this.accounts?.line(id, command) ?? command)
    }
    catch (error) { console.error('[Terminal host] Could not reopen the last task:', error instanceof Error ? error.message : String(error)) }
    if (!entry.command) entry.waiting = false
  }
  /** The user typed first: nothing may be entered into their command. */
  typed(id: string) {
    const entry = this.items.get(id)
    if (entry?.waiting && entry.command) { entry.waiting = false; entry.command = undefined; this.changed() }
  }
  forget(id: string) {
    const entry = this.items.get(id)
    clearTimeout(entry?.ending); clearTimeout(entry?.looking)
    this.items.delete(id)
  }
  /** The application is closing: what runs now is what the next start reopens. */
  dispose() { this.disposed = true; for (const entry of this.items.values()) { clearTimeout(entry.ending); clearTimeout(entry.looking) } }

  update(id: string, directory: string, info: TerminalLiveInfo) {
    const entry = this.items.get(id) ?? { directory }
    this.items.set(id, entry)
    if (info.atPrompt && entry.waiting && entry.command) {
      this.enter(id, entry, TYPE_AFTER)
      return
    }
    const command = info.lastCommand
    if (!command || command.endedAt || info.atPrompt) {
      if (entry.running && !entry.ending) entry.ending = setTimeout(() => { entry.ending = undefined; entry.running = undefined; this.changed() }, ENDED_AFTER)
      return
    }
    if (entry.running?.since !== command.startedAt) {
      // The mirror keeps the first part of a long line.
      const task = entry.command?.trim().slice(0, 500) !== command.text ? runningTask(info) : entry.saved ?? (entry.starts && (entry.starts.program === 'psmux' || info.program === entry.starts.program) ? entry.starts : undefined)
      clearTimeout(entry.ending); entry.ending = undefined
      if (!entry.running && !task) return
      entry.directory = directory
      // The old process is gone; its successor is looked up like any other.
      entry.running = task && { program: task.program, ...(task.session ? { session: task.session } : {}), since: command.startedAt }
      this.changed()
    }
    if (entry.running && entry.running.program !== 'psmux') this.look(id, entry)
  }
  /** Find the conversation shortly after the agent did something; it can change while the agent runs. */
  private look(id: string, entry: Entry) {
    entry.looking ??= setTimeout(async () => {
      const running = entry.running
      try {
        if (running) {
          const others = [...this.items.values()].filter(item => item !== entry).map(item => item.running)
          const found = await ({ claude: locateClaude, codex: locateCodex })[running.program as AgentProgram](running, entry.directory, new Set(others.flatMap(item => item ? [item.session, item.pid] : [])), this.homes(id))
          if (!this.disposed && entry.running === running && Object.entries(found).some(([key, value]) => running[key as 'session' | 'pid'] !== value)) { entry.running = { ...running, ...found }; this.changed() }
        }
      } catch (error) { console.error('[Terminal host] Could not identify the conversation:', error instanceof Error ? error.message : String(error)) }
      finally { entry.looking = undefined }
    }, LOOK_AFTER)
  }
}
