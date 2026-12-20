import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  blocked, canMarkDone, canStop, decideStatus, normalizeBoardSettings, notificationText, workspaceOf,
  type AgentCard, type AgentKind, type AgentSignal, type AgentStatus, type AgentTurn, type BoardSettings, type BoardSnapshot, type ConversationRef,
} from '../../shared/agentBoard.ts'
import { applyClaudeHook, EMPTY_TRANSCRIPT, type TranscriptState } from '../../shared/agentTranscript.ts'
import type { TerminalInfo } from '../../shared/terminalBrain'
import type { CommandRun, CommandRunSummary } from '../../shared/orchestration'
import { TranscriptFollower } from './transcripts.ts'

/** The part of the terminal registry the board reads. */
export interface BoardRegistry {
  list: () => Promise<TerminalInfo[]>
  onEvent: (listener: (event: { type: string; terminal?: TerminalInfo; terminals?: TerminalInfo[] }) => void) => () => void
}
/** Command runs, for a card of each run's commander. */
export interface BoardRuns {
  list: () => Promise<CommandRunSummary[]>
  get: (id: string) => Promise<CommandRun>
  onChange: (listener: (id: string) => void) => () => void
}
export interface AgentBoardOptions {
  registry: BoardRegistry
  runs?: BoardRuns
  workspaces: () => Promise<Array<{ id: string; path: string; name: string }>>
  /** Where outcomes and settings are kept. */
  file: string
  /** The latest snapshot for the window. */
  emit: (snapshot: BoardSnapshot) => void
  /** Stops what a card's agent does (see AgentBoardAPI.stop). */
  stop?: (card: AgentCard) => Promise<void>
  /** A desktop notification; it is not shown while the window has focus. */
  notify: (card: AgentCard, text: { title: string; body: string }, sound: boolean) => void
  /** A sound alone (sound on, notifications off). */
  beep: () => void
  focused: () => boolean
  chinese: () => boolean
  now?: () => number
  /** How often conversation logs are read again. */
  pollInterval?: number
}

interface Tracked {
  info: TerminalInfo
  /** Once an agent ran in a terminal, its card stays until the terminal closes. */
  agent?: AgentKind
  conversation?: ConversationRef
  follower?: TranscriptFollower
  /** State from hooks for a conversation whose log is not readable yet. */
  hooked?: TranscriptState
  screen: { turn: AgentTurn; key: string; at: number; activity: TerminalInfo['activity'] }
  card?: AgentCard
  /** The last status announced for this terminal. */
  announced?: string
}
interface Outcome { turnKey: string; at: number }
interface Saved { version: 1; settings: BoardSettings; outcomes: Record<string, Outcome> }

