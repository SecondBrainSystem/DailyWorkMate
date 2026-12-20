/**
 * The agent board: every coding agent in a Terminal or Work tab, with one status the tabs, the board and the
 * notifications agree on. A finished turn waits for the user's review; only the user marks it done, and the next
 * turn opens it again.
 *
 * Adapted from majiayu000/fibo (MIT): crates/fibo-core/src/status.rs (status decision, needs-you tiers),
 * crates/fibo-core/src/status_group.rs (board columns), crates/fibo-app/src/workbench/sidebar_machines.rs
 * (`next_waiting`). Re-implemented in TypeScript; see ref/README.md.
 */

/** What the agent's current turn is doing, read from its conversation log, its hooks or its screen. */
export type AgentTurn = 'unknown' | 'running' | 'waiting' | 'completed' | 'interrupted' | 'error'
/**
 * waiting: asks a question or an approval. error: the turn failed. running: at work. review: a turn finished and
 * waits for the user to read it. paused: stopped half-way. done: the user accepted it. idle: nothing started yet.
 */
export type AgentStatus = 'waiting' | 'error' | 'running' | 'review' | 'paused' | 'done' | 'idle'
/** Where the status came from: the conversation log, a Claude Code hook, the screen, or the program's own report. */
export type AgentSignal = 'transcript' | 'hook' | 'screen' | 'run'
export type AgentKind = 'claude' | 'codex' | 'opencode' | 'commander'
export type BoardColumn = 'needs' | 'running' | 'done' | 'idle'

/** A Claude Code or Codex conversation, by its own ID. `home`: the config folder holding its log. */
export interface ConversationRef { agent: 'claude' | 'codex'; id: string; home?: string }

export interface AgentCard {
  /** The terminal's ID. */
  id: string
  /** T1, T2, … as used by the terminal supervisor. */
  ref: string
  name: string
  source: 'shell' | 'opencode' | 'claude' | 'codex' | 'command'
  agent: AgentKind
  directory: string
  /** The Work session shown in this terminal (Work tabs only). */
  workSession?: string
  /** The authorized folder the terminal works in, when there is one. */
  workspaceId?: string
  workspaceName?: string
  /** In a quiet workspace: shown in its own tab, but counted, sorted and announced nowhere. */
  quiet: boolean
  /** The terminal's process still runs. */
  running: boolean
  status: AgentStatus
  /** Identifies the current turn; marking done applies to this turn only. */
  turnKey: string
  /** The question, the error, or the agent's last reply (or the user's last request while it works). */
  headline: string
  signal: AgentSignal
  /** When the current status began. */
  since: number
  updatedAt: number
  conversation?: ConversationRef
  /** A command run's own card (its commander). */
  run?: string
  /** A task terminal of a command run. */
  task?: { run: string; task: string }
}

export interface BoardSettings {
  /** Desktop notifications when an agent asks, fails or finishes a turn. Off by default. */
  notifications: boolean
  /** A sound when an agent asks or fails, also without notifications. Off by default. */
  sound: boolean
  /** Workspace IDs whose agents are not counted or announced. */
  quiet: string[]
}
export const DEFAULT_BOARD_SETTINGS: BoardSettings = { notifications: false, sound: false, quiet: [] }
export const MAX_QUIET_WORKSPACES = 64

export function normalizeBoardSettings(value: unknown): BoardSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...DEFAULT_BOARD_SETTINGS, quiet: [] }
  const input = value as Record<string, unknown>
  const quiet = Array.isArray(input.quiet) ? [...new Set(input.quiet.filter((id): id is string => typeof id === 'string' && /^[\w-]{1,80}$/.test(id)))].slice(0, MAX_QUIET_WORKSPACES) : []
  return { notifications: input.notifications === true, sound: input.sound === true, quiet }
}

