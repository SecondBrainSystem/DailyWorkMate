import { boundedText } from './companion.ts'
import { environmentOf, readAccount, uniqueKey, validateAgentChoice, type AgentAccount, type AgentEntry, type AgentKind, type AgentUsage, type WorkerProfile } from './orchestration.ts'

/**
 * The interactive commander: Claude Code in a Work tab that starts other agents through this application's tools, in
 * the background or in visible terminals, and gets their reports back. See src/main/agents/commanderHub.ts.
 */
export type CommanderWorkerMode = 'background' | 'terminal'
export type CommanderWorkerStatus = 'running' | 'done' | 'failed' | 'stopped'

/** An agent of the user's roster, with how it runs unless the commander says otherwise. */
export interface CommanderProfile extends WorkerProfile { mode: CommanderWorkerMode }
/** What a commander tab is opened with: the roster and the models of this application it may use. */
export interface CommanderSetup { workers: Array<Omit<CommanderProfile, 'id'> & { id?: string }>; models: string[] }

/** An agent the commander started. */
export interface CommanderWorker {
  /** a1, a2, … within one commander. */
  id: string
  name: string; title: string
  kind: AgentKind; account: AgentAccount; model: string
  /** Its launch environment (Claude Code or Codex on its own sign-in). */
  environment?: string
  /** The roster entry it was started from. */
  profile?: string
  mode: CommanderWorkerMode
  directory: string; access: 'write' | 'read'
  status: CommanderWorkerStatus
  /** Turns started so far. */
  turns: number
  startedAt: number; finishedAt: number; updatedAt: number
  reply: string; error: string
  entries: AgentEntry[]
  /** Its visible terminal (terminal mode). */
  terminal?: string
  /** It waits in its terminal for the user's answer. */
  waiting?: string
  /** Messages it gets after its current turn. */
  queued: number
  usage?: AgentUsage
}
export interface CommanderState {
  session: string
  /** A commander terminal is connected to the tools. */
  attached: boolean
  workers: CommanderWorker[]
  /** Reports that wait for the commander to be idle. */
  reports: number
}
export interface CommanderAPI {
  state: (session: string) => Promise<CommanderState>
  stop: (session: string, worker: string) => Promise<void>
  /** The user closes an agent: stopped if it runs, its terminal and processes end, and it leaves the list. */
  remove: (session: string, worker: string) => Promise<void>
  /** The roster changed while the commander runs; list_agents shows the new one. */
  setup: (session: string, setup: CommanderSetup) => Promise<void>
  /** Ends every agent of a commander and forgets them. */
  clear: (session: string) => Promise<void>
  onChange: (listener: (session: string) => void) => () => void
}

export type CommanderProfileInput = Omit<CommanderProfile, 'id'>
const KINDS: readonly string[] = ['claude', 'codex', 'builtin']
const savedText = (value: unknown, limit: number) => typeof value === 'string' ? value.slice(0, limit).trim() : ''
/** A roster as the renderer saved it; the main process checks it again when a commander opens. */
export function readCommanderRoster(value: unknown): CommanderProfileInput[] {
  return (Array.isArray(value) ? value : []).flatMap((item: Record<string, unknown>) => {
    if (!item || typeof item !== 'object' || !KINDS.includes(item.kind as string)) return []
    const kind = item.kind as AgentKind, account = readAccount(kind, item.account)
    return [{ kind, account, model: account === 'global' ? '' : savedText(item.model, 300), ...environmentOf(kind, account, item.environment),
      name: savedText(item.name, 60), note: savedText(item.note, 500), mode: kind !== 'builtin' && item.mode !== 'background' ? 'terminal' as const : 'background' as const }]
  }).slice(0, MAX_COMMANDER_PROFILES)
}

export const MAX_COMMANDER_PROFILES = 8
export const MAX_COMMANDER_MODELS = 400

export const defaultMode = (kind: AgentKind): CommanderWorkerMode => kind === 'builtin' ? 'background' : 'terminal'

export function validateCommanderSetup(value: unknown): { workers: CommanderProfile[]; models: string[] } {
  const input = value as CommanderSetup
  if (!input || typeof input !== 'object' || !Array.isArray(input.workers) || !Array.isArray(input.models)) throw new Error('Invalid commander setup')
  if (input.workers.length > MAX_COMMANDER_PROFILES) throw new Error(`最多设置 ${MAX_COMMANDER_PROFILES} 个执行代理。 / Set up at most ${MAX_COMMANDER_PROFILES} agents.`)
  const used = new Set<string>()
  const workers = input.workers.map((worker, index) => {
    const choice = validateAgentChoice(worker)
    const name = boundedText(worker?.name ?? '', 'agent name', 60).trim() || (choice.kind === 'builtin' ? choice.model : choice.kind)
    const id = uniqueKey(name, used, 'agent-' + (index + 1))
    used.add(id)
    const mode: CommanderWorkerMode = choice.kind === 'builtin' ? 'background' : worker.mode === 'background' ? 'background' : 'terminal'
    return { ...choice, id, name, note: boundedText(worker.note ?? '', 'agent note', 500).trim(), mode }
  })
  const models = [...new Set(input.models.slice(0, MAX_COMMANDER_MODELS).map(model => boundedText(model, 'model', 300, true)))].filter(model => !/[\u0000-\u001f\u007f]/.test(model))
  return { workers, models }
}
