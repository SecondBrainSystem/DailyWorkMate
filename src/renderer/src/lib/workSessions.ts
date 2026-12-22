import { useCallback, useEffect, useMemo, useState } from 'react'
import type { AgentEngine, CompanionSnapshot } from '../../../shared/companion'
import { readCommanderRoster as readRoster, type CommanderProfileInput } from '../../../shared/commander.ts'
import { environmentOf, readAccount, type AgentAccount } from '../../../shared/orchestration.ts'
import { moveBefore } from '../../../shared/terminalTabs.ts'
import type { ChatConversation } from './chatHistory.ts'
import { conversationLocation, groupWorkspaces, normalizeRelativePath, type WorkspaceAccessScope } from './companionGroups.ts'

/**
 * Where a Work session runs. Fixed for OpenCode and the built-in agent (another folder is another session); a
 * Claude Code, Codex or commander tab may be moved to other folders (`moveSession`).
 */
export interface WorkScope { workspaceId: string; groupId: string; accessScope: WorkspaceAccessScope; relativePath: string }
/** `builtin`: the built-in agent of this app, talked to in a panel of its own (no terminal). */
export type WorkEngine = AgentEngine | 'builtin'
/** The program of a session that is not OpenCode, and its sign-in: its own, a model of this app, or the global local model. */
export interface WorkProgram { kind: 'claude' | 'codex' | 'builtin'; account: AgentAccount
  /** A launch environment of the user's, on the program's own sign-in (see cliEnvironments.ts). */
  environment?: string }
export function readWorkProgram(value: unknown): WorkProgram | undefined {
  const item = value as Record<string, unknown> | null
  if (!item || typeof item !== 'object' || !['claude', 'codex', 'builtin'].includes(item.kind as string)) return undefined
  const kind = item.kind as WorkProgram['kind'], account = readAccount(kind, item.account)
  return { kind, account, ...environmentOf(kind, account, item.environment) }
}
export interface WorkSession extends WorkScope {
  title?: string
  id: string
  model: string
  /** Absent for OpenCode v2 sessions saved before Claude Code was offered. `claude`: Claude Code or Codex in a terminal. */
  engine?: WorkEngine
  /**
   * Claude Code, Codex or the built-in agent, and its sign-in (absent: Claude Code on `model`, as before the other
   * programs and sign-ins were offered).
   */
  program?: WorkProgram
  /** Native OpenCode or Claude Code session; empty until the first connection creates it. */
  sessionId: string
  createdAt: number
  usedAt: number
  /** An old Work conversation whose text history seeds this session's first connection. */
  importFrom?: string
  /** A commander's tab: its run, or the form for a new one while `runId` is empty. The scope fields are unused. */
  command?: true
  runId?: string
  /** A commander (Claude Code or Codex that starts other agents, see `program`): the agents the user set up for it. */
  commander?: { workers: CommanderProfileInput[] }
  /** Moved to other folders and not connected there yet: its saved conversation goes on in the new folders. */
  moved?: true
}

export interface WorkSessionsState {
  open: WorkSession[]
  activeId: string
  /** Closed sessions that can be reopened, newest first. */
  recent: WorkSession[]
  /** Model and scope offered for the next new session. */
  model: string
  lastScope?: WorkScope
}

const STORAGE_KEY = 'dailyworkmate.companion.workSessions.v2'
const LEGACY_TABS_KEY = 'dailyworkmate.companion.workTabs.v1'
export const MAX_OPEN_WORK_SESSIONS = 8
const MAX_RECENT = 30

