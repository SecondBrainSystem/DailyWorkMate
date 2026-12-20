import type { ActivityState } from './terminalActivity.ts'
import { readCommanderRoster as readRoster, type CommanderProfileInput, type CommanderWorkerMode } from '../../../shared/commander.ts'
import { isOpenCodeFreeModel } from '../../../shared/freeModels.ts'
import { environmentOf, readAccount, taskSettled, type AgentAccount, type AgentChoice, type AgentEntry, type AgentKind, type AgentProgram, type CommandRunSummary, type CommandTask } from '../../../shared/orchestration.ts'

export const COMMAND_PREFERENCES_KEY = 'dailyworkmate.command.v1'
export interface WorkerDraft extends AgentChoice { key: string; name: string; note: string }
export interface CommandDraft { goal: string; workspaceIds: string[]; commander: AgentChoice; workers: WorkerDraft[]; concurrency: number; autoStart: boolean }
/** Names as their makers write them; the built-in agent is named by the page. */
export const AGENT_NAMES: Record<Exclude<AgentKind, 'builtin'>, string> = { claude: 'Claude Code', codex: 'Codex' }
/** Suggestions for a program's own account; any other name can be typed. */
export const OWN_MODELS: Record<AgentKind, string[]> = { claude: ['opus', 'sonnet', 'haiku'], codex: [], builtin: [] }

let drafts = 0
export const draftKey = () => 'worker-' + Date.now().toString(36) + '-' + drafts++

function choice(value: unknown): AgentChoice | null {
  const item = value as AgentChoice
  if (!item || typeof item !== 'object' || !['claude', 'codex', 'builtin'].includes(item.kind)) return null
  const account = readAccount(item.kind, item.account)
  return { kind: item.kind, account, model: account !== 'global' && typeof item.model === 'string' ? item.model.slice(0, 300) : '', ...environmentOf(item.kind, account, item.environment) }
}
/** The agents of the previous run. The goal and the projects belong to one run and are not kept. */
export function readPreferences(storage: Pick<Storage, 'getItem'>): Omit<CommandDraft, 'goal' | 'workspaceIds'> | null {
  try {
    const saved = JSON.parse(storage.getItem(COMMAND_PREFERENCES_KEY) || 'null')
    const commander = choice(saved?.commander)
    const workers = (Array.isArray(saved?.workers) ? saved.workers : []).flatMap((item: unknown) => {
      const worker = choice(item), { name, note } = item as WorkerDraft
      return worker ? [{ ...worker, key: draftKey(), name: typeof name === 'string' ? name.slice(0, 60) : '', note: typeof note === 'string' ? note.slice(0, 500) : '' }] : []
    }).slice(0, 8)
    if (!commander || !workers.length) return null
    return { commander, workers, concurrency: Number.isInteger(saved.concurrency) ? Math.min(6, Math.max(1, saved.concurrency)) : 2, autoStart: saved.autoStart === true }
  } catch { return null }
}
export function savePreferences(storage: Pick<Storage, 'setItem'>, { commander, workers, concurrency, autoStart }: CommandDraft) {
  try { storage.setItem(COMMAND_PREFERENCES_KEY, JSON.stringify({ commander, workers: workers.map(({ key: _key, ...worker }) => worker), concurrency, autoStart })) }
  catch { /* The run starts all the same; only the next form opens with its defaults. */ }
}
/** A first setup from what is installed: Claude Code commands; Codex, Claude Code (each on its own account) and one model of the application work. */
export function defaultAgents(programs: AgentProgram[], models: string[], names: { builtin: string }): Omit<CommandDraft, 'goal' | 'workspaceIds'> {
  const has = (kind: AgentKind) => programs.some(program => program.kind === kind && program.available)
  const own = (kind: AgentKind): AgentChoice => ({ kind, account: 'own', model: '' }), app: AgentChoice = { kind: 'builtin', account: 'app', model: models[0] || '' }
  const commander = has('claude') ? own('claude') : has('codex') ? own('codex') : app
  const workers: WorkerDraft[] = []
  if (has('codex')) workers.push({ ...own('codex'), key: draftKey(), name: AGENT_NAMES.codex, note: '' })
  if (has('claude')) workers.push({ ...own('claude'), key: draftKey(), name: AGENT_NAMES.claude, note: '' })
  if (models.length || !workers.length) workers.push({ ...app, key: draftKey(), name: names.builtin, note: '' })
  return { commander, workers, concurrency: 2, autoStart: false }
}
/** A commander's agent while it is edited. */
export interface RosterDraft extends WorkerDraft { mode: CommanderWorkerMode }
export const COMMANDER_ROSTER_KEY = 'dailyworkmate.commander.v1'
/** The name an agent gets when the user gave none: the built-in agent's model, else the program and its launch environment. */
export const agentName = (item: AgentChoice & { name: string }, environmentName: (id: string) => string | undefined = () => undefined) => {
  if (item.name.trim()) return item.name.trim()
  if (item.kind === 'builtin') return item.model
  const environment = item.environment && environmentName(item.environment)
  return AGENT_NAMES[item.kind] + (environment ? ' (' + environment + ')' : '')
}
export const toRoster = (drafts: readonly RosterDraft[], environmentName?: (id: string) => string | undefined): CommanderProfileInput[] =>
  drafts.map(({ key: _key, ...item }) => ({ ...item, name: agentName(item, environmentName), note: item.note.trim() }))
