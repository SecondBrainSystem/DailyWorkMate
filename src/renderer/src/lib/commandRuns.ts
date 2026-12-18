import type { ActivityState } from './terminalActivity.ts'
import { taskSettled, type AgentAccount, type AgentChoice, type AgentEntry, type AgentKind, type AgentProgram, type CommandRunSummary, type CommandTask } from '../../../shared/orchestration.ts'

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
  return { kind: item.kind, account: item.kind === 'builtin' || item.account === 'app' ? 'app' : 'own', model: typeof item.model === 'string' ? item.model.slice(0, 300) : '' }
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
/** A first setup from what is installed: Claude Code commands, Codex and one model of the application work. */
export function defaultAgents(programs: AgentProgram[], models: string[], names: { builtin: string }): Omit<CommandDraft, 'goal' | 'workspaceIds'> {
  const has = (kind: AgentKind) => programs.some(program => program.kind === kind && program.available)
  const own = (kind: AgentKind): AgentChoice => ({ kind, account: 'own', model: '' }), app: AgentChoice = { kind: 'builtin', account: 'app', model: models[0] || '' }
  const commander = has('claude') ? own('claude') : has('codex') ? own('codex') : app
  const workers: WorkerDraft[] = []
  if (has('codex')) workers.push({ ...own('codex'), key: draftKey(), name: AGENT_NAMES.codex, note: '' })
  else if (has('claude')) workers.push({ ...own('claude'), key: draftKey(), name: AGENT_NAMES.claude, note: '' })
  if (models.length || !workers.length) workers.push({ ...app, key: draftKey(), name: names.builtin, note: '' })
  return { commander, workers, concurrency: 2, autoStart: false }
}
/** Why an agent cannot be used as set up, as a translation key. */
export function choiceProblem(value: AgentChoice, programs: AgentProgram[]): '' | 'missing' | 'model' {
  if (value.kind !== 'builtin' && !programs.some(program => program.kind === value.kind && program.available)) return 'missing'
  return (value.kind === 'builtin' || value.account === 'app') && !value.model.trim() ? 'model' : ''
}
export const switchKind = (value: AgentChoice, kind: AgentKind, models: string[]): AgentChoice => {
  const account: AgentAccount = kind === 'builtin' ? 'app' : 'own'
  return { kind, account, model: account === 'app' ? models.includes(value.model) ? value.model : models[0] || '' : '' }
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