const text = (value: unknown, limit: number) => typeof value === 'string' && value.length <= limit ? value : undefined
function readScope(value: unknown): WorkScope | undefined {
  if (!value || typeof value !== 'object') return undefined
  const item = value as Record<string, unknown>
  const workspaceId = text(item.workspaceId, 80), groupId = text(item.groupId, 80) ?? '', relativePath = text(item.relativePath, 4096) ?? ''
  const accessScope = item.accessScope === 'folder' ? 'folder' : item.accessScope === 'group' ? 'group' : undefined
  if (!workspaceId || !accessScope) return undefined
  return { workspaceId, groupId, accessScope, relativePath: accessScope === 'folder' ? normalizeRelativePath(relativePath) : '' }
}
const NO_SCOPE: WorkScope = { workspaceId: '', groupId: '', accessScope: 'group', relativePath: '' }
/** A saved session, or undefined when it is damaged; older commanders kept their program as `lead`. */
export function readSession(value: unknown): WorkSession | undefined {
  const raw = value as Record<string, unknown> | null
  if (raw && typeof raw === 'object' && raw.command === true) {
    const id = text(raw.id, 80), runId = text(raw.runId, 80) ?? ''
    if (!id || !Number.isFinite(raw.createdAt) || !Number.isFinite(raw.usedAt)) return undefined
    return { ...NO_SCOPE, id, model: '', sessionId: '', command: true, runId, ...(text(raw.title, 120) ? { title: text(raw.title, 120) } : {}), createdAt: Number(raw.createdAt), usedAt: Number(raw.usedAt) }
  }
  const scope = readScope(value)
  if (!scope) return undefined
  const item = value as Record<string, unknown>
  const id = text(item.id, 80), model = text(item.model, 300) ?? '', sessionId = text(item.sessionId, 140) ?? ''
  if (!id || !Number.isFinite(item.createdAt) || !Number.isFinite(item.usedAt)) return undefined
  const importFrom = text(item.importFrom, 80)
  const engine = item.engine === 'claude' || item.engine === 'builtin' ? item.engine : undefined
  const saved = engine === 'claude' && item.commander && typeof item.commander === 'object' ? item.commander as Record<string, unknown> : undefined
  // A commander's program was once kept as its "lead".
  const program = readWorkProgram(item.program ?? saved?.lead)
  const fits = !!program && (engine === 'builtin' ? program.kind === 'builtin' : program.kind !== 'builtin')
  if (engine === 'builtin' && !fits) return undefined
  const commander = saved ? { workers: readRoster(saved.workers) } : undefined
  return { ...scope, id, model, sessionId, ...(engine ? { engine } : {}), ...(engine && fits ? { program } : {}), ...(commander ? { commander } : {}), ...(text(item.title, 120) ? { title: text(item.title, 120) } : {}), createdAt: Number(item.createdAt), usedAt: Number(item.usedAt), ...(importFrom ? { importFrom } : {}),
    ...(engine === 'claude' && item.moved === true && sessionId ? { moved: true as const } : {}) }
}
function readState(value: unknown): WorkSessionsState | null {
  if (!value || typeof value !== 'object') return null
  const item = value as Record<string, unknown>
  const list = (entries: unknown, limit: number) => Array.isArray(entries) ? entries.map(readSession).filter((entry): entry is WorkSession => !!entry).slice(0, limit) : []
  const open = list(item.open, MAX_OPEN_WORK_SESSIONS)
  const activeId = open.some(session => session.id === item.activeId) ? item.activeId as string : open[0]?.id || ''
  return { open, activeId, recent: list(item.recent, MAX_RECENT), model: text(item.model, 300) ?? '', lastScope: readScope(item.lastScope) }
}
function loadState(): WorkSessionsState | null {
  try { return readState(JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null')) }
  catch { return null }
}
function saveState(state: WorkSessionsState) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)) }
  catch (error) { console.error('[Companion] Save work sessions:', error) }
}

/** Claude Code, Codex and commander tabs can move to other folders; OpenCode, the built-in agent and run tabs cannot. */
export const canMoveSession = (session: WorkSession) => !session.command && session.engine === 'claude'
/** The session in other folders: a new scope, the conversation kept (see `moved`). Unchanged when it cannot move. */
export function moveSession(session: WorkSession, scope: WorkScope, now = Date.now()): WorkSession {
  if (!canMoveSession(session) || sameScope(session, scope)) return session
  const { moved: _moved, ...rest } = session
  return { ...rest, workspaceId: scope.workspaceId, groupId: scope.groupId, accessScope: scope.accessScope,
    relativePath: scope.accessScope === 'folder' ? normalizeRelativePath(scope.relativePath) : '', usedAt: now, ...(session.sessionId ? { moved: true as const } : {}) }
}
export const sameScope = (a: WorkScope, b: WorkScope) => a.workspaceId === b.workspaceId && a.groupId === b.groupId && a.accessScope === b.accessScope && a.relativePath === b.relativePath
const remember = (session: WorkSession, recent: WorkSession[]) => [session, ...recent.filter(item => item.id !== session.id && (!session.sessionId || item.sessionId !== session.sessionId))].slice(0, MAX_RECENT)

