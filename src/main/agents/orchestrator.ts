import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { boundedText } from '../../shared/companion.ts'
import { MAX_RUN_TASKS, summarizeRun, taskSettled, uniqueKey, validateRunInput, type AgentEntry, type AgentKind, type AgentProgram, type AgentUsage, type CommandRun, type CommandRunInput, type CommandRunSummary, type CommandTask, type RunProject, type TaskEdit } from '../../shared/orchestration.ts'
import { isWithin } from '../companion/workspaces.ts'
import { commanderInstructions, commanderTools, taskPrompt, taskReport, workerInstructions, type PlannedTask } from './commander.ts'
import { Repository } from './repository.ts'
import type { AgentEvent, AgentRunner, AgentTurn } from './runner.ts'
import { workspaceTools, type SshRun, type ToolProject } from './workspaceTools.ts'

/** A workspace as it is authorized right now. */
export interface ResolvedWorkspace { id: string; name: string; path: string; writable: boolean; remote?: { hostId: string; hostName: string } }
export interface OrchestratorOptions {
  home: string
  runners: Record<AgentKind, AgentRunner>
  /** Runners for tasks on a local folder, when they differ from the commander's (visible terminals, see TerminalRunner). */
  workers?: Partial<Record<AgentKind, AgentRunner>>
  /** A run was removed: what belongs to it outside the orchestrator (its task terminals) ends. */
  onRemove?: (id: string) => Promise<void> | void
  /** A task's working copy is about to go: its terminal must end first (a program working in a folder keeps it on Windows). */
  onTaskClosed?: (run: string, task: string) => Promise<void> | void
  /** Throws when the workspace is no longer authorized or its folder is gone. */
  workspace: (id: string) => Promise<ResolvedWorkspace>
  ssh?: SshRun
  onChange: (id: string) => void
}

const MAX_ENTRIES = 600
const MAX_RUNS = 200
/** An entry on screen; the agent itself keeps the whole text. */
const ENTRY_LIMIT = 20000
/** What one finished task adds to the commander's next message. */
const RESULT_LIMIT = 6000
const INTERRUPTED = '应用退出时任务被中断。 / The application closed while this was running.'

/** Kept on disk but never sent to the page. */
interface RunState {
  run: CommandRun
  /** Session of each agent: `commander`, or a task's ID. */
  sessions: Record<string, string>
  /** Ended tasks the commander has not heard about. */
  unreported: string[]
  patches: Record<string, { before: string; after: string }>
  /** A task's folder in its own copy of the repository. */
  folders: Record<string, string>
  /** The next message of a task that runs again. */
  followUps?: Record<string, string>
  /** What a turn of the commander failed to deliver, for its next one: messages, and the tasks it was to hear about. */
  unsent?: { texts: string[]; tasks: string[] }
}
/** The agent no longer has this session: its own records were cleaned up, or moved with the project. */
const sessionLost = (error: unknown) => /no conversation found|no rollout found|(?:session|thread|conversation)\b.{0,80}\bnot found/i.test(message(error))
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const add = (a: AgentUsage | undefined, b: AgentUsage | undefined): AgentUsage | undefined => !b ? a : { input: (a?.input || 0) + b.input, output: (a?.output || 0) + b.output, cached: (a?.cached || 0) + b.cached }
const shorten = (value: string, limit: number) => value.length <= limit ? value : value.slice(0, limit - 1) + '…'

/**
 * Runs of one commander with several workers. The commander plans through tools, its tasks are given to the
 * workers as their dependencies, folders and the parallel limit allow, and their reports start its next turn.
 */
export class Orchestrator {
  private readonly options: OrchestratorOptions
  private readonly runs = new Map<string, RunState>()
  private loading: Promise<void> | undefined
  /** Stops a running agent: the run's ID for its commander, `run/task` for a worker. */
  private readonly active = new Map<string, AbortController>()
  private readonly finished = new Set<Promise<void>>()
  private readonly dirty = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly writing = new Map<string, Promise<void>>()
  private closed = false
  constructor(options: OrchestratorOptions) { this.options = options }

  private get folder() { return path.join(this.options.home, 'data', 'orchestration') }
  private get worktrees() { return path.join(this.folder, 'worktrees') }
  private file(id: string) { return path.join(this.folder, 'runs', id + '.json') }

  // Storage