export const toDrafts = (workers: readonly CommanderProfileInput[]): RosterDraft[] => workers.map(worker => ({ ...worker, key: draftKey() }))
/** The agents of the last commander, or a first setup from what is installed. */
export function readRosterPreference(storage: Pick<Storage, 'getItem'>, programs: AgentProgram[], models: string[], names: { builtin: string }): RosterDraft[] {
  try {
    const saved = readRoster(JSON.parse(storage.getItem(COMMANDER_ROSTER_KEY) || 'null'))
    if (saved.length) return toDrafts(saved)
  } catch { /* the defaults below */ }
  return defaultAgents(programs, models, names).workers.map(worker => ({ ...worker, mode: worker.kind === 'builtin' ? 'background' : 'terminal' }))
}
export function saveRosterPreference(storage: Pick<Storage, 'setItem'>, drafts: readonly RosterDraft[]) {
  try { storage.setItem(COMMANDER_ROSTER_KEY, JSON.stringify(toRoster(drafts))) }
  catch { /* The commander opens all the same; only the next one starts with the defaults. */ }
}
/** A commander tab's own program: Claude Code or Codex, on its own account, a model of this app or the global routing. */
export const COMMANDER_LEAD_KEY = 'dailyworkmate.commander.lead.v1'
/** The last commander's program and sign-in, or Claude Code (else Codex) on its own account. */
export function readLeadPreference(storage: Pick<Storage, 'getItem'>, programs: AgentProgram[], models: string[]): AgentChoice {
  const has = (kind: AgentKind) => programs.some(program => program.kind === kind && program.available)
  try {
    const saved = choice(JSON.parse(storage.getItem(COMMANDER_LEAD_KEY) || 'null'))
    if (saved && saved.kind !== 'builtin' && has(saved.kind)) return saved.account === 'app' && !models.includes(saved.model) ? { ...saved, model: models[0] || '' } : saved
  } catch { /* the default below */ }
  return { kind: has('claude') || !has('codex') ? 'claude' : 'codex', account: 'own', model: '' }
}
export function saveLeadPreference(storage: Pick<Storage, 'setItem'>, lead: AgentChoice) {
  try { storage.setItem(COMMANDER_LEAD_KEY, JSON.stringify(lead)) }
  catch { /* The commander opens all the same; only the next one starts with the default. */ }
}
/** Why an agent cannot be used as set up, as a translation key. */
export function choiceProblem(value: AgentChoice, programs: AgentProgram[]): '' | 'missing' | 'model' {
  if (value.kind !== 'builtin' && !programs.some(program => program.kind === value.kind && program.available)) return 'missing'
  // The built-in agent is always on a model of this app or the global local model (see readAccount).
  return value.account === 'app' && !value.model.trim() ? 'model' : ''
}
/** Another account for a program: the app's models start with one of them, its own sign-in and the global routing without one. */
export const switchAccount = (value: AgentChoice, account: AgentAccount, models: string[]): AgentChoice => {
  const offered = modelsFor(value.kind, models), { environment: _environment, ...rest } = value
  // A launch environment belongs to the program's own sign-in.
  return { ...rest, account, model: account === 'app' ? offered.includes(value.model) ? value.model : offered[0] || '' : '', ...(account === 'own' ? environmentOf(value.kind, account, value.environment) : {}) }
}
/**
 * The models of this app a program may use: the built-in agent any of them; Claude Code and Codex not the OpenCode free
 * pool, which serves only requests shaped like OpenCode's own client.
 */
export const modelsFor = (kind: AgentKind, models: readonly string[]): string[] => kind === 'builtin' ? [...models] : models.filter(model => !isOpenCodeFreeModel(model))
/** Whether agents on the global local model are among these (they need the local API service and a forced model). */
export const usesGlobalModel = (choices: readonly AgentChoice[]) => choices.some(choice => choice.account === 'global')
export const switchKind = (value: AgentChoice, kind: AgentKind, models: string[]): AgentChoice => {
  const account: AgentAccount = kind === 'builtin' ? 'app' : 'own', offered = modelsFor(kind, models)
  return { kind, account, model: account === 'app' ? offered.includes(value.model) ? value.model : offered[0] || '' : '' }
}