/**
 * Bring sessions from the previous Work design along: each old Work conversation and each
 * remembered extra tab becomes a reopenable session; the most recent one opens.
 */
export function migrateWorkSessions(conversations: ChatConversation[], fallbackModel: string, legacyTabs = readLegacyTabs(), now = Date.now()): WorkSessionsState {
  const sessions: WorkSession[] = []
  for (const entry of conversations) {
    if (!entry.promptId.startsWith('agent')) continue
    const location = conversationLocation(entry.promptId)
    const sessionId = entry.agentSessionId?.startsWith('v2:') && !/^v2:ses_/.test(entry.agentSessionId) ? entry.agentSessionId : ''
    const importFrom = !sessionId && entry.messages.some(message => message.content.trim()) ? entry.conversationId : undefined
    const workspaceId = entry.agentWorkspaceId || location.workspaceId
    if (!workspaceId || (!sessionId && !importFrom)) continue
    const accessScope = entry.agentAccessScope ?? location.accessScope
    sessions.push({ id: crypto.randomUUID(), workspaceId, groupId: location.groupId, accessScope,
      relativePath: accessScope === 'folder' ? normalizeRelativePath(entry.agentRelativePath ?? location.relativePath) : '',
      model: entry.model || fallbackModel, sessionId, createdAt: entry.createdAt, usedAt: entry.savedAt, ...(importFrom ? { importFrom } : {}) })
  }
  for (const [scope, tabs] of Object.entries(legacyTabs)) {
    const location = conversationLocation(scope)
    if (!location.workspaceId && location.groupId) {
      const owner = conversations.find(entry => entry.promptId === scope && entry.agentWorkspaceId)
      location.workspaceId = owner?.agentWorkspaceId || ''
    }
    if (!location.workspaceId) continue
    // Extra tabs kept no timestamp; list them just after their scope's own conversation.
    const owner = conversations.find(entry => entry.promptId === scope)
    for (const tab of tabs) if (tab.sessionId) sessions.push({ ...location, id: crypto.randomUUID(), model: owner?.model || fallbackModel, sessionId: tab.sessionId, createdAt: owner?.createdAt ?? now, usedAt: (owner?.savedAt ?? 1) - 1 })
  }
  const ordered = sessions.sort((a, b) => b.usedAt - a.usedAt).filter((session, index, all) => !session.sessionId || all.findIndex(other => other.sessionId === session.sessionId) === index)
  const [latest, ...rest] = ordered
  return { open: latest ? [latest] : [], activeId: latest?.id || '', recent: rest.slice(0, MAX_RECENT), model: latest?.model || fallbackModel, lastScope: latest && { workspaceId: latest.workspaceId, groupId: latest.groupId, accessScope: latest.accessScope, relativePath: latest.relativePath } }
}
function readLegacyTabs(): Record<string, Array<{ sessionId: string }>> {
  try {
    const saved = JSON.parse(localStorage.getItem(LEGACY_TABS_KEY) || '{}') as Record<string, unknown>
    return Object.fromEntries(Object.entries(saved).filter(([, tabs]) => Array.isArray(tabs)).map(([scope, tabs]) => [scope,
      (tabs as unknown[]).filter((tab): tab is { sessionId: string } => typeof (tab as { sessionId?: unknown })?.sessionId === 'string')]))
  } catch { return {} }
}