  private load(): Promise<void> {
    return this.loading ||= (async () => {
      const folder = path.join(this.folder, 'runs')
      for (const name of await readdir(folder).catch(() => [])) {
        if (!/^[0-9a-f-]{36}\.json$/.test(name)) continue
        try {
          const state = JSON.parse(await readFile(path.join(folder, name), 'utf8')) as RunState
          if (!state?.run?.id || !Array.isArray(state.run.tasks)) throw new Error('Unreadable run')
          this.runs.set(state.run.id, this.recover(state))
        } catch (error) { console.error('[Agents] Cannot read ' + name + ':', message(error)) }
      }
    })()
  }
  /** Nothing runs after a start. Work that was going on is reported to the commander with the next message. */
  private recover(state: RunState): RunState {
    const { run } = state
    if (run.commanderBusy) run.entries.push(this.entry('error', INTERRUPTED))
    run.commanderBusy = false
    for (const task of run.tasks) {
      task.entries = task.entries.map(entry => entry.status === 'running' ? { ...entry, status: 'error' } : entry)
      if (task.status === 'running') { Object.assign(task, { status: 'failed', error: INTERRUPTED, finishedAt: Date.now() }); state.unreported.push(task.id) }
      else if (task.status === 'queued') Object.assign(task, { status: 'planned' })
    }
    run.entries = run.entries.map(entry => entry.status === 'running' ? { ...entry, status: 'error' } : entry)
    if (run.status === 'planning' || run.status === 'working') run.status = run.tasks.some(task => task.status === 'planned') ? 'approval' : 'waiting'
    return state
  }
  private save(id: string): Promise<void> {
    const previous = this.writing.get(id) || Promise.resolve()
    const next = previous.then(async () => {
      const state = this.runs.get(id)
      if (!state) return
      const file = this.file(id), temporary = file + '.' + randomUUID() + '.tmp'
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(temporary, JSON.stringify(state), { mode: 0o600 })
      await rename(temporary, file)
    }).catch(error => console.error('[Agents] Cannot save a run:', message(error)))
    this.writing.set(id, next)
    return next
  }
  /** Tells the page and saves soon; a streaming agent changes its run many times a second. */
  private changed(state: RunState, live = false) {
    state.run.updatedAt = Date.now()
    this.options.onChange(state.run.id)
    if (live && this.dirty.has(state.run.id)) return
    clearTimeout(this.dirty.get(state.run.id))
    this.dirty.set(state.run.id, setTimeout(() => { this.dirty.delete(state.run.id); void this.save(state.run.id) }, live ? 3000 : 100))
  }
  private async state(id: unknown): Promise<RunState> {
    await this.load()
    const state = this.runs.get(boundedText(id, 'run ID', 80, true))
    if (!state) throw new Error('这次指挥记录已不存在。 / This run no longer exists.')
    return state
  }
  private task(state: RunState, id: unknown): CommandTask {
    const task = state.run.tasks.find(item => item.id === id)
    if (!task) throw new Error('Unknown task. Existing tasks: ' + (state.run.tasks.map(item => item.id).join(', ') || 'none'))
    return task
  }

  // For the page

  async programs(): Promise<AgentProgram[]> { return Promise.all(Object.values(this.options.runners).map(runner => runner.program())) }
  async list(): Promise<CommandRunSummary[]> { await this.load(); return [...this.runs.values()].map(state => summarizeRun(state.run)).sort((a, b) => b.createdAt - a.createdAt) }
  async get(id: unknown): Promise<CommandRun> { return structuredClone((await this.state(id)).run) }
  busy() { return this.active.size > 0 }

