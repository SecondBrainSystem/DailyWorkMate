import { isCliEnvironmentId } from './cliEnvironments.ts'
import { boundedText } from './companion.ts'

/** The programs that can work on a task. `builtin` is this app's own agent: any configured or local model. */
export type AgentKind = 'claude' | 'codex' | 'builtin'
/**
 * `own`: the sign-in of the installed program. `app`: a model configured in this application. `global`: the program
 * talks to the local API service under its own model name, and the global model routing's forced model answers.
 */
export type AgentAccount = 'own' | 'app' | 'global'
export interface AgentChoice { kind: AgentKind; account: AgentAccount; model: string
  /** A launch environment of the user's (see cliEnvironments.ts), such as another CODEX_HOME: Claude Code or Codex on its own sign-in only. */
  environment?: string }
export interface WorkerProfile extends AgentChoice { id: string; name: string; note: string }
/** A saved account: the built-in agent always uses a model of this application. */
/** The built-in agent has no sign-in of its own: a model of this application, or the global local model. */
export const readAccount = (kind: AgentKind, value: unknown): AgentAccount => kind === 'builtin' ? value === 'global' ? 'global' : 'app' : value === 'app' || value === 'global' ? value : 'own'
/** The launch environment of a choice, as `{ environment }` to spread into it; only Claude Code or Codex on its own sign-in has one. */
export const environmentOf = (kind: AgentKind, account: AgentAccount, value: unknown): { environment?: string } => kind !== 'builtin' && account === 'own' && isCliEnvironmentId(value) ? { environment: value } : {}

export type TaskAccess = 'read' | 'write'
/** `worktree`: an own copy of the repository, whose changes are applied later. */
export type TaskIsolation = 'shared' | 'worktree'
export type TaskStatus = 'planned' | 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
export type RunStatus = 'planning' | 'approval' | 'working' | 'waiting' | 'done' | 'stopped'

export interface AgentEntry {
  id: string; at: number
  kind: 'user' | 'report' | 'text' | 'tool' | 'error'
  text: string
  /** For `tool`. */
  name?: string
  status?: 'running' | 'completed' | 'error'
}
export interface AgentUsage { input: number; output: number; cached: number }
export interface TaskChanges { files: number; additions: number; deletions: number; truncated?: boolean }

export interface RunProject {
  /** Short name the agents use. */
  key: string
  workspaceId: string; name: string; path: string; writable: boolean
  remote?: { hostId: string; hostName: string }
}
export interface CommandTask {
  id: string; title: string; instructions: string
  project: string; worker: string
  access: TaskAccess; isolation: TaskIsolation; dependsOn: string[]
  status: TaskStatus
  createdAt: number; startedAt: number; finishedAt: number
  attempts: number; result: string; error: string
  entries: AgentEntry[]
  usage?: AgentUsage
  changes?: TaskChanges
  /** Set for a worktree task: whether its changes are in the project. */
  applied?: boolean
  branch?: string
  worktree?: string
  /** The visible terminal the task's agent runs in (Claude Code or Codex on a local folder). */
  terminal?: string
}
export interface CommandRun {
  id: string; title: string; goal: string
  createdAt: number; updatedAt: number
  status: RunStatus
  projects: RunProject[]
  commander: AgentChoice; workers: WorkerProfile[]; concurrency: number; autoStart: boolean
  /** The plan was approved, or runs without approval. Later tasks of the commander then start by themselves. */
  approved: boolean
  plan: string; report: string; error: string
  commanderBusy: boolean
  /** Messages the commander gets when its current turn ends. */
  pending: string[]
  entries: AgentEntry[]
  usage?: AgentUsage
  tasks: CommandTask[]
}
export interface CommandRunSummary {
  id: string; title: string; status: RunStatus; createdAt: number; updatedAt: number
  projects: string[]; done: number; total: number; running: number
}
export interface CommandRunInput {
  goal: string; workspaceIds: string[]
  commander: AgentChoice; workers: Array<Omit<WorkerProfile, 'id'> & { id?: string }>
  concurrency: number; autoStart: boolean
}
export interface TaskEdit { title?: string; instructions?: string; worker?: string; access?: TaskAccess; isolation?: TaskIsolation }
export interface AgentProgram { kind: AgentKind; available: boolean; path: string; version?: string }