export type WorkAccess = 'edit' | 'read' | 'mixed'
export interface WorkScopeInfo {
  /** Folder or group name, with the subfolder when narrowed. */
  name: string
  paths: string[]
  access: WorkAccess
  /** Shell commands: asked for approval, or unavailable in read-only and narrowed scopes. */
  commands: boolean
  /** The folder (or group) is no longer authorized; the session cannot reconnect. */
  missing: boolean
  /** A folder on an SSH server. */
  remote?: true
}
/** Mirrors the main process: what a session in this scope may read, edit and run. */
export function describeWorkScope(snapshot: Pick<CompanionSnapshot, 'workspaces' | 'groups' | 'remoteWorkspaces'> | null, scope: WorkScope): WorkScopeInfo {
  const folder = snapshot?.workspaces.find(item => item.id === scope.workspaceId)
  // A folder on a server opens on its own (Claude Code reaches it through the app's tools over SSH).
  const remote = folder ? undefined : snapshot?.remoteWorkspaces?.find(item => item.id === scope.workspaceId)
  if (remote) {
    const sub = scope.accessScope === 'folder' ? normalizeRelativePath(scope.relativePath) : ''
    return { name: remote.name + (sub ? ' / ' + sub : ''), paths: [remote.path.replace(/\/+$/, '') + (sub ? '/' + sub : '')], access: remote.writable ? 'edit' : 'read',
      commands: remote.writable && !sub, missing: !!scope.groupId && scope.accessScope === 'group', remote: true }
  }
  if (scope.groupId && scope.accessScope === 'group') {
    const group = snapshot?.groups.find(item => item.id === scope.groupId)
    const members = snapshot && group ? groupWorkspaces(snapshot, group.id) : []
    // Its folders on servers are part of it too: they are read through the app's tools.
    const servers = group ? (snapshot?.remoteWorkspaces || []).filter(item => group.workspaceIds.includes(item.id)) : []
    const all = [...members, ...servers], writable = all.filter(item => item.writable).length
    return { name: group?.name || scope.groupId, paths: [...members.map(item => item.path), ...servers.map(item => 'SSH ' + item.name + ': ' + item.path)], access: writable === all.length && writable ? 'edit' : writable ? 'mixed' : 'read',
      commands: !!folder?.writable, missing: !group || !folder || !members.some(item => item.id === folder.id) }
  }
  const sub = scope.accessScope === 'folder' ? normalizeRelativePath(scope.relativePath) : ''
  return { name: (folder?.name || scope.workspaceId) + (sub ? ' / ' + sub : ''), paths: folder ? [folder.path + (sub ? '/' + sub : '')] : [],
    access: folder?.writable ? 'edit' : 'read', commands: !!folder?.writable && scope.accessScope !== 'folder',
    missing: !folder || (!!scope.groupId && !snapshot?.groups.some(group => group.id === scope.groupId && group.workspaceIds.includes(folder.id))) }
}

/**
 * Open Work tabs, closed sessions to reopen, and the defaults for the next one. Persisted per device.
 * The first run migrates old Work conversations once `ready` (their settings are loaded).
 */