  async create(value: CommandRunInput): Promise<CommandRun> {
    await this.load()
    if (this.runs.size >= MAX_RUNS) throw new Error('指挥记录过多，请先删除一些。 / Too many runs; delete some first.')
    const input = validateRunInput(value), used = new Set<string>()
    const projects: RunProject[] = []
    for (const id of input.workspaceIds) {
      const workspace = await this.options.workspace(id), key = uniqueKey(workspace.name, used, 'project')
      used.add(key)
      projects.push({ key, workspaceId: id, name: workspace.name, path: workspace.path, writable: workspace.writable, ...(workspace.remote ? { remote: workspace.remote } : {}) })
    }
    const programs = await this.programs(), missing = [input.commander, ...input.workers].find(agent => !programs.find(program => program.kind === agent.kind)?.available)
    if (missing) throw new Error(missing.kind === 'codex' ? '未找到 Codex CLI。请先安装并登录，或改用其他代理。 / Codex CLI was not found. Install it and sign in, or choose another agent.' : '未找到 Claude Code。请先安装，或改用其他代理。 / Claude Code was not found. Install it, or choose another agent.')
    const now = Date.now(), id = randomUUID()
    const run: CommandRun = { id, title: shorten(input.goal.split('\n')[0].trim(), 80), goal: input.goal, createdAt: now, updatedAt: now, status: 'planning', projects,
      commander: input.commander, workers: input.workers, concurrency: input.concurrency, autoStart: input.autoStart, approved: input.autoStart, plan: '', report: '', error: '', commanderBusy: false, pending: [], entries: [], tasks: [] }
    const state: RunState = { run, sessions: {}, unreported: [], patches: {}, folders: {} }
    this.runs.set(id, state)
    this.command(state, input.goal, 'user')
    return structuredClone(run)
  }
  async send(id: unknown, text: unknown) {
    const state = await this.state(id), value = boundedText(text, 'message', 100000, true).trim()
    if (!value) throw new Error('请输入内容。 / Enter a message.')
    this.command(state, value, 'user')
  }
  async approve(id: unknown) {
    const state = await this.state(id)
    if (!state.run.tasks.some(task => task.status === 'planned')) throw new Error('没有等待批准的任务。 / No task is waiting for approval.')
    state.run.approved = true
    if (state.run.status === 'stopped') state.run.status = 'working'
    for (const task of state.run.tasks) if (task.status === 'planned') task.status = 'queued'
    this.note(state, 'user', '计划已批准，开始执行。 / The plan was approved.')
    this.schedule(state)
  }
  async reject(id: unknown, reason: unknown) {
    const state = await this.state(id), text = boundedText(reason ?? '', 'reason', 20000).trim()
    for (const task of state.run.tasks) if (task.status === 'planned') Object.assign(task, { status: 'cancelled', finishedAt: Date.now() })
    this.command(state, 'The user did not approve the plan; its tasks were cancelled.' + (text ? ' Their answer:\n' + text : ' Ask what should be different.'), 'user', text || '计划未批准。 / The plan was not approved.')
  }
  async stop(id: unknown) {
    const state = await this.state(id)
    this.halt(state)
    await this.settled(state.run.id)
    this.changed(state)
  }
  private halt(state: RunState) {
    const { run } = state
    run.status = 'stopped'; run.pending = []
    for (const task of run.tasks) if (task.status === 'queued') task.status = 'planned'
    for (const [key, abort] of this.active) if (key === run.id || key.startsWith(run.id + '/')) abort.abort(new Error('Cancelled'))
  }
  private async settled(id: string) { while ([...this.active.keys()].some(key => key === id || key.startsWith(id + '/'))) await Promise.race(this.finished) }
  async remove(id: unknown) {
    const state = await this.state(id)
    this.halt(state)
    await this.settled(state.run.id)
    await Promise.resolve(this.options.onRemove?.(state.run.id)).catch(error => console.error('[Agents] Cannot close the task terminals:', message(error)))
    for (const task of state.run.tasks) if (task.worktree) await this.dropWorktree(state, task).catch(error => console.error('[Agents] Cannot remove a working copy:', message(error)))
    this.runs.delete(state.run.id)
    await this.applies
    clearTimeout(this.dirty.get(state.run.id)); this.dirty.delete(state.run.id)
    await this.writing.get(state.run.id)
    await rm(this.file(state.run.id), { force: true })
    for (const session of Object.values(state.sessions)) if (/^[0-9a-f-]{36}$/.test(session)) await rm(path.join(this.folder, 'sessions', session + '.json'), { force: true })
    this.options.onChange(state.run.id)
  }
  async editTask(id: unknown, taskId: unknown, edit: TaskEdit) {
    const state = await this.state(id), task = this.task(state, taskId)
    if (task.status !== 'planned' && task.status !== 'queued') throw new Error('这个任务已经开始，不能再修改。 / This task has started and can no longer be changed.')
    const next = { ...task, ...(edit.title === undefined ? {} : { title: boundedText(edit.title, 'title', 200, true) }), ...(edit.instructions === undefined ? {} : { instructions: boundedText(edit.instructions, 'instructions', 50000, true) }),
      ...(edit.worker === undefined ? {} : { worker: edit.worker }), ...(edit.access === undefined ? {} : { access: edit.access }), ...(edit.isolation === undefined ? {} : { isolation: edit.isolation }) }
    this.checkTask(state, next)
    Object.assign(task, next)
    this.changed(state)
  }
  async retryTask(id: unknown, taskId: unknown) {
    const state = await this.state(id), task = this.task(state, taskId)
    if (task.status === 'running' || task.status === 'queued') throw new Error('这个任务正在进行。 / This task is already under way.')
    this.requeue(state, task, task.status === 'planned' ? '' : 'Continue this task. ' + (task.error ? 'The previous attempt ended with: ' + shorten(task.error, 2000) : 'Check what is already done first.'))
  }
  async messageTask(id: unknown, taskId: unknown, text: unknown) {
    const state = await this.state(id), task = this.task(state, taskId), value = boundedText(text, 'message', 50000, true).trim()
    if (!value) throw new Error('请输入内容。 / Enter a message.')
    if (!taskSettled(task)) throw new Error('任务结束后才能继续对话。 / Wait until this task has ended, or stop it first.')
    this.requeue(state, task, value)
  }
  async cancelTask(id: unknown, taskId: unknown) {
    const state = await this.state(id), task = this.task(state, taskId)
    this.cancel(state, task)
    const key = state.run.id + '/' + task.id
    while (this.active.has(key)) await Promise.race(this.finished)
    this.schedule(state)
  }
  private cancel(state: RunState, task: CommandTask, quiet = false) {
    if (taskSettled(task)) return
    const key = state.run.id + '/' + task.id, running = this.active.get(key)
    if (quiet && running) this.quiet.add(key)
    if (running) { running.abort(new Error('Cancelled')); return }
    Object.assign(task, { status: 'cancelled', finishedAt: Date.now() })
    if (!quiet) state.unreported = [...state.unreported, task.id]
    this.changed(state)
  }

