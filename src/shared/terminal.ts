import { boundedText } from './companion'
import type { AgentInput } from './companion'
import type { PaneLayout, SplitDirection, TerminalTab } from './terminalTabs'
import type { TerminalLiveInfo } from './terminalBrain'
import type { ConversationRef } from './agentBoard'
import { isCliEnvironmentId } from './cliEnvironments.ts'

/**
 * `opencode` is listed so the Terminal panel can route to a Work tab; the terminal host never runs it.
 * `shell` is any other shell found on this computer and `ssh` a saved server; `profile` says which one.
 */
export type ShellKind = 'powershell' | 'cmd' | 'wsl' | 'opencode' | 'shell' | 'ssh'
export const SHELL_KINDS: readonly ShellKind[] = ['powershell', 'cmd', 'wsl', 'opencode', 'shell', 'ssh']
export interface TerminalPreferences {
  restoreOnStartup: boolean
  /** Legacy, always false: terminals stop with the application. Kept so saved files and older callers stay valid. */
  keepRunningOnExit: boolean
  /**
   * With `restoreOnStartup`: on exit, keep the last lines of each terminal as plain text (at most SCREEN_LINES lines,
   * SCREEN_CHARS characters) and the command still running, shown dimmed when that terminal starts again. Absent: on.
   */
  restoreScreen?: boolean
  /** With `restoreOnStartup`: also reopen, right at startup, the agent conversations that were open. Off when absent. */
  resumeTasks?: boolean
}
export const DEFAULT_TERMINAL_PREFERENCES: TerminalPreferences = { restoreOnStartup: true, keepRunningOnExit: false, restoreScreen: true }
/** What a restored or reopened terminal shows from before: the last lines, saved as plain text. */
export const SCREEN_LINES = 200
export const SCREEN_CHARS = 16_000
/** Closed terminals that can be reopened during this run; kept in memory only. */
export const MAX_CLOSED_TERMINALS = 10
export interface TerminalCreateInput {
  id: string; kind: ShellKind; directory: string; cols: number; rows: number
  opencode?: Omit<AgentInput, 'prompt' | 'history'>
  /** `shell`: the shell's path as listed in `shells`; `ssh`: the saved host's ID; `wsl`: a distribution (optional). */
  profile?: string
  /** Open as a new pane next to `beside`, in that pane's tab, instead of as a new tab. */
  split?: { beside: string; direction: SplitDirection }
  /** An AI account (see cliEnvironments.ts): its variables are set for the whole terminal. Shells of this computer only. */
  account?: string
  /** With `account`: also start its program at the first prompt. */
  start?: boolean
  /** Reopen this closed terminal (an entry of `TerminalState.closed`): its shell, folder, name and last lines. */
  reopen?: string
}
/** A terminal closed during this run. Its last lines stay in the terminal host's memory, never on disk. */
export interface ClosedTerminal { id: string; kind: ShellKind; directory: string; profile?: string; name?: string; account?: string; closedAt: number; command?: string }
/** Shown with a restored or reopened terminal: when its old lines were kept, and the command that was still running. */
export interface PreviousTerminal { savedAt: number; command?: string }
export interface TerminalSession {
  id: string; kind: ShellKind; title: string; directory: string; cols: number; rows: number
  status: 'starting' | 'running' | 'exited' | 'error'; error: string; createdAt: number
  sessionId?: string; opencode?: TerminalCreateInput['opencode']
  profile?: string
  /** The AI account the terminal was opened with, or switched to. */
  account?: string
  /** False: the shell does not mark its prompts, so activity follows its output only. */
  prompts?: boolean
  /** Chosen by the user; the tab shows `title` when absent. */
  name?: string
  /** Live state from the host's headless mirror (not saved). */
  info?: TerminalLiveInfo
  /** This terminal continues one from before (restored at startup or reopened); not saved. */
  previous?: PreviousTerminal
  /** The Claude Code or Codex conversation the host found for the agent running there (not saved). */
  conversation?: ConversationRef
}
/** A choice in the new-terminal menu. The first entry of each kind has no `profile` unless the kind needs one. */
export interface TerminalShell { kind: ShellKind; available: boolean; reason: string; profile?: string; label?: string }
export interface TerminalState {
  defaultDirectory: string
  preferences: TerminalPreferences; sessions: TerminalSession[]; activeId: string
  shells: TerminalShell[]
  /** Pane layout per tab; `activeId` is the focused pane of the active tab. Absent: one pane per tab. */
  tabs?: TerminalTab[]
  /** Terminals closed during this run, newest first (at most MAX_CLOSED_TERMINALS). */
  closed?: ClosedTerminal[]
}
export interface TerminalOutput { data: string; cursor: number; reset: boolean; session: TerminalSession }
export interface TerminalManagerAPI {
  get: () => Promise<TerminalState>
  create: (input: TerminalCreateInput) => Promise<TerminalState>
  select: (id: string) => Promise<TerminalState>
  close: (id: string) => Promise<TerminalState>
  rename: (id: string, name: string) => Promise<TerminalState>
  restart: (id: string) => Promise<TerminalState>
  poll: (id: string, cursor: number) => Promise<TerminalOutput>
  write: (id: string, data: string) => Promise<void>
  resize: (id: string, cols: number, rows: number) => Promise<void>
  savePreferences: (preferences: TerminalPreferences) => Promise<TerminalState>
  /** Persist divider positions; the panes of the tab must stay the same. */
  saveLayout: (tabId: string, layout: PaneLayout) => Promise<TerminalState>
  /** Move a tab in front of another one, or to the end without `before`. */
  moveTab: (tabId: string, before?: string) => Promise<TerminalState>
  /** Switch the shell to an AI account by typing its settings at the prompt, then start the program. */
  useAccount: (id: string, account: string) => Promise<TerminalState>
  pickDirectory: () => Promise<string | null>
}
/** Where an AI account can be used: a shell of this computer that takes over the environment it is started with. */
export const takesAccount = (kind: ShellKind) => kind === 'powershell' || kind === 'cmd' || kind === 'shell'
export function terminalId(value: unknown): string {
  const id = boundedText(value, 'terminal ID', 36, true)
  if (!/^[a-f0-9-]{32,36}$/.test(id)) throw new Error('Invalid terminal ID')
  return id
}
export function validateTerminalPreferences(value: TerminalPreferences): TerminalPreferences {
  if (!value || typeof value.restoreOnStartup !== 'boolean' || typeof value.keepRunningOnExit !== 'boolean') throw new Error('Invalid terminal preferences')
  if (value.restoreScreen !== undefined && typeof value.restoreScreen !== 'boolean') throw new Error('Invalid terminal preferences')
  if (value.resumeTasks !== undefined && typeof value.resumeTasks !== 'boolean') throw new Error('Invalid terminal preferences')
  // Accept the legacy field when reading saved tabs, but never retain ordinary processes on exit.
  // Files from before `restoreScreen` existed keep the default (on).
  return { restoreOnStartup: value.restoreOnStartup, keepRunningOnExit: false, restoreScreen: value.restoreScreen !== false, ...(value.resumeTasks ? { resumeTasks: true } : {}) }
}
export function validateTerminalCreate(value: TerminalCreateInput): TerminalCreateInput {
  if (!value || !SHELL_KINDS.includes(value.kind)) throw new Error('Invalid terminal type')
  if (!Number.isInteger(value.cols) || value.cols < 2 || value.cols > 500 || !Number.isInteger(value.rows) || value.rows < 2 || value.rows > 250) throw new Error('Invalid terminal dimensions')
  const opencode = value.opencode
  if (value.kind === 'opencode' && (!opencode || !opencode.workspaceId || !opencode.model)) throw new Error('Select an authorized folder and model for OpenCode')
  if (opencode && opencode.accessScope !== undefined && !['group', 'folder'].includes(opencode.accessScope)) throw new Error('Invalid OpenCode access scope')
  const profile = value.profile === undefined ? '' : boundedText(value.profile, 'terminal profile', 4096)
  if (/[\u0000-\u001f]/.test(profile)) throw new Error('Invalid terminal profile')
  if (value.kind === 'shell' && !profile) throw new Error('Choose a shell')
  if (value.kind === 'ssh') terminalId(profile)
  // A distribution name becomes a wsl.exe argument.
  if (value.kind === 'wsl' && profile && !/^[\w][\w .()+-]{0,99}$/.test(profile)) throw new Error('Invalid WSL distribution')
  if (value.account !== undefined && !isCliEnvironmentId(value.account)) throw new Error('Invalid AI account')
  if (value.account !== undefined && !takesAccount(value.kind)) throw new Error('AI 账户只能用于这台电脑上的 PowerShell、CMD 等终端，不能用于 WSL 或远程服务器。 / AI accounts work in shells of this computer (PowerShell, CMD and others), not in WSL or on servers.')
  const split = value.split
  if (split !== undefined && (!split || (split.direction !== 'row' && split.direction !== 'column'))) throw new Error('Invalid terminal split')
  return { id: terminalId(value.id), kind: value.kind, directory: boundedText(value.directory, 'terminal directory', 4096, true), cols: value.cols, rows: value.rows,
    ...(value.kind === 'opencode' && opencode ? { opencode: {
      workspaceId: boundedText(opencode.workspaceId, 'workspace ID', 80, true), model: boundedText(opencode.model, 'model', 300, true),
      groupId: boundedText(opencode.groupId || '', 'group ID', 80), relativePath: boundedText(opencode.relativePath || '', 'relative path', 4096),
      accessScope: opencode.accessScope || 'group', sessionId: boundedText(opencode.sessionId || '', 'OpenCode session ID', 140),
    } } : {}),
    ...(profile && ['shell', 'ssh', 'wsl'].includes(value.kind) ? { profile } : {}),
    ...(split ? { split: { beside: terminalId(split.beside), direction: split.direction } } : {}),
    ...(value.account ? { account: value.account, ...(value.start === true ? { start: true } : {}) } : {}),
    ...(value.reopen !== undefined ? { reopen: terminalId(value.reopen) } : {}) }
}