export interface OrchestrationAPI {
  programs: () => Promise<AgentProgram[]>
  list: () => Promise<CommandRunSummary[]>
  get: (id: string) => Promise<CommandRun>
  create: (input: CommandRunInput) => Promise<CommandRun>
  /** A message to the commander; it is delivered after its current turn. */
  send: (id: string, text: string) => Promise<void>
  approve: (id: string) => Promise<void>
  reject: (id: string, reason: string) => Promise<void>
  stop: (id: string) => Promise<void>
  remove: (id: string) => Promise<void>
  editTask: (id: string, taskId: string, edit: TaskEdit) => Promise<void>
  retryTask: (id: string, taskId: string) => Promise<void>
  cancelTask: (id: string, taskId: string) => Promise<void>
  messageTask: (id: string, taskId: string, text: string) => Promise<void>
  /** The changes of a task as a patch. */
  taskPatch: (id: string, taskId: string) => Promise<string>
  applyTask: (id: string, taskId: string) => Promise<void>
  discardTask: (id: string, taskId: string) => Promise<void>
  onChange: (listener: (id: string) => void) => () => void
}

export const MAX_WORKERS = 8
export const MAX_RUN_PROJECTS = 12
export const MAX_RUN_TASKS = 60
export const MAX_CONCURRENCY = 6

export function validateAgentChoice(value: unknown): AgentChoice {
  const input = value as AgentChoice
  if (!input || typeof input !== 'object' || !['claude', 'codex', 'builtin'].includes(input.kind)) throw new Error('Choose an agent')
  const account: AgentAccount = input.kind === 'builtin' ? input.account === 'global' ? 'global' : 'app' : input.account === 'own' || input.account === 'global' ? input.account : 'app'
  const model = boundedText(input.model ?? '', 'model', 300).trim()
  if (/[\u0000-\u001f\u007f]/.test(model)) throw new Error('Invalid model')
  if (account === 'app' && !model) throw new Error('请为每个使用本软件模型的代理选择模型。 / Choose a model for every agent that uses a model of this application.')
  // The global routing decides the model.
  return { kind: input.kind, account, model: account === 'global' ? '' : model, ...environmentOf(input.kind, account, input.environment) }
}

/** Names for agents to use in tool calls: short, unique and free of spaces. */
export function uniqueKey(name: string, used: ReadonlySet<string>, fallback: string): string {
  const base = name.normalize('NFKC').trim().toLowerCase().replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40) || fallback
  if (!used.has(base)) return base
  for (let number = 2; ; number++) if (!used.has(base + '-' + number)) return base + '-' + number
}

export function validateRunInput(value: unknown): CommandRunInput & { workers: WorkerProfile[] } {
  const input = value as CommandRunInput
  if (!input || typeof input !== 'object') throw new Error('Invalid request')
  const goal = boundedText(input.goal, 'goal', 100000, true).trim()
  if (!goal) throw new Error('请写下要完成的目标。 / Describe the goal.')
  if (!Array.isArray(input.workspaceIds) || !input.workspaceIds.length || input.workspaceIds.length > MAX_RUN_PROJECTS) throw new Error(`请选择 1–${MAX_RUN_PROJECTS} 个项目。 / Choose 1–${MAX_RUN_PROJECTS} projects.`)
  const workspaceIds = [...new Set(input.workspaceIds.map(id => boundedText(id, 'workspace ID', 80, true)))]
  if (!Array.isArray(input.workers) || !input.workers.length || input.workers.length > MAX_WORKERS) throw new Error(`请设置 1–${MAX_WORKERS} 个执行代理。 / Set up 1–${MAX_WORKERS} workers.`)
  const used = new Set<string>()
  const workers = input.workers.map((worker, index) => {
    const name = boundedText(worker?.name ?? '', 'worker name', 60).trim() || worker?.kind || 'worker'
    const id = uniqueKey(name, used, 'worker-' + (index + 1))
    used.add(id)
    return { ...validateAgentChoice(worker), id, name, note: boundedText(worker.note ?? '', 'worker note', 500).trim() }
  })
  if (!Number.isInteger(input.concurrency) || input.concurrency < 1 || input.concurrency > MAX_CONCURRENCY) throw new Error('Invalid number of parallel tasks')
  return { goal, workspaceIds, commander: validateAgentChoice(input.commander), workers, concurrency: input.concurrency, autoStart: input.autoStart === true }
}

export const taskSettled = (task: Pick<CommandTask, 'status'>) => task.status === 'done' || task.status === 'failed' || task.status === 'cancelled'

export function summarizeRun(run: CommandRun): CommandRunSummary {
  return { id: run.id, title: run.title, status: run.status, createdAt: run.createdAt, updatedAt: run.updatedAt, projects: run.projects.map(project => project.name),
    done: run.tasks.filter(task => task.status === 'done').length, total: run.tasks.filter(task => task.status !== 'cancelled').length, running: run.tasks.filter(task => task.status === 'running').length }
}