  // Changes of a task

  private repository(project: ToolProject) { return new Repository(project, this.options.ssh) }
  async taskPatch(id: unknown, taskId: unknown): Promise<string> {
    const state = await this.state(id), task = this.task(state, taskId), trees = state.patches[task.id]
    if (!trees) return ''
    const repository = this.repository(await this.project(state, task.project))
    if (await this.refreshCopy(state, task, repository)) this.changed(state)
    return repository.patch(trees.before, trees.after)
  }
  /** Takes in what was changed in a task's own copy after the task ended, such as a conflict solved by hand. */
  private async refreshCopy(state: RunState, task: CommandTask, repository: Repository): Promise<boolean> {
    const trees = state.patches[task.id], folder = state.folders[task.id]
    if (!trees || !task.worktree || !taskSettled(task) || !existsSync(folder)) return false
    const after = await repository.snapshot(folder)
    if (!after || after === trees.after) return false
    trees.after = after
    task.changes = await repository.changes(trees.before, after).catch(() => task.changes)
    return true
  }
  async applyTask(id: unknown, taskId: unknown) { const state = await this.state(id); await this.apply(state, this.task(state, taskId)); this.changed(state) }
  /** One after another: two sets of changes written at the same moment could overwrite each other in a file they share. */
  private apply(state: RunState, task: CommandTask): Promise<void> {
    const work = this.applies.then(() => this.applyNow(state, task))
    this.applies = work.catch(() => {})
    return work
  }
  private applies: Promise<void> = Promise.resolve()
  /** Changes being put into a project right now, by `run/task`. No task may write there meanwhile. */
  private readonly applying = new Map<string, RunProject>()
  private async applyNow(state: RunState, task: CommandTask) {
    if (!task.worktree || task.isolation !== 'worktree') throw new Error('这个任务没有独立副本。 / This task has no separate copy.')
    if (task.applied) throw new Error('这些更改已经应用。 / These changes are already applied.')
    if (!taskSettled(task)) throw new Error('任务尚未结束。 / This task has not ended.')
    const project = await this.project(state, task.project)
    if (!project.writable) throw new Error('项目是只读的。 / The project is read only.')
    if (this.writers(state.run.id + '/' + task.id).some(item => this.overlaps(item, project))) throw new Error('另一个任务正在修改这个项目，请稍后再应用。 / Another task is changing this project; apply later.')
    const trees = state.patches[task.id], repository = this.repository(project), key = state.run.id + '/' + task.id
    this.applying.set(key, state.run.projects.find(item => item.key === task.project)!)
    try {
      await this.refreshCopy(state, task, repository)
      try { if (trees) await repository.apply(await repository.patch(trees.before, trees.after)) }
      catch (error) { throw new Error('更改无法直接应用，项目未被修改。可在独立副本中处理后重试。 / The changes do not fit the project as it is now; nothing was changed: ' + message(error).slice(0, 1000)) }
      task.applied = true
      await this.dropWorktree(state, task).catch(error => console.error('[Agents] Cannot remove a working copy:', message(error)))
    } finally {
      this.applying.delete(key)
      for (const other of this.runs.values()) if (other.run.tasks.some(item => item.status === 'queued')) this.schedule(other)
    }
  }
  async discardTask(id: unknown, taskId: unknown) {
    const state = await this.state(id), task = this.task(state, taskId)
    if (!taskSettled(task)) throw new Error('任务尚未结束。 / This task has not ended.')
    await this.applies
    await this.dropWorktree(state, task)
    this.changed(state)
  }
  private async dropWorktree(state: RunState, task: CommandTask) {
    if (!task.worktree) return
    const project = state.run.projects.find(item => item.key === task.project)!
    await Promise.resolve(this.options.onTaskClosed?.(state.run.id, task.id)).catch(error => console.error('[Agents] Cannot close the task terminal:', message(error)))
    await this.repository(project).removeWorktree(task.worktree, task.branch || '', this.worktrees)
    delete task.worktree
    // Its session belongs to a folder that is gone.
    delete state.sessions[task.id]
  }

  // The commander

  private entry(kind: AgentEntry['kind'], text: string, more: Partial<AgentEntry> = {}): AgentEntry { return { id: randomUUID(), at: Date.now(), kind, text: shorten(text, ENTRY_LIMIT), ...more } }
  private note(state: RunState, kind: AgentEntry['kind'], text: string) { state.run.entries = [...state.run.entries, this.entry(kind, text)].slice(-MAX_ENTRIES); this.changed(state) }
  /** Gives the commander a message now, or after the turn it is in. `shown` is what the page displays. */
  private command(state: RunState, text: string, kind: 'user' | 'report', shown = text) {
    const { run } = state
    this.note(state, kind, shown)
    if (run.commanderBusy) { run.pending = [...run.pending, text]; return }
    this.startCommander(state, text)
  }
  private startCommander(state: RunState, text: string) {
    const { run } = state, abort = new AbortController()
    run.commanderBusy = true; run.error = ''
    run.status = run.tasks.length ? 'working' : 'planning'
    this.active.set(run.id, abort)
    this.changed(state)
    this.track(this.runCommander(state, text, abort).finally(() => {
      this.active.delete(run.id)
      run.commanderBusy = false
      if (!abort.signal.aborted && run.pending.length) { const next = run.pending.join('\n\n'); run.pending = []; this.startCommander(state, next); return }
      this.schedule(state)
    }))
  }
  private track(work: Promise<void>) { const tracked: Promise<void> = work.catch(error => console.error('[Agents]', message(error))).finally(() => { this.finished.delete(tracked) }); this.finished.add(tracked) }

