import type { ActivityState } from './terminalActivity'
import type { ScreenProgram, WaitingFor } from './agentScreenRules'
import type { TerminalKey } from './terminalKeys'
import type { ConversationRef } from './agentBoard'

export type { WaitingFor }
export type TerminalProgram = ScreenProgram
export type TerminalSourceKind = 'shell' | 'opencode' | 'claude' | 'codex'
/** A terminal that works on a task of a command run. */
export interface TerminalTaskLink { run: string; task: string }
export interface TerminalCommandRecord { text: string; startedAt: number; endedAt?: number; source: 'user' | 'brain' }

/** What a headless mirror knows about the program in a terminal. */
export interface TerminalLiveInfo {
  activity: ActivityState; activityAt: number; program: TerminalProgram; title: string
  altScreen: boolean; bracketedPaste: boolean; applicationCursor: boolean; atPrompt: boolean
  waitingFor?: WaitingFor; lastCommand?: TerminalCommandRecord
  lastOutputAt: number; lastUserInputAt: number
  /** Last non-empty rendered lines (at most three). */
  tail: string[]
}
export interface TerminalInfo extends TerminalLiveInfo {
  id: string
  /** Short stable reference for this application run: T1, T2, … */
  ref: string
  name: string; source: TerminalSourceKind; kind: string; directory: string
  status: 'starting' | 'running' | 'exited' | 'error'
  /** The Claude Code or Codex conversation running there, when known. */
  conversation?: ConversationRef
  /** The Work session a Work tab shows. */
  workSession?: string
  /** The command run task this terminal works on. */
  task?: TerminalTaskLink
}
export type TerminalReadMode = 'new' | 'screen' | 'tail'
export interface TerminalReadResult { text: string; lines: number; truncated: boolean; dropped: boolean }

export type BrainAccessMode = 'read' | 'confirm' | 'auto'
export type BrainFollowMode = 'off' | 'notify' | 'auto'
export interface TerminalAccessSettings {
  enabled: boolean
  /** `all` also covers terminals opened later. */
  scope: 'all' | string[]
  mode: BrainAccessMode
  /** Terminals whose results are reported to the chat. */
  watch: string[]
  follow: BrainFollowMode
  /** Automatic follow-up turns per hour. */
  budget: number
}
export const DEFAULT_TERMINAL_ACCESS: TerminalAccessSettings = { enabled: false, scope: 'all', mode: 'confirm', watch: [], follow: 'notify', budget: 10 }
export const MAX_FOLLOW_BUDGET = 50

export function normalizeTerminalAccess(value: unknown): TerminalAccessSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return DEFAULT_TERMINAL_ACCESS
  const input = value as Record<string, unknown>
  const ids = (list: unknown) => Array.isArray(list) ? [...new Set(list.filter((id): id is string => typeof id === 'string' && /^[a-f0-9-]{32,36}$/.test(id)))].slice(0, 32) : []
  const budget = Number(input.budget)
  return {
    enabled: input.enabled === true,
    scope: input.scope === 'all' ? 'all' : ids(input.scope),
    mode: input.mode === 'read' || input.mode === 'auto' ? input.mode : 'confirm',
    watch: ids(input.watch),
    follow: input.follow === 'off' || input.follow === 'auto' ? input.follow : 'notify',
    budget: Number.isInteger(budget) && budget >= 0 && budget <= MAX_FOLLOW_BUDGET ? budget : DEFAULT_TERMINAL_ACCESS.budget,
  }
}

export type BrainToolName = 'list_terminals' | 'read_terminal' | 'send_to_terminal' | 'send_keys' | 'wait_for_terminal'
export type BrainRisk = 'dangerous' | 'agent-approval' | 'password' | 'command-running' | 'user-typing' | 'not-running'
export interface BrainApprovalRequest {
  id: string; grantId: string; conversationId: string; toolCallId: string; createdAt: number
  terminal: Pick<TerminalInfo, 'id' | 'ref' | 'name' | 'program' | 'activity' | 'waitingFor'>
  kind: 'text' | 'keys'; text: string; keys?: TerminalKey[]; submit: boolean
  risks: BrainRisk[]
  /** Matched dangerous patterns, shown to the user. */
  reasons: string[]
}
export interface BrainApprovalDecision {
  decision: 'once' | 'always' | 'reject'
  /** Edited text to send instead of the proposal (text sends only). */
  text?: string
  /** Returned to the model when rejecting. */
  note?: string
}
export interface BrainGrantInput { conversationId: string; scope: 'all' | string[]; mode: BrainAccessMode }
export type SupervisorEvent =
  | { type: 'terminals'; terminals: TerminalInfo[] }
  | { type: 'activity'; seq: number; at: number; terminal: TerminalInfo; previous: TerminalInfo['activity'] }
  | { type: 'approval'; request: BrainApprovalRequest }
  | { type: 'approval-closed'; id: string }
  | { type: 'input'; id: string; at: number }