export interface BoardSnapshot { cards: AgentCard[]; settings: BoardSettings }
export type BoardEvent = { type: 'snapshot'; snapshot: BoardSnapshot } | { type: 'open'; id: string }
export interface AgentBoardAPI {
  snapshot: () => Promise<BoardSnapshot>
  /** Accept the current turn of an agent. */
  markDone: (id: string) => Promise<BoardSnapshot>
  /** Take back an accepted turn. */
  reopen: (id: string) => Promise<BoardSnapshot>
  setSettings: (settings: BoardSettings) => Promise<BoardSnapshot>
  /** Stop what the agent is doing: a run or a task ends, a commander's agent stops, a terminal's turn is interrupted. */
  stop: (id: string) => Promise<BoardSnapshot>
  onEvent: (listener: (event: BoardEvent) => void) => () => void
}

/** Status of a turn; `accepted`: the user marked this very turn done. */
export function decideStatus(turn: AgentTurn, accepted: boolean): AgentStatus {
  if (turn === 'waiting') return 'waiting'
  if (turn === 'running') return 'running'
  if (accepted) return 'done'
  if (turn === 'error') return 'error'
  if (turn === 'interrupted') return 'paused'
  if (turn === 'completed') return 'review'
  return 'idle'
}

/** Tiers of the "needs you" list: questions first, then failures, finished turns and stopped ones. */
export const NEEDS_ORDER: readonly AgentStatus[] = ['waiting', 'error', 'review', 'paused']
export const needsYou = (status: AgentStatus) => NEEDS_ORDER.includes(status)
/** Only these interrupt the user: they cannot go on without an answer. */
export const blocked = (status: AgentStatus) => status === 'waiting' || status === 'error'
/** Something to stop: the agent works or waits for an answer, and its process or run still runs. */
export const canStop = (card: Pick<AgentCard, 'status' | 'running'>) => card.running && (card.status === 'running' || card.status === 'waiting')
const EMPTY_INPUT = /^[│|]?\s*[>❯›]\s*(?:Try ".*"|Ask Codex to do anything|Ask a follow-up question)?\s*[│|]?$/
/** An agent's empty input box, also with its placeholder (Claude Code, Codex). */
export const isEmptyInput = (line: string) => EMPTY_INPUT.test(line.trim())
/**
 * Rows of an agent's screen that are furniture, not its words: rules and box edges, an empty input box, the hint and
 * status rows around it ("? for shortcuts", "37% context left", "f2 to view", "Worked for 9s • 12:02 AM") and tips.
 */
export function isScreenChrome(line: string): boolean {
  const text = line.trim()
  if (/^[\s─━═│┃╭╮╰╯┌┐└┘├┤┬┴┼|>❯›·•_=-]*$/.test(text) || EMPTY_INPUT.test(text)) return true
  if (/^(?:[⏵⏸▶►]+\s|[⎿└]\s+Tip:|\?\s+for shortcuts|←\s+for agents|esc to interrupt|shift\+tab to cycle|\d+% context left)/i.test(text)) return true
  return /[·•]\s*(?:\d+% context left|\?\s+for shortcuts)|\bf2 to view\b|^↑↓\s|\besc (?:dismiss|to cancel)\b|\b(?:ctrl|alt)\+\w+(?: \w)? cycle\b/i.test(text) || /^[▸✻✶✳✢*]?\s*\w+ for \d+[smh](?:\s+\d+[smh])*\s+[·•]/.test(text)
}
/** The last lines an agent wrote: everything from its empty input box down (hints, status) and furniture left out. */
export function screenTail(lines: readonly string[], count: number): string[] {
  let end = lines.length
  for (let index = lines.length - 1; index >= 0; index--) if (isEmptyInput(lines[index])) { end = index; break }
  return lines.slice(0, end).filter(line => line.trim() && !isScreenChrome(line)).slice(-count)
}
/** Marking done is refused while the agent works or waits for an answer. */
export const canMarkDone = (card: Pick<AgentCard, 'status'>) => card.status === 'review' || card.status === 'paused' || card.status === 'error' || card.status === 'idle'
/** Accepted turns stay on the board for a day. */
export const DONE_FOR = 24 * 60 * 60 * 1000