  private async runCommander(state: RunState, text: string, abort: AbortController) {
    const { run } = state
    const texts = [...(state.unsent?.texts || []), text], told = [...new Set([...(state.unsent?.tasks || []), ...state.unreported])]
    state.unsent = undefined; state.unreported = []
    let received = false
    try {
      const found = await Promise.allSettled(run.projects.map(project => this.project(state, project.key)))
      const projects = found.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
      if (!projects.length) throw (found[0] as PromiseRejectedResult).reason
      // The commander reads and plans; every change is the job of a worker.
      const readable = projects.map(project => ({ ...project, writable: false })), local = readable.filter(project => !project.remote), native = run.commander.kind !== 'builtin' && local.length > 0
      const directory = native ? local[0].path : await this.emptyFolder()
      const send = () => this.turn(state, run.id, run, { prompt: this.commanderPrompt(state, texts, told), instructions: commanderInstructions(run, native ? local.map(project => project.key) : []), directory,
        folders: native ? local.slice(1).map(project => project.path) : [], native: native ? 'read' : 'none',
        tools: [...commanderTools(this.commanderActions(state)), ...workspaceTools(native ? readable.filter(project => project.remote) : readable, this.options.ssh)],
        account: run.commander.account, model: run.commander.model, environment: run.commander.environment, signal: abort.signal }, run.commander.kind, () => { received = true })
      await send().catch(error => {
        if (!sessionLost(error) || !state.sessions.commander || abort.signal.aborted) throw error
        delete state.sessions.commander
        return send()
      })
    } catch (error) {
      // Nothing reached the agent, for example because it was not signed in: the next turn says it again.
      if (!received) state.unsent = { texts, tasks: told }
      if (abort.signal.aborted) return
      run.error = message(error)
      this.note(state, 'error', run.error)
    }
  }
  /** A commander that starts without its earlier session is told what it knew: the goal, its plan and where the tasks stand. */
  private commanderPrompt(state: RunState, texts: readonly string[], told: readonly string[]): string {
    const { run } = state, fresh = !state.sessions.commander
    const context = fresh && !texts.includes(run.goal) ? ['# The goal of the user\n\n' + run.goal, ...(run.plan ? ['# Your plan so far\n\n' + run.plan] : [])] : []
    const tasks = run.tasks.filter(task => fresh || (told.includes(task.id) && taskSettled(task)))
    return [...context, tasks.map(task => taskReport(task, told.includes(task.id) ? RESULT_LIMIT : 1500)).join('\n\n'), ...texts].filter(Boolean).join('\n\n---\n\n')
  }
  /** One turn of an agent, with everything it says and does written to `target`. Returns its reply; throws its failure. `received`: the agent has the message. */
  private async turn(state: RunState, session: string, target: { entries: AgentEntry[]; usage?: AgentUsage; terminal?: string }, turn: Omit<AgentTurn, 'sessionId' | 'onEvent'>, kind: AgentKind, received: () => void,
    runner: AgentRunner = this.options.runners[kind]): Promise<string> {
    const key = session === state.run.id ? 'commander' : session
    let partial: AgentEntry | undefined
    const onEvent = (event: AgentEvent) => {
      if (event.type === 'session') { state.sessions[key] = event.id; received(); return }
      if (event.type === 'terminal') { if (target.terminal !== event.id) { target.terminal = event.id; this.changed(state) } return }
      // The user sees the terminal; the board shows that it waits.
      if (event.type === 'waiting') return
      if (event.type === 'partial') {
        if (!event.text) { if (partial) target.entries = target.entries.filter(entry => entry !== partial); partial = undefined }
        else if (partial) partial.text = shorten(event.text, ENTRY_LIMIT)
        else { partial = this.entry('text', event.text, { status: 'running' }); target.entries = [...target.entries, partial] }
      } else if (event.type === 'text') target.entries = [...target.entries, this.entry('text', event.text)]
      else {
        const existing = target.entries.findLast(entry => entry.kind === 'tool' && entry.id === event.id && entry.status === 'running')
        if (existing) Object.assign(existing, { status: event.status, ...(event.title ? { text: event.title } : {}) })
        else target.entries = [...target.entries, { ...this.entry('tool', event.title), id: event.id, name: event.name, status: event.status }]
      }
      if (target.entries.length > MAX_ENTRIES) target.entries = target.entries.slice(-MAX_ENTRIES)
      this.changed(state, true)
    }
    try {
      const result = await runner.run({ ...turn, sessionId: state.sessions[key] || '', onEvent })
      if (result.sessionId) state.sessions[key] = result.sessionId
      target.usage = add(target.usage, result.usage)
      if (result.error) throw new Error(result.error)
      return result.text
    } finally {
      // What was said before a stop stays readable.
      target.entries = target.entries.map(entry => entry === partial ? { ...entry, status: undefined } : entry.status === 'running' ? { ...entry, status: 'error' } : entry)
      this.changed(state)
    }
  }
  private async emptyFolder() { const folder = path.join(this.folder, 'empty'); await mkdir(folder, { recursive: true }); return folder }