/** What the tab shows for all runs together. `seen` are the finished runs the user has looked at. */
export function runsActivity(runs: readonly CommandRunSummary[], seen: ReadonlySet<string>): ActivityState {
  if (runs.some(run => run.status === 'approval')) return 'waiting'
  if (runs.some(run => run.status === 'planning' || run.status === 'working')) return 'working'
  return runs.some(run => (run.status === 'done' || run.status === 'waiting') && !seen.has(run.id + ':' + run.updatedAt)) ? 'done' : 'idle'
}
export function elapsed(task: Pick<CommandTask, 'startedAt' | 'finishedAt' | 'status'>, now: number): string {
  if (!task.startedAt) return ''
  const seconds = Math.max(0, Math.round(((taskSettled(task) ? task.finishedAt : now) - task.startedAt) / 1000))
  if (seconds < 60) return seconds + 's'
  const minutes = Math.floor(seconds / 60)
  return minutes < 60 ? minutes + 'm ' + seconds % 60 + 's' : Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm'
}
/** Tool calls in a row become one group, so a long search does not bury what the agent says. */
export function groupEntries(entries: readonly AgentEntry[]): Array<AgentEntry | { kind: 'tools'; id: string; entries: AgentEntry[] }> {
  const groups: Array<AgentEntry | { kind: 'tools'; id: string; entries: AgentEntry[] }> = []
  for (const entry of entries) {
    const last = groups.at(-1)
    if (entry.kind !== 'tool') groups.push(entry)
    else if (last?.kind === 'tools') last.entries.push(entry)
    else groups.push({ kind: 'tools', id: entry.id, entries: [entry] })
  }
  return groups
}

export interface PatchFile { path: string; change: 'added' | 'deleted' | 'renamed' | 'changed'; binary: boolean; additions: number; deletions: number; lines: Array<{ kind: 'add' | 'remove' | 'context' | 'hunk'; text: string }> }
const unquote = (value: string) => {
  if (!value.startsWith('"')) return value
  // Git quotes other characters as octal UTF-8 bytes.
  const bytes: number[] = [], text = value.slice(1, -1)
  for (let index = 0; index < text.length; index++) {
    if (text[index] !== '\\') { bytes.push(...new TextEncoder().encode(text[index])); continue }
    const octal = /^[0-7]{3}/.exec(text.slice(index + 1))
    if (octal) { bytes.push(parseInt(octal[0], 8)); index += 3 } else { index++; bytes.push(({ n: 10, t: 9 } as Record<string, number>)[text[index]] ?? text.charCodeAt(index)) }
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}
/** The files of a Git patch. Within a hunk only its first character decides, so a removed "-- x" is no file header. */
export function parsePatch(patch: string): PatchFile[] {
  const files: PatchFile[] = []
  let file: PatchFile | undefined, hunk = false
  const name = (value: string) => unquote(value.replace(/\t$/, '')).replace(/^[ab]\//, '')
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) { file = { path: '', change: 'changed', binary: false, additions: 0, deletions: 0, lines: [] }; files.push(file); hunk = false; const same = /^diff --git a\/(.+) b\/\1$/.exec(line); if (same) file.path = same[1]; continue }
    if (!file) continue
    if (line.startsWith('@@')) { hunk = true; file.lines.push({ kind: 'hunk', text: line }); continue }
    if (hunk) {
      if (line.startsWith('+')) { file.additions++; file.lines.push({ kind: 'add', text: line.slice(1) }) }
      else if (line.startsWith('-')) { file.deletions++; file.lines.push({ kind: 'remove', text: line.slice(1) }) }
      else if (line.startsWith(' ')) file.lines.push({ kind: 'context', text: line.slice(1) })
    } else if (line.startsWith('new file')) file.change = 'added'
    else if (line.startsWith('deleted file')) file.change = 'deleted'
    else if (line.startsWith('rename to ')) { file.change = 'renamed'; file.path = unquote(line.slice(10)) }
    else if (line.startsWith('+++ ') && !line.endsWith('/dev/null')) file.path = name(line.slice(4))
    else if (line.startsWith('--- ') && !line.endsWith('/dev/null') && !file.path) file.path = name(line.slice(4))
    else if (/^(Binary files|GIT binary patch)/.test(line)) file.binary = true
  }
  return files
}