export function useWorkSessions(fallbackModel: string, loadLegacy: () => Promise<ChatConversation[]>, ready = true) {
  const [state, setState] = useState<WorkSessionsState | null>(loadState)
  useEffect(() => {
    if (state || !ready) return
    let cancelled = false
    void loadLegacy().catch(error => { console.error('[Companion] Read old work conversations:', error); return [] })
      .then(conversations => { if (!cancelled) setState(current => current || migrateWorkSessions(conversations, fallbackModel)) })
    return () => { cancelled = true }
  }, [ready])
  useEffect(() => { if (state) saveState(state) }, [state])
  const update = useCallback((change: (current: WorkSessionsState) => WorkSessionsState) => setState(current => current ? change(current) : current), [])
  const active = state?.open.find(session => session.id === state.activeId)
  const actions = useMemo(() => ({
    /** Opens a new session in `scope`; false when the tab limit is reached. */
    create(scope: WorkScope, model: string, engine: WorkEngine = 'opencode', commander?: CommanderProfileInput[], program?: WorkProgram): boolean {
      if (!state || state.open.length >= MAX_OPEN_WORK_SESSIONS) return false
      const now = Date.now()
      const kind: WorkEngine = commander ? 'claude' : engine
      const session: WorkSession = { ...scope, id: crypto.randomUUID(), model, sessionId: '', createdAt: now, usedAt: now, ...(kind !== 'opencode' ? { engine: kind } : {}),
        ...(kind !== 'opencode' && program ? { program } : {}), ...(commander ? { commander: { workers: commander } } : {}) }
      // A program's own model name or none is no model of this app to offer next time.
      const offered = !program || program.account === 'app' ? model : state.model
      update(current => ({ ...current, open: [...current.open, session], activeId: session.id, model: offered, lastScope: { ...scope } }))
      return true
    },
    /** Opens the tab of a command run, or the form for a new run (`runId` ''); false when the tab limit is reached. */
    openRun(runId: string, title = ''): boolean {
      if (!state) return false
      const already = runId ? state.open.find(session => session.command && session.runId === runId) : undefined
      if (already) { update(current => ({ ...current, activeId: already.id })); return true }
      if (state.open.length >= MAX_OPEN_WORK_SESSIONS) return false
      const now = Date.now()
      const session: WorkSession = { ...NO_SCOPE, id: crypto.randomUUID(), model: '', sessionId: '', command: true, runId, ...(title ? { title: title.slice(0, 120) } : {}), createdAt: now, usedAt: now }
      update(current => ({ ...current, open: [...current.open, session], activeId: session.id }))
      return true
    },
    /** The form of a tab started its run. */
    runStarted(id: string, runId: string) {
      update(current => ({ ...current, open: current.open.map(session => session.id === id && session.command ? { ...session, runId, usedAt: Date.now() } : session) }))
    },
    /** A commander's agents changed. */
    setRoster(id: string, workers: CommanderProfileInput[]) {
      update(current => ({ ...current, open: current.open.map(session => session.id === id && session.commander ? { ...session, commander: { ...session.commander, workers } } : session) }))
    },
    /** Moves a Claude Code, Codex or commander tab to other folders; its terminal restarts there (see OpenCodeTerminal). */
    move(id: string, scope: WorkScope) {
      update(current => ({ ...current, open: current.open.map(session => session.id === id ? moveSession(session, scope) : session) }))
    },
    /** The order of the tabs, as the user dragged them: `id` in front of `before`, or last without one. */
    reorder(id: string, before?: string) { update(current => { const open = moveBefore(current.open, id, before); return open === current.open ? current : { ...current, open } }) },
    rename(id: string, title: string) { update(current => ({ ...current, open: current.open.map(session => session.id === id ? { ...session, title: title.trim().slice(0, 120) } : session) })) },
    activate(id: string) { update(current => current.open.some(session => session.id === id) ? { ...current, activeId: id } : current) },
    /** Closing disconnects the tab; a session that ever connected stays reopenable. A run goes on without its tab. */
    close(id: string) {
      update(current => {
        const index = current.open.findIndex(session => session.id === id)
        if (index < 0) return current
        const session = { ...current.open[index], usedAt: Date.now() }
        const open = current.open.filter(item => item.id !== id)
        const activeId = current.activeId === id ? (open[Math.min(index, open.length - 1)]?.id || '') : current.activeId
        return { ...current, open, activeId, recent: !session.command && (session.sessionId || session.importFrom) ? remember(session, current.recent) : current.recent }
      })
    },
    /** Reopens a closed session (or shows it if it is already open); false when the tab limit is reached. */
    reopen(id: string): boolean {
      if (!state) return false
      const session = state.recent.find(item => item.id === id)
      if (!session) return false
      const already = state.open.find(item => !!session.sessionId && item.sessionId === session.sessionId)
      if (!already && state.open.length >= MAX_OPEN_WORK_SESSIONS) return false
      update(current => already ? { ...current, activeId: already.id, recent: current.recent.filter(item => item.id !== id) }
        : { ...current, open: [...current.open, { ...session, usedAt: Date.now() }], activeId: session.id, recent: current.recent.filter(item => item.id !== id) })
      return true
    },
    forget(id: string) { update(current => ({ ...current, recent: current.recent.filter(item => item.id !== id) })) },
    /** Records the native session once connected; the old text history is then no longer needed. */
    connected(id: string, sessionId: string) {
      update(current => ({ ...current, open: current.open.map(session => {
        if (session.id !== id || (session.sessionId === sessionId && !session.importFrom && !session.moved)) return session
        const { moved: _moved, ...rest } = session
        return { ...rest, sessionId, importFrom: undefined, usedAt: Date.now() }
      }) }))
    },
    /** Changes one session's model, or the default for new sessions when no session is given. */
    setModel(model: string, id?: string) {
      update(current => ({ ...current, model, open: id ? current.open.map(session => session.id === id && !session.command ? { ...session, model } : session) : current.open }))
    },
  }), [state, update])
  return { ready: !!state, open: state?.open || [], recent: state?.recent || [], active, model: state?.model || fallbackModel, lastScope: state?.lastScope, ...actions }
}
export type WorkSessions = ReturnType<typeof useWorkSessions>