  private checkTask(state: RunState, task: CommandTask) {
    const project = state.run.projects.find(item => item.key === task.project)
    if (!project) throw new Error(`Unknown project "${task.project}". Projects: ` + state.run.projects.map(item => item.key).join(', '))
    if (!state.run.workers.some(worker => worker.id === task.worker)) throw new Error(`Unknown worker "${task.worker}". Workers: ` + state.run.workers.map(worker => worker.id).join(', '))
    if (!['read', 'write'].includes(task.access) || !['shared', 'worktree'].includes(task.isolation)) throw new Error('Invalid task')
    if (task.access === 'write' && !project.writable) throw new Error(`Project "${project.key}" is read only; only tasks with access "read" are possible there`)
    if (task.isolation === 'worktree' && project.remote) throw new Error('A separate copy is only possible for projects on this computer')
    if (task.isolation === 'worktree' && task.access === 'read') throw new Error('A read-only task needs no separate copy')
  }
  private commanderActions(state: RunState) {
    const { run } = state
    const find = (id: string) => this.task(state, id)
    const addTasks = (planned: PlannedTask[]): CommandTask[] => {
      if (run.tasks.length + planned.length > MAX_RUN_TASKS) throw new Error(`A run has at most ${MAX_RUN_TASKS} tasks`)
      const names = new Map<string, string>(), first = run.tasks.length
      planned.forEach((item, index) => { if (item.key) { if (names.has(item.key)) throw new Error(`Two tasks are called "${item.key}"`); names.set(item.key, 't' + (first + index + 1)) } })
      const tasks = planned.map((item, index): CommandTask => {
        const id = 't' + (first + index + 1)
        const dependsOn = [...new Set(item.depends_on.map(name => names.get(name) ?? name))]
        // IDs count up. A task can wait for those before it only, so tasks never wait for each other in a circle.
        for (const other of dependsOn) { const number = Number(/^t(\d+)$/.exec(other)?.[1]); if (!(number >= 1 && number <= first + index)) throw new Error(`Task "${item.title}" depends on "${other}", which is not a task before it`) }
        const project = run.projects.find(candidate => candidate.key === item.project)
        return { id, title: item.title, instructions: item.instructions, project: item.project, worker: item.worker || run.workers[0].id, access: item.access ?? (project?.writable ? 'write' : 'read'), isolation: item.isolation ?? 'shared', dependsOn,
          status: run.approved ? 'queued' : 'planned', createdAt: Date.now(), startedAt: 0, finishedAt: 0, attempts: 0, result: '', error: '', entries: [] }
      })
      tasks.forEach(task => this.checkTask(state, task))
      run.tasks = [...run.tasks, ...tasks]
      this.schedule(state)
      return tasks
    }
    const waiting = () => run.approved ? 'They start on their own. End your turn now; you get a message with their reports.' : 'The user has to approve them first. Say briefly what you plan and end your turn; you get a message when there is something to do.'
    return {
      run,
      submitPlan: (summary: string, planned: PlannedTask[]) => {
        const tasks = addTasks(planned)
        run.plan = summary
        this.changed(state)
        return `Plan recorded: ${tasks.map(task => `${task.id} "${task.title}"`).join(', ')}. ${waiting()}`
      },
      delegate: (planned: PlannedTask) => { const [task] = addTasks([planned]); return `Task ${task.id} was given to ${task.worker}. ${waiting()}` },
      status: (id: string | undefined) => id ? taskReport(find(id), 20000) : run.tasks.map(task => `${task.id} [${task.status}] ${task.title} — ${task.worker} in ${task.project}${task.dependsOn.length ? ' after ' + task.dependsOn.join(', ') : ''}${task.isolation === 'worktree' && task.status === 'done' ? task.applied ? ' (applied)' : task.worktree ? ' (not applied yet)' : ' (discarded)' : ''}`).join('\n') || 'No tasks yet',
      send: async (id: string, text: string) => {
        const task = find(id)
        if (!taskSettled(task)) throw new Error(`Task ${id} is ${task.status}. Only a task that has ended can be continued; cancel it first to change its direction.`)
        this.requeue(state, task, text)
        return `Task ${id} continues with your message. ${waiting()}`
      },
      cancel: (id: string) => { const task = find(id); if (taskSettled(task)) return `Task ${id} has already ended (${task.status})`; this.cancel(state, task, true); return `Task ${id} was stopped` },
      apply: async (id: string) => { await this.apply(state, find(id)); this.changed(state); return `The changes of ${id} are in the project now` },
      finish: (report: string) => {
        if (run.tasks.some(task => task.status === 'running' || task.status === 'queued')) throw new Error('Tasks are still under way. Wait for their reports or cancel them.')
        const open = run.tasks.filter(task => task.status === 'done' && task.worktree && !task.applied)
        run.report = report
        this.changed(state)
        return 'The report was shown to the user.' + (open.length ? ` Note: the changes of ${open.map(task => task.id).join(', ')} are not in the project yet.` : '') + ' End your turn.'
      },
    }
  }