export interface SupervisorAPI {
  list: () => Promise<TerminalInfo[]>
  grant: (input: BrainGrantInput) => Promise<string>
  revoke: (grantId: string) => Promise<void>
  call: (grantId: string, name: BrainToolName, args: unknown, toolCallId: string) => Promise<unknown>
  /** Stop a running call (a wait, or a send awaiting approval). */
  cancel: (toolCallId: string) => Promise<void>
  approve: (approvalId: string, decision: BrainApprovalDecision) => Promise<void>
  pending: () => Promise<BrainApprovalRequest[]>
  notify: (title: string, body: string) => Promise<void>
  onEvent: (listener: (event: SupervisorEvent) => void) => () => void
}

export const READ_LINES_DEFAULT = 80
export const READ_LINES_MAX = 400
export const READ_CHARS_MAX = 12000
export const SEND_TEXT_MAX = 4000
export const WAIT_SECONDS_MAX = 600

const terminalParam = { type: 'string', description: 'Terminal reference such as "T2", or its name' }
/** JSON schemas shared by the renderer tool definitions and the main-process validation. */
export const BRAIN_TOOLS: Record<BrainToolName, { description: string; parameters: Record<string, unknown> }> = {
  list_terminals: {
    description: 'List the terminals the user shared: reference, name, program, folder, process status, activity (working / done / waiting / error / idle), what it waits for, its last command and last lines.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  read_terminal: {
    description: 'Read a terminal as plain text. mode "new" (default) returns what appeared since you last read it, "screen" the visible screen (use for full-screen programs), "tail" the last lines.',
    parameters: { type: 'object', properties: {
      terminal: terminalParam,
      mode: { type: 'string', enum: ['new', 'screen', 'tail'] },
      lines: { type: 'integer', minimum: 1, maximum: READ_LINES_MAX, description: 'Most lines to return (default ' + READ_LINES_DEFAULT + ')' },
    }, required: ['terminal'], additionalProperties: false },
  },
  send_to_terminal: {
    description: 'Type text into a terminal: a command for a shell, or an instruction for a coding agent (Codex, Claude Code, OpenCode) running there. With submit (default true) it is entered. The user may have to approve it first. Returns whether the program started working and its new output.',
    parameters: { type: 'object', properties: {
      terminal: terminalParam,
      text: { type: 'string', minLength: 1, maxLength: SEND_TEXT_MAX },
      submit: { type: 'boolean' },
      wait_seconds: { type: 'integer', minimum: 0, maximum: 120, description: 'Seconds to collect output after sending (default 5)' },
    }, required: ['terminal', 'text'], additionalProperties: false },
  },
  send_keys: {
    description: 'Press keys in a terminal, e.g. ["ctrl+c"] to interrupt, ["escape"], arrows, or a single menu answer. Never use it to answer an agent permission prompt or a password prompt unless the user told you to.',
    parameters: { type: 'object', properties: {
      terminal: terminalParam,
      keys: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'string', enum: ['enter', 'escape', 'tab', 'backspace', 'space', 'up', 'down', 'left', 'right', 'ctrl+c', 'ctrl+d', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'y', 'n'] } },
    }, required: ['terminal', 'keys'], additionalProperties: false },
  },
  wait_for_terminal: {
    description: 'Wait until terminals stop working (finish, fail, or wait for the user), then return their state and last lines. Use instead of reading repeatedly.',
    parameters: { type: 'object', properties: {
      terminals: { type: 'array', minItems: 1, maxItems: 8, items: terminalParam },
      until: { type: 'string', enum: ['any', 'all'] },
      timeout_seconds: { type: 'integer', minimum: 5, maximum: WAIT_SECONDS_MAX, description: 'Default 120' },
    }, required: ['terminals'], additionalProperties: false },
  },
}