export function boardColumn(card: AgentCard, now: number): BoardColumn | undefined {
  if (card.quiet) return undefined
  if (card.status === 'done') return now - card.since < DONE_FOR ? 'done' : undefined
  if (card.status === 'running') return 'running'
  if (needsYou(card.status)) return 'needs'
  return 'idle'
}

const tier = (status: AgentStatus) => { const index = NEEDS_ORDER.indexOf(status); return index < 0 ? NEEDS_ORDER.length : index }
/** Needs: by tier, the longest waiting first. Other columns: the most recent first. */
export function sortColumn(column: BoardColumn, cards: AgentCard[]): AgentCard[] {
  return [...cards].sort(column === 'needs'
    ? (a, b) => tier(a.status) - tier(b.status) || a.since - b.since || a.ref.localeCompare(b.ref)
    : (a, b) => b.updatedAt - a.updatedAt || a.ref.localeCompare(b.ref))
}

/** The cards that need the user, in the order the board lists them; quiet workspaces are left out. */
export function needingYou(cards: AgentCard[]): AgentCard[] {
  return sortColumn('needs', cards.filter(card => !card.quiet && needsYou(card.status)))
}

/** The card after `currentId` in the needs-you order, wrapping around; the first one when none is current. */
export function nextNeedingYou(cards: AgentCard[], currentId?: string): AgentCard | undefined {
  const list = needingYou(cards)
  if (!list.length) return undefined
  const index = currentId ? list.findIndex(card => card.id === currentId) : -1
  return list[(index + 1) % list.length]
}

/** The workspace a folder belongs to: the authorized folder that contains it most closely. */
export function workspaceOf<T extends { id: string; path: string }>(directory: string, workspaces: readonly T[], separator = /[\\/]/): T | undefined {
  const key = (value: string) => {
    const parts = value.split(separator).filter(Boolean)
    // Windows paths compare without case, like the file system.
    return /^[a-z]:$/i.test(parts[0] || '') ? parts.map(part => part.toLowerCase()) : parts
  }
  const target = key(directory)
  let best: T | undefined, length = -1
  for (const workspace of workspaces) {
    const parts = key(workspace.path)
    if (parts.length > length && parts.length <= target.length && parts.every((part, index) => target[index] === part)) { best = workspace; length = parts.length }
  }
  return best
}

const AGENT_NAMES: Record<AgentKind, string> = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', commander: 'Commander' }
export const agentName = (agent: AgentKind, chinese = false) => agent === 'commander' && chinese ? '总指挥' : AGENT_NAMES[agent]

/** Desktop notification for a status the user should hear about; undefined for the others. */
export function notificationText(card: AgentCard, chinese: boolean): { title: string; body: string } | undefined {
  const name = agentName(card.agent, chinese)
  // A command run: its commander waits for a plan's approval or an answer, or hands in its report.
  const run = card.agent === 'commander' ? (card.status === 'waiting' ? (chinese ? '总指挥等你处理' : 'The commander needs you')
    : card.status === 'review' ? (chinese ? '总指挥交回了报告' : 'The commander handed in its report') : undefined) : undefined
  const title = run ? run : card.status === 'waiting' ? (chinese ? name + ' 有话问你' : name + ' needs your answer')
    : card.status === 'error' ? (chinese ? name + ' 中途报错' : name + ' ran into an error')
      : card.status === 'review' ? (chinese ? name + ' 这轮好了，请你过目' : name + ' finished a turn for you to review')
        : undefined
  if (!title) return undefined
  const detail = card.headline.replace(/\s+/g, ' ').trim()
  const place = card.workspaceName || card.name
  return { title, body: [place, detail.length > 180 ? detail.slice(0, 179) + '…' : detail].filter(Boolean).join(' · ') || card.ref }
}