  // The workers

  private async project(state: RunState, key: string): Promise<ToolProject> {
    const project = state.run.projects.find(item => item.key === key)
    if (!project) throw new Error('Unknown project')
    const now = await this.options.workspace(project.workspaceId)
    if (now.path !== project.path || (now.remote?.hostId || '') !== (project.remote?.hostId || '')) throw new Error('这个项目的位置已变化，请新建一次指挥。 / This project has moved; start a new run.')
    // Permissions can be taken away while a run goes on; they never grow beyond what it started with.
    const writable = now.writable && project.writable
    return { key, path: now.path, writable, ...(now.remote ? { remote: now.remote } : {}) }
  }
  private overlaps(a: Pick<ToolProject, 'path' | 'remote'>, b: Pick<ToolProject, 'path' | 'remote'>) {
    if ((a.remote?.hostId || '') !== (b.remote?.hostId || '')) return false
    const under = (root: string, target: string) => a.remote ? target === root || target.startsWith(root.replace(/\/$/, '') + '/') : isWithin(root, target)
    return under(a.path, b.path) || under(b.path, a.path)
  }
  /** Projects whose own files are being changed by a task of any run, so two agents never edit the same folder at once. */
  private writers(except = ''): RunProject[] {
    return [...this.applying.values(), ...[...this.runs.values()].flatMap(({ run }) => run.tasks.filter(task => task.status === 'running' && task.access === 'write' && task.isolation === 'shared' && run.id + '/' + task.id !== except)
      .map(task => run.projects.find(project => project.key === task.project)!))]
  }
  /** Runs a task again: in its session with `text` as the next message, or for the first time with `text` added to what it has to do. */
  private requeue(state: RunState, task: CommandTask, text: string) {
    if (text && !task.attempts) task.instructions += '\n\n' + text
    else if (text) { task.entries = [...task.entries, this.entry('user', text)]; state.followUps = { ...state.followUps, [task.id]: [state.followUps?.[task.id], text].filter(Boolean).join('\n\n') } }
    Object.assign(task, { status: 'queued', error: '', result: '', finishedAt: 0 })
    state.unreported = state.unreported.filter(id => id !== task.id)
    if (state.run.status === 'stopped') state.run.status = 'working'
    this.schedule(state)
  }
  /** Tasks the commander stopped itself, so it needs no report. */
  private readonly quiet = new Set<string>()