/** A run nobody touched for this long leaves the board (an old report is not news). */
const RUN_WINDOW = 3 * 86400000
interface TrackedRun { run: CommandRun; card?: AgentCard; announced?: string }
const hash = (text: string) => { let value = 5381; for (let index = 0; index < text.length; index++) value = (value * 33 + text.charCodeAt(index)) | 0; return (value >>> 0).toString(36) }
/** The first line of a plan or report that says something: a heading like "## Plan" only when nothing else does. */
const firstLine = (text: string) => {
  const lines = text.split('\n').map(line => line.trim()).filter(Boolean)
  const clean = (line: string) => line.replace(/^(?:#+|>|[-*+]|\d+[.)])\s*/, '').replace(/\*\*/g, '').trim()
  return clean(lines.find(line => !line.startsWith('#')) ?? lines[0] ?? '')
}
const OUTCOME_DAYS = 30
const MAX_OUTCOMES = 500
const RESYNC = 4000
const WAITING_TEXT: Record<string, [string, string]> = {
  approval: ['Waiting for your approval', '等你批准'], question: ['Waiting for your answer', '等你回答'],
  password: ['Waiting for a password', '等你输入密码'], trust: ['Asks whether to trust this folder', '问你是否信任这个文件夹'], choice: ['Waiting for your choice', '等你选择'],
}
const sameConversation = (a?: ConversationRef, b?: ConversationRef) => a?.agent === b?.agent && a?.id === b?.id && a?.home === b?.home

/**
 * One status per coding agent across Terminal and Work tabs. It combines what the headless mirrors see on screen with
 * the agent's conversation log and (for Claude Code in Work tabs) its hooks, keeps the user's "done" decision per turn,
 * and announces questions, failures and finished turns when the user asked for that.
 *
 * Adapted from majiayu000/fibo (MIT): crates/fibo-core/src/status.rs (`live`), crates/fibo-host/src/store/outcome_turns.rs
 * (a new turn reopens an accepted one), crates/fibo-app/src/desktop.rs and workbench/notifications.rs (what is announced and
 * when). Re-implemented in TypeScript; see ref/README.md.
 */
export class AgentBoard {
  private readonly tracked = new Map<string, Tracked>()
  private readonly runs = new Map<string, TrackedRun>()
  private readonly runTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private stopRuns: (() => void) | undefined
  private settings: BoardSettings = normalizeBoardSettings(undefined)
  private outcomes: Record<string, Outcome> = {}
  private workspaces: Array<{ id: string; path: string; name: string }> = []
  private readonly now: () => number
  private stopEvents: (() => void) | undefined
  private pollTimer: ReturnType<typeof setInterval> | undefined
  private resyncTimer: ReturnType<typeof setInterval> | undefined
  private recomputeTimer: ReturnType<typeof setTimeout> | undefined
  private saveTimer: ReturnType<typeof setTimeout> | undefined
  private saving: Promise<void> = Promise.resolve()
  private lastSent = ''
  /** The first picture after start-up is never news. */
  private ready = false
  private disposed = false
  private readonly options: AgentBoardOptions
  constructor(options: AgentBoardOptions) { this.options = options; this.now = options.now || Date.now }

  async start() {
    await this.load()
    this.stopEvents = this.options.registry.onEvent(event => {
      if (event.type === 'terminals' && event.terminals) this.accept(event.terminals, true)
      else if (event.type === 'activity' && event.terminal) this.accept([event.terminal], false)
    })
    await this.resync()
    await this.loadRuns()
    this.stopRuns = this.options.runs?.onChange(id => {
      // A streaming commander changes its run many times a second.
      if (this.runTimers.has(id)) return
      this.runTimers.set(id, setTimeout(() => { this.runTimers.delete(id); void this.refreshRun(id) }, 300))
    })
    this.ready = true
    this.pollTimer = setInterval(() => void this.poll(), this.options.pollInterval ?? 1500)
    this.resyncTimer = setInterval(() => void this.resync(), RESYNC)
    this.pollTimer.unref?.(); this.resyncTimer.unref?.()
  }
  dispose() {
    this.disposed = true
    this.stopEvents?.(); this.stopRuns?.()
    for (const timer of this.runTimers.values()) clearTimeout(timer)
    clearInterval(this.pollTimer); clearInterval(this.resyncTimer); clearTimeout(this.recomputeTimer)
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = undefined; void this.save() }
  }

  snapshot(): BoardSnapshot {
    const cards = [...this.tracked.values(), ...this.runs.values()].flatMap(item => item.card ? [{ ...item.card }] : [])
    return { cards, settings: { ...this.settings, quiet: [...this.settings.quiet] } }
  }
  async markDone(id: string): Promise<BoardSnapshot> {
    const card = this.card(id)
    if (!canMarkDone(card)) throw new Error(card.status === 'running' ? '它还在工作，等这一轮结束再标记完成。 / It is still working; mark it done when the turn ends.' : '它在等你回答，先在终端里回答。 / It is waiting for your answer; answer it in the terminal first.')
    this.outcomes = { ...this.outcomes, [this.outcomeKeyOf(id)]: { turnKey: card.turnKey, at: this.now() } }
    this.scheduleSave(); this.recompute(); return this.snapshot()
  }
  async stop(id: string): Promise<BoardSnapshot> {
    const card = this.card(id)
    if (!canStop(card)) throw new Error('它已经不在工作了。 / It is no longer working.')
    if (!this.options.stop) throw new Error('Stopping is not available here')
    await this.options.stop(card)
    return this.snapshot()
  }
  async reopen(id: string): Promise<BoardSnapshot> {
    this.card(id)
    const { [this.outcomeKeyOf(id)]: _removed, ...rest } = this.outcomes
    this.outcomes = rest
    this.scheduleSave(); this.recompute(); return this.snapshot()
  }
  async setSettings(value: unknown): Promise<BoardSnapshot> {
    this.settings = normalizeBoardSettings(value)
    // Attending to a workspace again announces only what happens from now on.
    for (const item of [...this.tracked.values(), ...this.runs.values()]) if (item.card) item.announced = this.announceKey(item.card)
    this.scheduleSave(); this.recompute(); return this.snapshot()
  }

  /** A Claude Code hook from a Work tab. */
  hook(terminal: string | undefined, payload: Record<string, unknown>) {
    const session = typeof payload.session_id === 'string' ? payload.session_id : ''
    const item = (terminal && this.tracked.get(terminal)) || [...this.tracked.values()].find(entry => entry.conversation?.agent === 'claude' && entry.conversation.id === session)
    if (!item) return
    // /clear and /resume start another conversation in the same terminal.
    if (session && item.conversation?.agent === 'claude' && item.conversation.id !== session && /^[0-9a-f-]{36}$/i.test(session)) this.follow(item, { ...item.conversation, id: session })
    const now = this.now()
    if (item.follower) item.follower.set(applyClaudeHook(item.follower.state, payload, now))
    else item.hooked = applyClaudeHook(item.hooked ?? EMPTY_TRANSCRIPT, payload, now)
    this.scheduleRecompute(0)
  }

  private card(id: string): AgentCard {
    const card = this.tracked.get(id)?.card ?? this.runs.get(id)?.card
    if (!card) throw new Error('This agent is no longer on the board')
    return card
  }
  private async resync() {
    if (this.disposed) return
    try {
      this.workspaces = (await this.options.workspaces()).map(({ id, path, name }) => ({ id, path, name }))
      this.accept(await this.options.registry.list(), true)
      if (this.options.runs && this.runs.size) {
        // Clearing the assistant's data removes runs without a change call.
        const live = new Set((await this.options.runs.list()).map(run => 'run:' + run.id))
        let dropped = false
        for (const id of [...this.runs.keys()]) if (!live.has(id)) { this.runs.delete(id); dropped = true }
        if (dropped) this.scheduleRecompute(0)
      }
    } catch (error) { console.error('[Agent board] Refresh:', error instanceof Error ? error.message : String(error)) }
  }
  private async loadRuns() {
    const source = this.options.runs
    if (!source) return
    try {
      const oldest = this.now() - RUN_WINDOW
      for (const summary of await source.list()) {
        if (summary.updatedAt < oldest && summary.status !== 'approval' && summary.status !== 'working' && summary.status !== 'planning') continue
        try { this.runs.set('run:' + summary.id, { run: await source.get(summary.id) }) } catch { /* removed meanwhile */ }
      }
    } catch (error) { console.error('[Agent board] Read command runs:', error instanceof Error ? error.message : String(error)) }
    this.scheduleRecompute(0)
  }
  private async refreshRun(id: string) {
    if (this.disposed || !this.options.runs) return
    const key = 'run:' + id
    try {
      const run = await this.options.runs.get(id)
      const item = this.runs.get(key)
      if (item) item.run = run; else this.runs.set(key, { run })
    } catch { this.runs.delete(key) }
    this.scheduleRecompute(0)
  }
  private async poll() {
    if (this.disposed) return
    let changed = false
    for (const item of this.tracked.values()) {
      if (!item.follower) continue
      try { if (await item.follower.poll()) changed = true }
      catch (error) { console.error('[Agent board] Read conversation log:', error instanceof Error ? error.message : String(error)) }
    }
    if (changed) this.recompute()
  }
  /** `complete`: the list holds every terminal, so missing ones were closed. */
  private accept(terminals: TerminalInfo[], complete: boolean) {
    if (this.disposed) return
    const now = this.now()
    if (complete) {
      const live = new Set(terminals.map(terminal => terminal.id))
      for (const id of [...this.tracked.keys()]) if (!live.has(id)) this.tracked.delete(id)
    }
    for (const info of terminals) {
      const item = this.tracked.get(info.id) ?? { info, screen: { turn: 'unknown' as AgentTurn, key: '', at: 0, activity: 'idle' as const } }
      item.info = info
      this.tracked.set(info.id, item)
      const agent = info.source === 'claude' ? 'claude' : info.source === 'codex' ? 'codex' : info.source === 'opencode' ? 'opencode' : info.program === 'claude' || info.program === 'codex' || info.program === 'opencode' ? info.program : info.conversation?.agent
      if (agent) item.agent = agent
      if (info.conversation && !sameConversation(info.conversation, item.conversation)) this.follow(item, info.conversation)
      this.screen(item, info, now)
    }
    this.scheduleRecompute(60)
  }
  private follow(item: Tracked, conversation: ConversationRef) {
    const follower = new TranscriptFollower(conversation, this.now)
    // Hooks that arrived before the log could be read carry over.
    if (item.hooked) { follower.set(item.hooked); item.hooked = undefined }
    item.conversation = conversation; item.follower = follower
    // Recompute even when nothing was found: the card's first state is settled now.
    void follower.poll().then(() => this.scheduleRecompute(0), error => console.error('[Agent board] Read conversation log:', error instanceof Error ? error.message : String(error)))
  }
  /** The turn as the screen shows it; a finished turn stays finished after the user types, until the next one starts. */
  private screen(item: Tracked, info: TerminalInfo, now: number) {
    const screen = item.screen
    if (info.activity === screen.activity && info.status !== 'exited' && info.status !== 'error') return
    const turn: AgentTurn = info.activity === 'working' ? 'running' : info.activity === 'waiting' ? 'waiting' : info.activity === 'done' ? 'completed' : info.activity === 'error' ? 'error'
      : screen.turn === 'waiting' ? 'completed' : screen.turn === 'running' ? 'unknown' : screen.turn
    const ended = info.status === 'exited' || info.status === 'error'
    const next: AgentTurn = ended && (turn === 'running' || turn === 'waiting') ? 'interrupted' : turn
    item.screen = { turn: next, key: next === 'running' && screen.turn !== 'running' ? 'screen:' + (info.activityAt || now) : screen.key, at: info.activityAt || now, activity: info.activity }
  }

  private scheduleRecompute(delay: number) {
    if (this.recomputeTimer) return
    this.recomputeTimer = setTimeout(() => { this.recomputeTimer = undefined; this.recompute() }, delay)
  }
  private recompute() {
    if (this.disposed) return
    const now = this.now()
    for (const item of this.tracked.values()) {
      const previous = item.card
      item.card = item.agent ? this.build(item, now) : undefined
      if (item.card && previous?.status === item.card.status && previous.turnKey === item.card.turnKey) item.card.since = previous.since
      if (item.card) this.announce(item, item.card)
    }
    for (const item of this.runs.values()) {
      const previous = item.card
      item.card = item.run.updatedAt >= now - RUN_WINDOW || ['approval', 'planning', 'working'].includes(item.run.status) ? this.buildRun(item.run, now) : undefined
      if (item.card && previous?.status === item.card.status && previous.turnKey === item.card.turnKey) item.card.since = previous.since
      if (item.card) this.announce(item, item.card)
    }
    const snapshot = this.snapshot()
    const text = JSON.stringify(snapshot)
    if (text === this.lastSent) return
    this.lastSent = text
    this.options.emit(snapshot)
  }
  private outcomeKeyOf(id: string) { return this.runs.has(id) ? id : this.outcomeKey(this.tracked.get(id)!) }
  /** A command run as its commander's card: a plan to approve or a question asks for the user, a report for review. */
  private buildRun(run: CommandRun, now: number): AgentCard {
    const chinese = this.options.chinese(), id = 'run:' + run.id
    const lastEntry = run.entries[run.entries.length - 1]
    const [turn, turnKey, headline]: [AgentTurn, string, string] =
      run.status === 'approval' ? ['waiting', 'plan:' + hash(run.plan + run.tasks.map(task => task.id + task.status).join()), firstLine(run.plan) || (chinese ? '计划等你批准' : 'The plan waits for your approval')]
        : run.status === 'waiting' ? ['waiting', 'wait:' + (lastEntry?.id || run.updatedAt), run.error || (lastEntry?.kind === 'text' ? lastEntry.text : '') || (chinese ? '总指挥在等你' : 'The commander waits for you')]
          : run.status === 'done' ? ['completed', 'report:' + hash(run.report), firstLine(run.report)]
            : run.status === 'stopped' ? ['interrupted', 'stopped:' + run.updatedAt, run.error || (chinese ? '已停止' : 'Stopped')]
              : ['running', 'work:' + run.id, run.title]
    const outcome = this.outcomes[id]
    const accepted = outcome?.turnKey === turnKey
    const status = decideStatus(turn, accepted)
    const project = run.projects.find(item => item.workspaceId) ?? run.projects[0]
    const workspace = project && this.workspaces.find(item => item.id === project.workspaceId)
    const done = run.tasks.filter(task => task.status === 'done').length, total = run.tasks.filter(task => task.status !== 'cancelled').length
    return {
      id, ref: total ? done + '/' + total : '', name: run.title, source: 'command', agent: 'commander', directory: project?.path || '', run: run.id,
      ...(workspace ? { workspaceId: workspace.id, workspaceName: workspace.name } : project ? { workspaceName: project.name } : {}),
      quiet: !!workspace && this.settings.quiet.includes(workspace.id), running: run.status !== 'stopped',
      status, turnKey, headline: headline.slice(0, 1400), signal: 'run',
      since: status === 'done' && outcome ? outcome.at : run.updatedAt || now, updatedAt: run.updatedAt,
    }
  }
  private outcomeKey(item: Tracked) {
    return item.conversation ? item.conversation.agent + ':' + item.conversation.id : item.info.workSession ? 'work:' + item.info.workSession : 'terminal:' + item.info.id
  }
  private build(item: Tracked, now: number): AgentCard {
    const { info } = item
    const log = item.follower?.state ?? item.hooked
    const ended = info.status === 'exited' || info.status === 'error'
    const chinese = this.options.chinese()
    let turn: AgentTurn, turnKey: string, signal: AgentSignal, at: number
    const onScreen = info.activity === 'waiting' || !!info.waitingFor
    if (log && !log.hidden && log.turn !== 'unknown') {
      // A turn that began before the part of the log we read still needs a key, or "done" could not be kept.
      turn = log.turn; turnKey = log.turnKey || 'start'; signal = log.signal; at = log.at
      // The screen is live; the log may lag behind at the start of a turn.
      if (info.activity === 'working' && turn !== 'running' && turn !== 'waiting' && info.activityAt > log.at) { turn = 'running'; signal = 'screen'; at = info.activityAt }
      if (onScreen && turn !== 'waiting') { turn = 'waiting'; signal = 'screen'; at = info.activityAt }
    } else {
      turn = onScreen ? 'waiting' : item.screen.turn; turnKey = item.screen.key || 'start'; signal = 'screen'; at = item.screen.at
    }
    if (ended && (turn === 'running' || turn === 'waiting')) turn = 'interrupted'
    const outcome = this.outcomes[this.outcomeKey(item)]
    const accepted = !!turnKey && outcome?.turnKey === turnKey
    const status: AgentStatus = decideStatus(turn, accepted)
    const waitingText = info.waitingFor ? WAITING_TEXT[info.waitingFor]?.[chinese ? 1 : 0] : undefined
    const tail = info.tail[info.tail.length - 1] || ''
    const headline = status === 'waiting' ? (log?.question || waitingText || (chinese ? '等你处理' : 'Needs you'))
      : status === 'error' ? (log?.error || tail)
        : status === 'running' ? (log?.lastAsk || tail)
          : (log?.lastReply || tail)
    const workspace = workspaceOf(info.directory, this.workspaces)
    return {
      id: info.id, ref: info.ref, name: info.name, source: info.source, agent: item.agent!, directory: info.directory,
      ...(info.workSession ? { workSession: info.workSession } : {}),
      ...(workspace ? { workspaceId: workspace.id, workspaceName: workspace.name } : {}),
      quiet: !!workspace && this.settings.quiet.includes(workspace.id), running: !ended,
      status, turnKey, headline: headline.slice(0, 1400), signal,
      since: status === 'done' && outcome ? outcome.at : (at || now), updatedAt: Math.max(at || 0, info.activityAt || 0),
      ...(item.conversation ? { conversation: { ...item.conversation } } : {}),
      ...(info.task ? { task: { run: info.task.run, task: info.task.task } } : {}),
    }
  }
  private announceKey(card: AgentCard) { return card.status + ':' + card.turnKey + ':' + (card.status === 'waiting' ? card.headline : '') }
  private announce(item: { announced?: string; follower?: TranscriptFollower }, card: AgentCard) {
    // A card's first state is never news: a terminal that resumes a finished conversation is not a finished turn.
    // With a conversation log, the first state is the one after the log was read.
    if (item.follower && !item.follower.settled) { item.announced = undefined; return }
    const key = this.announceKey(card)
    if (item.announced === key) return
    const first = item.announced === undefined
    item.announced = key
    if (first || card.quiet || !this.ready) return
    const text = notificationText(card, this.options.chinese())
    if (!text) return
    const { notifications, sound } = this.settings
    if (this.options.focused()) return
    if (notifications) this.options.notify(card, text, sound && blocked(card.status))
    else if (sound && blocked(card.status)) this.options.beep()
  }

  private async load() {
    try {
      const saved = JSON.parse(await readFile(this.options.file, 'utf8')) as Partial<Saved>
      this.settings = normalizeBoardSettings(saved.settings)
      const outcomes = saved.outcomes && typeof saved.outcomes === 'object' ? saved.outcomes : {}
      const oldest = this.now() - OUTCOME_DAYS * 86400000
      this.outcomes = Object.fromEntries(Object.entries(outcomes).filter(([key, value]) => key.length <= 200 && value && typeof value.turnKey === 'string' && value.turnKey.length <= 200 && Number.isFinite(value.at) && value.at > oldest))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[Agent board] Saved board unreadable; starting empty:', error instanceof Error ? error.message : String(error))
    }
  }
  private scheduleSave() {
    clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => { this.saveTimer = undefined; void this.save() }, 500)
  }
  private save(): Promise<void> {
    const entries = Object.entries(this.outcomes).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_OUTCOMES)
    const saved: Saved = { version: 1, settings: this.settings, outcomes: Object.fromEntries(entries) }
    const file = this.options.file
    this.saving = this.saving.then(async () => {
      await mkdir(path.dirname(file), { recursive: true })
      const temp = file + '.' + process.pid + '.' + randomUUID() + '.tmp'
      await writeFile(temp, JSON.stringify(saved, null, 2))
      await rename(temp, file)
    }).catch(error => console.error('[Agent board] Save:', error instanceof Error ? error.message : String(error)))
    return this.saving
  }
}