  /** Starts every task that can run, and hands results to the commander once nothing more happens without it. */
  private schedule(state: RunState) {
    const { run } = state
    if (this.closed || !this.runs.has(run.id)) return
    if (run.status !== 'stopped') {
      for (const task of run.tasks) {
        if (run.tasks.filter(item => item.status === 'running').length >= run.concurrency) break
        if (task.status !== 'queued' || this.applying.has(run.id + '/' + task.id) || !task.dependsOn.every(id => run.tasks.find(item => item.id === id)?.status === 'done')) continue
        const project = run.projects.find(item => item.key === task.project)!
        if (task.access === 'write' && task.isolation === 'shared' && this.writers().some(item => this.overlaps(item, project))) continue
        this.startTask(state, task)
      }
      const running = run.tasks.some(task => task.status === 'running'), failed = state.unreported.some(id => run.tasks.find(task => task.id === id)?.status === 'failed')
      const held = run.tasks.some(task => task.status === 'queued' && task.dependsOn.every(id => run.tasks.find(item => item.id === id)?.status === 'done'))
      // A task only the user stopped needs the commander when others were waiting for it.
      const news = state.unreported.some(id => run.tasks.find(task => task.id === id)?.status !== 'cancelled') || run.tasks.some(task => task.status === 'queued')
      if (!run.commanderBusy && news && state.unreported.length && (failed || (!running && !held))) {
        const reports = run.tasks.filter(task => state.unreported.includes(task.id) && taskSettled(task)).map(task => taskReport(task, RESULT_LIMIT)).join('\n\n')
        // The reports themselves are added when the turn starts.
        if (reports) { this.command(state, 'Decide what to do next.', 'report', reports); return }
        state.unreported = []
      }
      if (run.commanderBusy) run.status = run.tasks.length ? 'working' : 'planning'
      else if (running || held) run.status = 'working'
      else if (run.tasks.some(task => task.status === 'planned')) run.status = 'approval'
      else run.status = run.report && !run.error ? 'done' : 'waiting'
    }
    this.changed(state)
  }
  private startTask(state: RunState, task: CommandTask) {
    const { run } = state, key = run.id + '/' + task.id, abort = new AbortController()
    Object.assign(task, { status: 'running', startedAt: Date.now(), finishedAt: 0, error: '', attempts: task.attempts + 1 })
    // New work makes an earlier final report out of date.
    run.report = ''
    this.active.set(key, abort)
    this.track(this.runTask(state, task, abort).finally(() => {
      this.active.delete(key)
      if (!this.quiet.delete(key) && (!abort.signal.aborted || run.status !== 'stopped')) state.unreported = [...new Set([...state.unreported, task.id])]
      this.schedule(state)
      // Other runs may have been waiting for this folder.
      for (const other of this.runs.values()) if (other !== state && other.run.tasks.some(item => item.status === 'queued')) this.schedule(other)
    }))
  }
  private async runTask(state: RunState, task: CommandTask, abort: AbortController) {
    const { run } = state, followUp = state.followUps?.[task.id] || ''
    try {
      const worker = run.workers.find(item => item.id === task.worker)!, project = await this.project(state, task.project)
      if (task.access === 'write' && !project.writable) throw new Error('这个项目已改为只读。 / This project is read only now.')
      const repository = this.repository(project)
      let directory = project.path
      if (task.isolation === 'worktree') {
        if (!task.worktree) {
          const branch = 'dwm/' + run.id.slice(0, 8) + '-' + task.id + (task.attempts > 1 ? '-' + task.attempts : ''), folder = path.join(this.worktrees, run.id.slice(0, 8), task.id + '-' + task.attempts)
          const created = await repository.createWorktree(folder, branch)
          Object.assign(task, { worktree: folder, branch, applied: false })
          state.patches[task.id] = { before: created.base, after: created.base }
          state.folders[task.id] = created.project
        }
        directory = state.folders[task.id]
      } else if (task.access === 'write' && !state.patches[task.id]) {
        const before = await repository.snapshot().catch(error => { console.warn('[Agents] No change overview:', message(error)); return '' })
        if (before) state.patches[task.id] = { before, after: before }
      }
      abort.signal.throwIfAborted()
      const native = project.remote || worker.kind === 'builtin' ? 'none' : task.access
      const target: ToolProject = { ...project, path: directory, writable: task.access === 'write' }
      const instructions = workerInstructions(run, task, target, native !== 'none'), folder = native === 'none' ? await this.emptyFolder() : directory
      const prompt = () => state.sessions[task.id] ? followUp || 'Continue this task.' : taskPrompt(run, task) + (followUp ? '\n\n' + followUp : '')
      // On a local folder Claude Code and Codex work in a visible terminal the user can step into.
      const runner = native !== 'none' ? this.options.workers?.[worker.kind] : undefined
      const send = () => this.turn(state, task.id, task, { prompt: prompt(), instructions, directory: folder, folders: [], native,
        tools: native === 'none' ? workspaceTools([target], this.options.ssh) : [], account: worker.account, model: worker.model, environment: worker.environment, signal: abort.signal,
        task: { run: run.id, task: task.id, title: task.title } }, worker.kind, () => { if (state.followUps) delete state.followUps[task.id] }, runner)
      try {
        task.result = await send().catch(error => {
          if (!sessionLost(error) || !state.sessions[task.id] || abort.signal.aborted) throw error
          delete state.sessions[task.id]
          return send()
        })
      } finally {
        const trees = state.patches[task.id]
        if (trees) {
          trees.after = await repository.snapshot(directory).catch(() => '') || trees.after
          task.changes = await repository.changes(trees.before, trees.after).catch(() => undefined)
        }
      }
      task.status = 'done'
    } catch (error) {
      const cancelled = abort.signal.aborted && !this.closed
      Object.assign(task, { status: cancelled ? 'cancelled' : 'failed', error: cancelled ? '' : this.closed ? INTERRUPTED : message(error) })
      if (!cancelled) task.entries = [...task.entries, this.entry('error', task.error)]
    }
    task.finishedAt = Date.now()
  }

  /** Stops every agent and writes what is left to disk. */
  async close() {
    await this.loading?.catch(() => {})
    this.closed = true
    for (const abort of this.active.values()) abort.abort(new Error('Cancelled'))
    await Promise.all(this.finished)
    await this.applies
    for (const timer of this.dirty.values()) clearTimeout(timer)
    const pending = [...this.dirty.keys()]
    this.dirty.clear()
    await Promise.all(pending.map(id => this.save(id)))
    await Promise.all(this.writing.values())
  }
  /** After close: everything is deleted, working copies included. */
  async reset() {
    await this.load()
    for (const id of [...this.runs.keys()]) await this.remove(id)
    await rm(this.folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}
