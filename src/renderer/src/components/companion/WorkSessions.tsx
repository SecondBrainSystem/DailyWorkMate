import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronLeft, Folder, FolderCog, FolderOpen, FolderPen, FolderPlus, History, Pencil, Layers, ListChecks, LoaderCircle, Network, Play, Plus, Terminal as TerminalIcon, Trash2, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirmation-provider'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { TerminalPhase } from './OpenCodeTerminal'
import { ActivityMark } from './ActivityMark'
import { ScrollableSessionTabs } from './ScrollableSessionTabs'
import { combineActivity, type ActivityState } from '@/lib/terminalActivity'
import { markRevealed } from '@/lib/revealMark'
// xterm loads with the first Work tab, not with the assistant page.
const OpenCodeTerminal = lazy(() => import('./OpenCodeTerminal').then(module => ({ default: module.OpenCodeTerminal })))
const RunTab = lazy(() => import('./command/RunTab').then(module => ({ default: module.RunTab })))
const CommanderTab = lazy(() => import('./commander/CommanderTab').then(module => ({ default: module.CommanderTab })))
import { CommanderRoster } from './commander/CommanderRoster'
import { AgentFields } from './command/RunForm'
import { GlobalModelStatus } from './command/GlobalModelStatus'
import { choiceProblem, readLeadPreference, readRosterPreference, saveLeadPreference, saveRosterPreference, switchKind, toRoster, usesGlobalModel, type RosterDraft } from '@/lib/commandRuns'
import type { CommanderProfileInput } from '@shared/commander'
import type { AgentChoice, AgentKind, AgentProgram } from '@shared/orchestration'
import type { CommandRunsModel } from '@/hooks/useCommandRuns'
import type { RunStatus } from '@shared/orchestration'
import type { CompanionCopy } from './copy'
import { useIsChinese } from '@/hooks/useIsChinese'
import { useSshStore } from '@/stores/sshStore'
import { folderLabel } from '@/lib/folderLabel'
import { canMoveSession, describeWorkScope, MAX_OPEN_WORK_SESSIONS, sameScope, type WorkAccess, type WorkEngine, type WorkProgram, type WorkScope, type WorkSession, type WorkSessions as WorkSessionsModel } from '@/lib/workSessions'
import type { CompanionSnapshot, TerminalInput, WorkspaceEntry } from '@shared/companion'
import { isOpenCodeFreeModel } from '@shared/freeModels'
import { DirectAgentPanel } from './DirectAgentPanel'
import { useCliEnvironments } from '@/stores/cliEnvironmentStore'
import { ModelOptions } from './ModelOptions'

type History = TerminalInput['history']
const accessText = (copy: CompanionCopy, access: WorkAccess) => access === 'edit' ? copy.accessEdit : access === 'mixed' ? copy.accessMixed : copy.accessRead
/** A tab's program and sign-in: none for OpenCode; Claude Code on the tab's model for tabs saved before programs could be chosen. */
const programOf = (session: WorkSession): WorkProgram | undefined => session.engine === 'builtin' ? session.program : session.engine === 'claude' ? session.program ?? { kind: 'claude', account: 'app' } : undefined
const PROGRAM_NAMES = { claude: 'Claude Code', codex: 'Codex' } as const
const programName = (session: WorkSession, builtin: string) => { const program = programOf(session); return !program ? 'OpenCode' : program.kind === 'builtin' ? builtin : PROGRAM_NAMES[program.kind] }
/** The tab's model is one of this app unless the program uses its own account or the global routing. */
const appModel = (session: WorkSession) => (programOf(session)?.account ?? 'app') === 'app'
/** Claude Code cannot limit edits per folder, so a partly editable group runs read only. */
const sessionAccess = (session: WorkSession, access: WorkAccess): WorkAccess => session.engine === 'claude' && access === 'mixed' ? 'read' : access
/** A command tab's mark: a plan to approve waits for the user, a finished run is done. */
const RUN_MARKS: Record<RunStatus, ActivityState> = { planning: 'working', working: 'working', approval: 'waiting', waiting: 'idle', done: 'done', stopped: 'idle' }

/**
 * Work sessions: each tab is one native OpenCode session bound to one folder scope, shown on the tab.
 * Tabs open from "New session" (or a folder in Folder access), close with ×, and closed sessions stay
 * reopenable under "Recent sessions". A tab connects the first time it is shown and then stays
 * connected (also while the Chat view is open) until it is closed. Tabs that were open when the app
 * started wait for "Resume session" instead: only looking at Work starts no agent and checks no model.
 */
export function WorkSessions({ work, snapshot, copy, visible, screenReaderMode, prepare, loadHistory, onFolders, onAddFolder, onError, models, onActivity, agentStates, runs, runModels, runFocus, commanderFocus, reveal }: {
  work: WorkSessionsModel
  /** An agent of a commander tab the agent board asked to show. */
  commanderFocus?: { session: string; worker: string; nonce: number }
  /** Command runs: a commander's tab shows one, "Recent sessions" lists the others. */
  runs?: CommandRunsModel
  /** The models a run's agents may use (the free pools are for one agent at a time). */
  runModels?: string[]
  /** A task of a run the agent board asked to show. */
  runFocus?: { run: string; task: string; nonce: number }
  /** The agent board opened the active tab: mark it and put the caret in its terminal. A new number asks again. */
  reveal?: number
  /** All Work tabs together, for the Work tab above: an agent working, an unseen finished turn, or idle. */
  onActivity?: (state: ActivityState) => void
  /** By Work session: an approval or a failure the agent board knows of, which the screen alone may miss. */
  agentStates?: Record<string, ActivityState>
  models: string[]
  snapshot: CompanionSnapshot | null
  copy: CompanionCopy
  /** The Work view is showing. Hidden tabs stay connected. */
  visible: boolean
  screenReaderMode: boolean
  /** Starts the proxy and checks the model before a tab connects. */
  prepare: (model: string) => Promise<void>
  /** Text of an old Work conversation, carried into the session's first connection. */
  loadHistory: (conversationId: string) => Promise<History>
  onFolders: () => void
  onAddFolder: () => void
  onError: (message: string) => void
}) {
  const { t } = useTranslation()
  const chinese = useIsChinese()
  const confirm = useConfirm(visible)
  const [mounted, setMounted] = useState<Set<string>>(() => new Set())
  const [phases, setPhases] = useState<Record<string, TerminalPhase>>({})
  const [activity, setActivity] = useState<Record<string, ActivityState>>({})
  /** The agents of each commander tab together. */
  const [workers, setWorkers] = useState<Record<string, ActivityState>>({})
  const runOf = (session: WorkSession) => session.command && session.runId ? runs?.runs.find(item => item.id === session.runId) : undefined
  const sessionActivity = (id: string): ActivityState => {
    const session = work.open.find(item => item.id === id)
    if (session?.command) { const run = runOf(session); return run ? RUN_MARKS[run.status] : 'idle' }
    const own = agentStates?.[id] === 'waiting' || agentStates?.[id] === 'error' ? agentStates[id] : activity[id] ?? 'idle'
    return workers[id] ? combineActivity([own, workers[id]]) : own
  }
  const summary = combineActivity(work.open.map(session => sessionActivity(session.id)))
  const reportActivity = useRef(onActivity); reportActivity.current = onActivity
  useEffect(() => { reportActivity.current?.(summary) }, [summary])
  const [histories, setHistories] = useState<Record<string, History | null>>({})
  const [creating, setCreating] = useState(false)
  const [rename, setRename] = useState<{ id: string; title: string } | null>(null)
  /** The tab whose folders are being changed. */
  const [moving, setMoving] = useState('')
  const [recentOpen, setRecentOpen] = useState(false)
  const active = work.active
  const full = work.open.length >= MAX_OPEN_WORK_SESSIONS
  const workspaces = snapshot?.workspaces || []
  // Tabs on a launch environment show its name.
  const environments = useCliEnvironments(state => state.list)
  const usesEnvironment = work.open.some(session => session.program?.environment) || work.recent.some(session => session.program?.environment)
  useEffect(() => { if (usesEnvironment && !environments) void useCliEnvironments.getState().load() }, [usesEnvironment, environments])
  const environmentName = (session: WorkSession) => {
    const id = programOf(session)?.environment
    return !id || !environments ? '' : environments.find(item => item.id === id)?.name ?? t('command.environment.deleted')
  }
  const programText = (session: WorkSession) => { const environment = environmentName(session); return programName(session, t('command.agent.builtin')) + (environment ? ' · ' + environment : '') }

  useEffect(() => {
    if (!visible) { setCreating(false); setRename(null); setRecentOpen(false); setMoving('') }
  }, [visible])

  // Tabs restored from the last run stay paused until resumed; sessions opened or reopened in this run are not.
  // A run's tab only shows its run: there is no agent of its own to resume.
  const restored = () => new Set(work.open.filter(session => !session.command).map(session => session.id))
  const [paused, setPaused] = useState<Set<string> | null>(() => work.ready ? restored() : null)
  useEffect(() => { if (work.ready && paused === null) setPaused(restored()) }, [work.ready]) // eslint-disable-line react-hooks/exhaustive-deps
  const isPaused = (id: string) => paused === null || paused.has(id)
  const resume = (id: string) => setPaused(current => { if (!current?.has(id)) return current; const next = new Set(current); next.delete(id); return next })
  // A tab connects the first time it is shown (once resumed), then stays connected until closed.
  useEffect(() => {
    if (visible && active && !mounted.has(active.id) && !isPaused(active.id)) setMounted(current => new Set(current).add(active.id))
  }, [visible, active?.id, paused]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const open = new Set(work.open.map(session => session.id))
    setMounted(current => [...current].every(id => open.has(id)) ? current : new Set([...current].filter(id => open.has(id))))
    // A closed tab that is reopened later connects like any session opened in this run.
    setPaused(current => current && ![...current].every(id => open.has(id)) ? new Set([...current].filter(id => open.has(id))) : current)
  }, [work.open])
  // Sessions carried over from old Work conversations import their text once.
  useEffect(() => {
    for (const session of work.open) {
      if (!mounted.has(session.id) || session.sessionId || !session.importFrom || session.id in histories) continue
      setHistories(current => ({ ...current, [session.id]: null }))
      void loadHistory(session.importFrom).catch(error => { console.error('[Companion] Read old work history:', error); return undefined })
        .then(history => setHistories(current => ({ ...current, [session.id]: history || [] })))
    }
  }, [work.open, mounted])

  const labels = useMemo(() => {
    const seen = new Map<string, number>()
    return Object.fromEntries(work.open.map(session => {
      const name = session.title || (session.command ? runOf(session)?.title || t('command.new') : session.accessScope === 'folder' && session.relativePath ? folderLabel(session.relativePath) : describeWorkScope(snapshot, session).name)
      const index = (seen.get(name) || 0) + 1
      seen.set(name, index)
      return [session.id, index > 1 ? name + ' ' + index : name]
    }))
  }, [work.open, snapshot, runs?.runs, t])
  const openNew = () => { if (full) onError(copy.workSessionLimit); else setCreating(true) }
  const closeSession = async (id: string) => {
    // A run goes on without its tab.
    const session = work.open.find(item => item.id === id)
    const busy = session?.engine === 'builtin' ? activity[id] === 'working' || activity[id] === 'waiting' : ['starting', 'running', 'recovering', 'disconnected'].includes(phases[id] || '')
    if (!session?.command && busy && !await confirm(t(session?.commander ? 'companion.work.closeCommanderConfirm' : 'companion.work.closeConfirm'))) return
    work.close(id)
    // The built-in agent stops; its conversation stays saved for "Recent sessions".
    if (session?.engine === 'builtin') void window.electronAPI.directAgent.close(id).catch(error => console.error('[Companion] Close agent:', error))
    // A commander's agents end with it: their terminals close and their processes stop (its terminal closes with the tab).
    if (session?.commander) void window.electronAPI.commander.clear(id).catch(error => console.error('[Companion] Close commander agents:', error))
  }
  // Its terminal restarts in the new folders (OpenCodeTerminal follows the scope); a turn in progress is interrupted.
  const move = async (session: WorkSession, scope: WorkScope) => {
    setMoving('')
    if (activity[session.id] === 'working' && !await confirm(t('companion.work.moveBusy', { name: session.commander ? t('commander.self') : programName(session, t('command.agent.builtin')) }))) return
    work.move(session.id, scope)
  }
  const reopen = (id: string) => { if (!work.reopen(id)) onError(copy.workSessionLimit); else setRecentOpen(false) }
  const openRun = (id: string) => { if (!work.openRun(id)) onError(copy.workSessionLimit); else setRecentOpen(false) }
  const closedRuns = (runs?.runs || []).filter(run => !work.open.some(session => session.command && session.runId === run.id))
  // Free pools serve one agent at a time; a commander's agents use configured models.
  const commanderModels = runModels ?? models
  // The board asks for a run: its tab opens (or comes forward).
  useEffect(() => { if (runFocus && !work.openRun(runFocus.run)) onError(copy.workSessionLimit) }, [runFocus?.nonce])
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!reveal) return
    // Two frames: a run's tab is opened by the effect above and is on screen after the next render.
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => markRevealed(root.current?.querySelector<HTMLElement>('.work-session-tab.is-active'))) })
    return () => cancelAnimationFrame(frame)
  }, [reveal])

  const details = (session: WorkSession) => {
    const info = describeWorkScope(snapshot, session)
    return <span className="work-session-details" title={info.paths.join('\n')}>
      {session.groupId && session.accessScope === 'group' ? <Layers size={13} /> : <Folder size={13} />}
      <span className="work-session-path">{info.paths.length > 1 ? t('companion.foldersCount', { n: info.paths.length }) : info.paths[0]}</span>
      {canMoveSession(session) && <button type="button" className="work-session-move" data-move-folders={session.id} title={t('companion.work.moveTitle')} onClick={() => setMoving(session.id)}>{t('companion.work.move')}</button>}
      <span className="work-chip" data-access={sessionAccess(session, info.access)}>{accessText(copy, sessionAccess(session, info.access))}</span>
      <span className="work-chip">{info.commands && sessionAccess(session, info.access) !== 'read' ? copy.commandsAsk : copy.commandsOff}</span>
      <span className="work-chip">{programText(session)}</span>
      {programOf(session)?.account === 'global' ? <span className="work-session-model">{t('command.agent.global')}</span>
        : <span className="work-session-model" title={session.model}>{session.model || t('command.agent.own') + ' · ' + t('command.agent.defaultModel')}</span>}
    </span>
  }
  const panel = (session: WorkSession) => {
    const info = describeWorkScope(snapshot, session)
    if (!snapshot) return <div className="work-panel" role="status"><LoaderCircle size={22} className="animate-spin" /></div>
    const program = programOf(session)
    if (!phases[session.id] && (program ? program.kind === 'claude' && !snapshot.claudeCode?.available : !snapshot.runtimeAvailable)) return <div className="work-panel"><TerminalIcon size={28} /><p>{program ? copy.claudeMissing : copy.runtimeMissing}</p></div>
    if (program && program.kind !== 'builtin' && appModel(session) && isOpenCodeFreeModel(session.model)) return <div className="work-panel"><TerminalIcon size={28} /><p>{copy.claudeModelsOnly}</p></div>
    if (info.missing) return <div className="work-panel"><FolderCog size={28} /><p>{copy.folderMissing}</p><div className="work-panel-actions">
      <Button size="sm" variant="outline" onClick={onFolders}><FolderCog size={14} className="mr-2" />{copy.folderAccess}</Button>
      <Button size="sm" variant="outline" onClick={() => closeSession(session.id)}><X size={14} className="mr-2" />{copy.closeWorkSession}</Button></div></div>
    if (!session.model && appModel(session)) return <div className="work-panel"><TerminalIcon size={28} /><p>{t('companion.work.chooseModel')}</p></div>
    return null
  }

  return <div ref={root} className="work-sessions" hidden={!visible}>
    <Dialog open={!!rename} onOpenChange={open => { if (!open) setRename(null) }}><DialogContent><DialogHeader><DialogTitle>{t('companion.work.titleLabel')}</DialogTitle><DialogDescription>{t('companion.work.titleHint')}</DialogDescription></DialogHeader><input className="rounded border bg-background p-2" maxLength={120} aria-label={t('companion.work.titleLabel')} value={rename?.title || ''} onChange={event => setRename(current => current ? { ...current, title: event.target.value } : current)} /><DialogFooter><Button variant="outline" onClick={() => setRename(null)}>{copy.cancel}</Button><Button onClick={() => { if (rename) work.rename(rename.id, rename.title); setRename(null) }}>{copy.save}</Button></DialogFooter></DialogContent></Dialog>
    <div className="work-session-bar">
      {active && !active.command && <button type="button" className="companion-icon-button" aria-label={t('companion.work.openFolder')} title={t('companion.work.openFolderTitle')} disabled={!workspaces.some(folder => folder.id === active.workspaceId)} onClick={() => { void window.electronAPI.companion.openWorkspace(active.workspaceId, active.accessScope === 'folder' ? active.relativePath : '').catch(error => onError(error instanceof Error ? error.message : String(error))) }}><FolderOpen size={16} /></button>}
      {active && canMoveSession(active) && <button type="button" className="companion-icon-button" aria-label={t('companion.work.moveTitle')} title={t('companion.work.moveTitle')} onClick={() => setMoving(active.id)}><FolderPen size={15} /></button>}
      {active && <button className="companion-icon-button" aria-label={t('companion.work.rename')} title={t('companion.work.rename')} onClick={() => setRename({ id: active.id, title: active.title || '' })}><Pencil size={14} /></button>}
      <ScrollableSessionTabs activeId={active?.id} visible={visible} className="work-session-tabs" label={t('companion.work.tabs')} onMove={work.reorder}>
        {work.open.map((session, index) => {
          const selected = session.id === active?.id
          if (session.command) return <div key={session.id} className={'work-session-tab' + (selected ? ' is-active' : '')} data-session-tab={session.id} data-command-tab>
            <button type="button" role="tab" aria-selected={selected} tabIndex={selected ? 0 : -1} title={labels[session.id] + '\n' + t('companion.work.commandTab')}
              onClick={() => work.activate(session.id)} onKeyDown={event => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
                event.preventDefault()
                const next = event.key === 'Home' ? 0 : event.key === 'End' ? work.open.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + work.open.length) % work.open.length
                work.activate(work.open[next].id)
                event.currentTarget.closest('[role="tablist"]')?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus({ preventScroll: true })
              }}>
              <ActivityMark state={sessionActivity(session.id)} idle={<Network size={12} className="work-session-icon" aria-hidden="true" />} />
              <span className="work-session-name">{labels[session.id]}</span>
              <span className="work-chip">{t('command.tab')}</span>
            </button>
            <button type="button" className="work-session-close" aria-label={copy.closeWorkSession + ' ' + labels[session.id]} title={t('companion.work.closeCommandTab')} onClick={() => closeSession(session.id)}><X size={12} /></button>
          </div>
          const info = describeWorkScope(snapshot, session)
          return <div key={session.id} className={'work-session-tab' + (selected ? ' is-active' : '')} data-session-tab={session.id}>
            <button type="button" role="tab" aria-selected={selected} tabIndex={selected ? 0 : -1} title={info.paths.join('\n') + (session.model ? '\n' + session.model : '') + '\n' + programText(session) + ' · ' + accessText(copy, sessionAccess(session, info.access)) + (!mounted.has(session.id) && isPaused(session.id) ? '\n' + t('companion.work.paused.tab') : '')}
              onClick={() => work.activate(session.id)} onKeyDown={event => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
                event.preventDefault()
                const next = event.key === 'Home' ? 0 : event.key === 'End' ? work.open.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + work.open.length) % work.open.length
                work.activate(work.open[next].id)
                event.currentTarget.closest('[role="tablist"]')?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus({ preventScroll: true })
              }}>
              <ActivityMark state={sessionActivity(session.id)} idle={<i className="work-session-dot" data-phase={info.missing ? 'error' : !mounted.has(session.id) ? 'idle' : session.engine === 'builtin' ? 'running' : phases[session.id] || 'starting'} aria-hidden="true" />} />
              <span className="work-session-name">{labels[session.id]}</span>
              {session.commander ? <span className="work-chip">{t('commander.self')}</span> : session.engine && <span className="work-chip">{programOf(session)?.kind === 'codex' ? 'Codex' : session.engine === 'builtin' ? t('command.agent.builtin') : 'Claude'}</span>}
              <span className="work-chip" data-access={sessionAccess(session, info.access)}>{accessText(copy, sessionAccess(session, info.access))}</span>
            </button>
            <button type="button" className="work-session-close" aria-label={copy.closeWorkSession + ' ' + labels[session.id]} title={copy.closeWorkSession} onClick={() => closeSession(session.id)}><X size={12} /></button>
          </div>
        })}
      </ScrollableSessionTabs>
      <Button size="sm" variant="ghost" className="work-bar-button" aria-label={copy.newWorkSession} disabled={!work.ready} title={full ? copy.workSessionLimit : copy.newWorkSessionTitle} onClick={openNew}><Plus size={14} /><span className="work-bar-label">{copy.newWorkSession}</span></Button>
      <Button size="sm" variant="ghost" className="work-bar-button" aria-label={copy.recentSessions} title={copy.recentSessions} disabled={!work.recent.length && !closedRuns.length} onClick={() => setRecentOpen(true)}><History size={14} /><span className="work-bar-label">{copy.recentSessions}{work.recent.length + closedRuns.length ? ' · ' + (work.recent.length + closedRuns.length) : ''}</span></Button>
    </div>
    {!work.ready ? <div className="work-panel" role="status"><LoaderCircle size={22} className="animate-spin" /></div>
      : !work.open.length ? <div className="work-panel work-empty">
        {workspaces.length ? <><TerminalIcon size={30} /><h2>{copy.workEmptyTitle}</h2>
          <Button onClick={openNew}><Plus size={15} className="mr-2" />{copy.newWorkSession}</Button></>
          : <><FolderPlus size={30} /><h2>{copy.noFoldersTitle}</h2><p>{copy.noFoldersBody}</p>
            <Button onClick={onAddFolder}><FolderPlus size={15} className="mr-2" />{copy.addFolder}</Button></>}
        {!!work.recent.length && <RecentList work={work} snapshot={snapshot} copy={copy} limit={5} programText={programText} onReopen={reopen} />}
        {!!closedRuns.length && <RunList runs={closedRuns} limit={5} onOpen={openRun} />}
      </div>
      // In an order of their own: moving a tab must not move its live terminal in the DOM.
      : [...work.open].sort((a, b) => a.id < b.id ? -1 : 1).map(session => {
        const hidden = session.id !== active?.id
        if (session.command) {
          if (!mounted.has(session.id)) return null
          if (!snapshot) return <div key={session.id} hidden={hidden} className="work-panel" role="status"><LoaderCircle size={22} className="animate-spin" /></div>
          return <Suspense key={session.id} fallback={<div hidden={hidden} className="work-panel" role="status"><LoaderCircle size={22} className="animate-spin" /></div>}>
            <RunTab runId={session.runId || ''} snapshot={snapshot} models={runModels ?? models} visible={visible && !hidden} onFolders={onFolders} onError={onError}
              focus={runFocus && runFocus.run === session.runId ? { task: runFocus.task, nonce: runFocus.nonce } : undefined}
              onStarted={run => { work.runStarted(session.id, run.id); void runs?.refresh() }}
              onRemoved={() => { work.close(session.id); void runs?.refresh() }} onClose={() => work.close(session.id)} /></Suspense>
        }
        const blocked = panel(session)
        if (blocked) return <div key={session.id} hidden={hidden}>{blocked}</div>
        if (!mounted.has(session.id)) return isPaused(session.id) ? <div key={session.id} hidden={hidden} className="work-panel work-paused" data-work-paused={session.id}>
          <History size={28} aria-hidden="true" />
          <h2>{t('companion.work.paused.title')}</h2>
          {details(session)}
          <p>{t(session.sessionId ? 'companion.work.paused.hint' : 'companion.work.paused.hintNew')}</p>
          <div className="work-panel-actions"><Button size="sm" disabled={!snapshot} onClick={() => resume(session.id)}><Play size={14} className="mr-2" />{t('companion.work.paused.resume')}</Button></div>
          <small>{t('companion.work.paused.lastUsed', { time: new Date(session.usedAt).toLocaleString(chinese ? 'zh-CN' : 'en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) })}</small>
        </div> : null
        const history = session.importFrom && !session.sessionId ? histories[session.id] : undefined
        if (history === null) return <div key={session.id} hidden={hidden} className="work-panel" role="status"><LoaderCircle size={22} className="animate-spin" /></div>
        if (session.engine === 'builtin') return <DirectAgentPanel key={session.id} session={session} hidden={hidden} visible={visible} details={details(session)}
          name={session.model ? t('command.agent.builtin') + ' · ' + session.model : t('command.agent.builtin')} onSession={sessionId => work.connected(session.id, sessionId)} onError={onError}
          onActivity={state => setActivity(current => (current[session.id] ?? 'idle') === state ? current : { ...current, [session.id]: state })} />
        const commander = session.commander, program = session.program
        // `hidden`: this terminal is not shown in its tab (a commander tab may show an agent instead). A Work view behind
        // another view hides it too, so it is polled slowly.
        const terminal = (hidden: boolean) => <OpenCodeTerminal hidden={hidden || !visible} reveal={reveal} screenReaderMode={screenReaderMode} details={details(session)} engine={session.engine === 'claude' ? 'claude' : undefined}
          prepare={() => appModel(session) ? prepare(session.model) : Promise.resolve()}
          input={{ workspaceId: session.workspaceId, groupId: session.groupId, accessScope: session.accessScope, relativePath: session.relativePath, model: session.model, sessionId: session.sessionId, newSession: !session.sessionId, ...(session.moved ? { movedSession: true } : {}), label: labels[session.id], workSession: session.id,
            ...(session.engine === 'claude' ? { engine: session.engine } : history?.length ? { history } : {}), ...(commander ? { commander: { workers: commander.workers, models: commanderModels } } : {}), ...(program && program.kind !== 'builtin' ? { cli: { kind: program.kind, account: program.account, ...(program.environment ? { environment: program.environment } : {}) } } : {}) }}
          onSession={sessionId => work.connected(session.id, sessionId)}
          onPhase={phase => setPhases(current => current[session.id] === phase ? current : { ...current, [session.id]: phase })}
          onActivity={state => setActivity(current => (current[session.id] ?? 'idle') === state ? current : { ...current, [session.id]: state })} />
        return <Suspense key={session.id} fallback={<div hidden={hidden} className="work-panel" role="status"><LoaderCircle size={22} className="animate-spin" /></div>}>
          {commander ? <CommanderTab session={session.id} roster={commander.workers} models={commanderModels} hidden={hidden} visible={visible} screenReaderMode={screenReaderMode}
            focus={commanderFocus?.session === session.id ? { worker: commanderFocus.worker, nonce: commanderFocus.nonce } : undefined}
            onRoster={list => work.setRoster(session.id, list)} onError={onError}
            onActivity={state => setWorkers(current => (current[session.id] ?? 'idle') === state ? current : { ...current, [session.id]: state })}>{terminal}</CommanderTab>
            : terminal(hidden)}</Suspense>
      })}
    {(() => { const session = moving ? work.open.find(item => item.id === moving) : undefined
      return session && canMoveSession(session) && <MoveSessionDialog session={session} snapshot={snapshot} copy={copy} name={session.commander ? t('commander.self') : programName(session, t('command.agent.builtin'))}
        onClose={() => setMoving('')} onMove={scope => void move(session, scope)} /> })()}
    {creating && <NewWorkSessionDialog snapshot={snapshot} copy={copy} model={work.model} models={models} agentModels={commanderModels} initial={work.lastScope} commands={!!runs?.available} onClose={() => setCreating(false)} onFolders={() => { setCreating(false); onFolders() }} onAddFolder={onAddFolder}
      onCreate={(scope, model, engine, roster, program) => { if (work.create(scope, model, engine, roster, program)) setCreating(false); else onError(copy.workSessionLimit) }}
      onCommand={() => { if (work.openRun('')) setCreating(false); else onError(copy.workSessionLimit) }} />}
    <Dialog open={recentOpen} onOpenChange={setRecentOpen}><DialogContent className="companion-settings max-h-[80vh] max-w-xl overflow-y-auto">
      <DialogHeader><DialogTitle className="flex items-center gap-2"><History size={18} />{copy.recentSessions}</DialogTitle><DialogDescription>{copy.noRecentSessions}</DialogDescription></DialogHeader>
      <RecentList work={work} snapshot={snapshot} copy={copy} programText={programText} onReopen={reopen} />
      {!!closedRuns.length && <RunList runs={closedRuns} onOpen={openRun} />}
    </DialogContent></Dialog>
  </div>
}

function RecentList({ work, snapshot, copy, limit, programText, onReopen }: { work: WorkSessionsModel; snapshot: CompanionSnapshot | null; copy: CompanionCopy; limit?: number
  /** The session's program and launch environment. */
  programText: (session: WorkSession) => string; onReopen: (id: string) => void }) {
  const { t } = useTranslation()
  const chinese = useIsChinese()
  const items = limit ? work.recent.slice(0, limit) : work.recent
  if (!items.length) return <p className="work-recent-empty">{copy.noRecentSessions}</p>
  return <div className="work-recent" aria-label={copy.recentSessions}>
    {limit && <h3>{copy.recentSessions}</h3>}
    {items.map(session => {
      const info = describeWorkScope(snapshot, session)
      return <div key={session.id} className="work-recent-item" data-recent-session={session.id}>
        {session.groupId && session.accessScope === 'group' ? <Layers size={16} /> : <Folder size={16} />}
        <div className="min-w-0 flex-1"><p className="work-recent-name">{info.name}{session.commander ? <span className="work-chip">{t('commander.self')}</span> : session.engine && <span className="work-chip">{programText(session)}</span>}<span className="work-chip" data-access={info.access}>{accessText(copy, info.access)}</span></p>
          <p className="work-recent-meta" title={info.paths.join('\n')}>{session.model || '—'} · {copy.usedAt} {new Date(session.usedAt).toLocaleString(chinese ? 'zh-CN' : 'en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</p>
          {info.missing && <p className="work-recent-meta text-warning">{copy.folderMissing}</p>}</div>
        <Button size="sm" variant="outline" disabled={info.missing} onClick={() => onReopen(session.id)}>{copy.reopenSession}</Button>
        <button type="button" className="companion-icon-button" aria-label={copy.forgetSession + ' ' + info.name} title={copy.forgetSessionHint} onClick={() => work.forget(session.id)}><Trash2 size={15} /></button>
      </div>
    })}
  </div>
}

const LAST_ENGINE_KEY = 'dailyworkmate.work.lastEngine'

/** Runs whose tab is closed; they go on in the background. */
function RunList({ runs, limit, onOpen }: { runs: CommandRunsModel['runs']; limit?: number; onOpen: (id: string) => void }) {
  const { t, i18n } = useTranslation()
  const items = limit ? runs.slice(0, limit) : runs
  return <div className="work-recent" aria-label={t('companion.work.runs')}>
    <h3>{t('companion.work.runs')}</h3>
    {items.map(run => <div key={run.id} className="work-recent-item" data-recent-run={run.id}>
      <Network size={16} />
      <div className="min-w-0 flex-1"><p className="work-recent-name">{run.title}</p>
        <p className="work-recent-meta">{t('command.status.' + run.status)}{run.total ? ` · ${run.done}/${run.total}` : ''}{run.projects.length ? ' · ' + run.projects.join(', ') : ''} · {new Date(run.updatedAt).toLocaleString(i18n.language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</p></div>
      <Button size="sm" variant="outline" onClick={() => onOpen(run.id)}>{t('companion.work.openRun')}</Button>
    </div>)}
  </div>
}

type SessionKind = 'direct' | 'commander' | 'run'
/** The program of a direct session: OpenCode v2, or one of the agents (Claude Code, Codex, the built-in agent). */
type DirectEngine = 'opencode' | AgentKind
const KIND_ICONS: Record<SessionKind, typeof TerminalIcon> = { direct: TerminalIcon, commander: Network, run: ListChecks }
const KIND_TEXT: Record<SessionKind, [string, string]> = { direct: ['companion.work.kindDirect', 'companion.work.kindDirectNote'], commander: ['companion.work.kindCommander', 'companion.work.kindCommanderNote'], run: ['companion.work.kindCommand', 'companion.work.kindCommandNote'] }

/**
 * Pick the folder (or group) a new session works in; the session keeps it for life. A commander also gets the agents it
 * may start. Or open the form of a planned run.
 */
function NewWorkSessionDialog({ snapshot, copy, model: initialModel, models, agentModels, initial, commands, onClose, onCreate, onCommand, onFolders, onAddFolder }: {
  snapshot: CompanionSnapshot | null; copy: CompanionCopy; model: string; models: string[]; initial?: WorkScope
  /** The models the agents may use (each program gets those it can use, see modelsFor). */
  agentModels: string[]
  /** A commander or a planned run can be chosen instead of one agent. */
  commands: boolean
  onClose: () => void; onCreate: (scope: WorkScope, model: string, engine: WorkEngine, roster?: CommanderProfileInput[], program?: WorkProgram) => void; onCommand: () => void; onFolders: () => void; onAddFolder: () => void
}) {
  const { t } = useTranslation()
  const [kind, setKind] = useState<SessionKind>('direct')
  const [model, setModel] = useState(initialModel || models[0] || '')
  // The engine of the previous direct session, when it can still run (Codex is checked once the programs are known).
  const [engine, setEngine] = useState<DirectEngine>(() => { try { const saved = localStorage.getItem(LAST_ENGINE_KEY); return saved === 'claude' ? snapshot?.claudeCode?.available ? 'claude' : 'opencode' : saved === 'codex' || saved === 'builtin' ? saved : 'opencode' } catch { return 'opencode' } })
  // Claude Code and Codex start on their own sign-in, the built-in agent on a model of this app.
  const [direct, setDirect] = useState<AgentChoice>(() => engine === 'opencode' || engine === 'claude' ? { kind: 'claude', account: 'own', model: '' } : switchKind({ kind: 'claude', account: 'own', model: '' }, engine, agentModels))
  const claudeAvailable = !!snapshot?.claudeCode?.available
  // The commander is Claude Code or Codex on any sign-in; it and its agents are remembered for the next one.
  const [programs, setPrograms] = useState<AgentProgram[] | null>(null), [roster, setRoster] = useState<RosterDraft[] | null>(null), [lead, setLead] = useState<AgentChoice | null>(null)
  useEffect(() => {
    void window.electronAPI.orchestration.programs().then(list => {
      setPrograms(list); setLead(current => current || readLeadPreference(localStorage, list, agentModels))
      setRoster(current => current || readRosterPreference(localStorage, list, agentModels, { builtin: t('command.agent.builtin') }))
    }, () => setPrograms([]))
  }, [])
  const codexAvailable = !!programs?.some(program => program.kind === 'codex' && program.available)
  // A remembered Codex that is no longer installed falls back to OpenCode.
  useEffect(() => { if (programs && engine === 'codex' && !codexAvailable) setEngine('opencode') }, [programs])
  const environments = useCliEnvironments(state => state.list)
  const environmentName = (id: string) => environments?.find(item => item.id === id)?.name
  const programOfChoice = (choice: AgentChoice): WorkProgram => ({ kind: choice.kind, account: choice.account, ...(choice.environment ? { environment: choice.environment } : {}) })
  const chooseEngine = (next: DirectEngine) => {
    setEngine(next)
    if (next !== 'opencode') setDirect(current => current.kind === next ? current : switchKind(current, next, agentModels))
  }
  const [globalReady, setGlobalReady] = useState(false)
  const needsGlobal = kind === 'commander' ? usesGlobalModel([...(lead ? [lead] : []), ...(roster || [])]) : engine !== 'opencode' && direct.account === 'global'
  const rosterReady = !!roster && !!programs && !!lead && !choiceProblem(lead, programs) && roster.every(item => !choiceProblem(item, programs)) && (!needsGlobal || globalReady)
  const workspaces = snapshot?.workspaces || []
  const valid = (scope?: WorkScope) => !!scope && !describeWorkScope(snapshot, scope).missing
  const [scope, setScope] = useState<WorkScope | undefined>(() => valid(initial) ? initial : workspaces[0] && { workspaceId: workspaces[0].id, groupId: '', accessScope: 'group', relativePath: '' })
  useEffect(() => { if (!scope && workspaces[0]) setScope({ workspaceId: workspaces[0].id, groupId: '', accessScope: 'group', relativePath: '' }) }, [workspaces.length])
  const info = scope ? describeWorkScope(snapshot, scope) : undefined
  // A folder on a server: Claude Code or the built-in agent with the app's tools; a commander stays on this computer's folders.
  const remote = !!info?.remote
  useEffect(() => { if (remote && (engine === 'opencode' || engine === 'codex')) chooseEngine(claudeAvailable ? 'claude' : 'builtin') }, [remote])
  const directReady = engine === 'opencode' ? !!model && !remote
    : !!programs && !choiceProblem(direct, programs) && !(remote && engine === 'codex') && (!needsGlobal || globalReady)
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}><DialogContent className={"companion-settings max-h-[88vh] overflow-y-auto " + (commands ? "max-w-2xl" : "max-w-lg")}>
    <DialogHeader><DialogTitle className="flex items-center gap-2"><TerminalIcon size={18} />{copy.newWorkSessionTitle}</DialogTitle><DialogDescription>{kind === 'run' ? t('companion.work.kindCommandHint') : kind === 'commander' ? t('companion.work.kindCommanderHint') : copy.newWorkSessionHint}</DialogDescription></DialogHeader>
    {commands && <div className="work-kind is-three" role="radiogroup" aria-label={t('companion.work.kind')}>
      {(['direct', 'commander', 'run'] as const).map(item => { const Icon = KIND_ICONS[item]; return <button key={item} type="button" role="radio" aria-checked={kind === item} data-kind={item} onClick={() => setKind(item)}>
        <Icon size={16} aria-hidden="true" /><span><b>{t(KIND_TEXT[item][0])}</b><small>{t(KIND_TEXT[item][1])}</small></span></button> })}
    </div>}
    {kind === 'run' ? <p className="work-kind-note">{t('companion.work.kindCommandBody')}</p> : !workspaces.length ? <div className="work-dialog-empty"><p>{copy.noFoldersBody}</p><Button variant="outline" onClick={onAddFolder}><FolderPlus size={15} className="mr-2" />{copy.addFolder}</Button></div> : <div className="grid gap-4">
      <WorkScopeFields snapshot={snapshot} copy={copy} scope={scope} localOnly={kind === 'commander'} onChange={setScope} />
      {info && <div className="work-scope-summary" role="status">
        <p><strong>{info.name}</strong><span className="work-chip" data-access={info.access}>{accessText(copy, info.access)}</span><span className="work-chip">{info.commands ? copy.commandsAsk : copy.commandsOff}</span></p>
        {info.paths.map(path => <p key={path} className="work-scope-path">{path}</p>)}
{kind === 'commander' ? <div className="companion-field">{t('companion.work.commanderLead')}
          {lead && programs ? <AgentFields value={lead} programs={programs} models={agentModels} kinds={['claude', 'codex']} disabled={false} label={t('commander.self')} onChange={setLead} />
            : <LoaderCircle size={16} className="animate-spin" />}
          <p className="work-kind-note">{t('companion.work.commanderEngine')}</p></div>
        : <><label className="companion-field">{copy.agentEngine}<select aria-label={copy.agentEngine} value={engine} onChange={event => chooseEngine(event.target.value as DirectEngine)}>
          <option value="opencode" disabled={remote}>OpenCode v2</option>
          <option value="claude" disabled={!claudeAvailable}>Claude Code{claudeAvailable ? '' : t('companion.work.notInstalled')}</option>
          <option value="codex" disabled={remote || !codexAvailable}>Codex{programs && !codexAvailable ? t('companion.work.notInstalled') : ''}</option>
          <option value="builtin">{t('command.agent.builtin')}</option></select></label>
        {engine === 'opencode' ? <label className="companion-field">{copy.sessionModel}<select aria-label={copy.sessionModel} value={model} onChange={event => setModel(event.target.value)}><option value="" disabled>{copy.model}</option><ModelOptions models={models} current={model} /></select></label>
          : <div className="companion-field">{t('companion.work.programAccount')}
            {programs ? <AgentFields value={direct} programs={programs} models={agentModels} kinds={[direct.kind]} hideKind disabled={false} label={engine === 'builtin' ? t('command.agent.builtin') : PROGRAM_NAMES[engine]} onChange={setDirect} />
              : <LoaderCircle size={16} className="animate-spin" />}
            {engine === 'builtin' && <p className="work-kind-note">{t('companion.work.builtinNote')}</p>}
            {needsGlobal && <GlobalModelStatus onReady={setGlobalReady} />}</div>}</>}
        {remote && <p className="work-kind-note">{kind === 'commander' ? t('companion.work.serverCommander') : t('companion.work.serverFolderNote')}</p>}
        <button type="button" className="companion-read-button" onClick={onFolders}><FolderCog size={13} />{t('companion.work.changeFolderAccess')}
</button>
      </div>}
      {kind === 'commander' && <section className="grid gap-2" aria-label={t('companion.work.commanderAgents')}>
        <h3 className="text-sm font-semibold">{t('companion.work.commanderAgents')}</h3>
        <p className="work-kind-note">{t('companion.work.commanderAgentsHint')}</p>
        {roster && programs ? <CommanderRoster value={roster} programs={programs} models={agentModels} onChange={setRoster} globalStatus={false} /> : <LoaderCircle size={16} className="animate-spin" />}
        {needsGlobal && <GlobalModelStatus onReady={setGlobalReady} />}
      </section>}
    </div>}
    <DialogFooter><Button variant="outline" onClick={onClose}>{copy.cancel}</Button>
      {kind === 'run' ? <Button onClick={onCommand}><ListChecks size={15} className="mr-2" />{t('companion.work.openCommand')}</Button>
        : kind === 'commander' ? <Button data-open-commander disabled={!scope || !valid(scope) || remote || !rosterReady || (!!scope && scope.accessScope === 'folder' && !scope.relativePath)}
          onClick={() => {
            if (!scope || !roster || !lead || lead.kind === 'builtin') return
            saveRosterPreference(localStorage, roster); saveLeadPreference(localStorage, lead)
            onCreate(scope, lead.account === 'global' ? '' : lead.model.trim(), 'claude', toRoster(roster, environmentName), programOfChoice(lead))
          }}><Network size={15} className="mr-2" />{t('companion.work.openCommander')}</Button>
        : <Button data-open-session disabled={!scope || !valid(scope) || !directReady || (!!scope && scope.accessScope === 'folder' && !scope.relativePath)} onClick={() => {
          if (!scope) return
          try { localStorage.setItem(LAST_ENGINE_KEY, engine) } catch (error) { console.warn('[Work] Save engine:', error) }
          if (engine === 'opencode') { onCreate(scope, model, 'opencode'); return }
          onCreate(scope, direct.account === 'global' ? '' : direct.model.trim(), engine === 'builtin' ? 'builtin' : 'claude', undefined, programOfChoice(direct))
        }}><Plus size={15} className="mr-2" />{copy.openSession}</Button>}</DialogFooter>
  </DialogContent></Dialog>
}

/** The folder or group of a session: in a group its start folder, in one folder optionally a subfolder. */
function WorkScopeFields({ snapshot, copy, scope, localOnly, onChange }: {
  snapshot: CompanionSnapshot | null; copy: CompanionCopy; scope: WorkScope | undefined
  /** Folders on SSH servers cannot be chosen (a commander works on this computer). */
  localOnly: boolean
  onChange: (scope: WorkScope) => void
}) {
  const { t } = useTranslation()
  const workspaces = snapshot?.workspaces || [], servers = snapshot?.remoteWorkspaces || []
  const hosts = useSshStore(state => state.hosts)
  useEffect(() => { if (servers.length) useSshStore.getState().start() }, [servers.length])
  const groups = (snapshot?.groups || []).filter(group => group.workspaceIds.some(id => workspaces.some(folder => folder.id === id)))
  const [browsing, setBrowsing] = useState<{ path: string; entries: WorkspaceEntry[]; busy: boolean; error: string } | null>(null)
  const group = scope?.groupId ? groups.find(item => item.id === scope.groupId) : undefined
  const members = group ? workspaces.filter(folder => group.workspaceIds.includes(folder.id)) : []
  const folder = workspaces.find(item => item.id === scope?.workspaceId) ?? servers.find(item => item.id === scope?.workspaceId)
  const choice = !scope ? '' : scope.groupId ? 'group:' + scope.groupId : 'folder:' + scope.workspaceId
  const browse = async (path: string) => {
    if (!folder) return
    setBrowsing({ path, entries: [], busy: true, error: '' })
    try { const entries = await window.electronAPI.companion.listFiles(folder.id, path); setBrowsing({ path, entries: entries.filter(entry => entry.directory), busy: false, error: '' }) }
    catch (error) { setBrowsing({ path, entries: [], busy: false, error: error instanceof Error ? error.message : String(error) }) }
  }
  return <>
    <label className="companion-field">{copy.workFolder}
      <select aria-label={copy.workFolder} value={choice} onChange={event => {
        const [kind, id] = [event.target.value.slice(0, event.target.value.indexOf(':')), event.target.value.slice(event.target.value.indexOf(':') + 1)]
        const first = kind === 'group' ? workspaces.find(item => groups.find(entry => entry.id === id)?.workspaceIds.includes(item.id)) : undefined
        setBrowsing(null)
        onChange(kind === 'group' ? { workspaceId: first?.id || '', groupId: id, accessScope: 'group', relativePath: '' } : { workspaceId: id, groupId: '', accessScope: 'group', relativePath: '' })
      }}>
        {!!groups.length && <optgroup label={copy.groupPrefix}>{groups.map(item => <option key={item.id} value={'group:' + item.id}>{copy.groupPrefix}：{item.name} · {t('companion.foldersCount', { n: item.workspaceIds.length })}</option>)}</optgroup>}
        <optgroup label={copy.folders}>{workspaces.map(item => <option key={item.id} value={'folder:' + item.id}>{item.name} · {item.writable ? copy.accessEdit : copy.accessRead}</option>)}</optgroup>
        {!!servers.length && <optgroup label={t('companion.work.serverFolders')}>{servers.map(item => <option key={item.id} value={'folder:' + item.id} disabled={localOnly}>
          {item.name} · {hosts.find(host => host.id === item.hostId)?.name || 'SSH'} · {item.writable ? copy.accessEdit : copy.accessRead}</option>)}</optgroup>}
      </select></label>
    {group && scope && <label className="companion-field">{copy.startFolder}
      <select aria-label={copy.startFolder} value={scope.workspaceId} onChange={event => onChange({ ...scope, workspaceId: event.target.value })}>{members.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
    {!group && scope && folder && <div className="companion-field">{copy.subfolder}
      <div className="work-subfolder"><span className="min-w-0 flex-1 truncate">{scope.accessScope === 'folder' && scope.relativePath ? folder.name + ' / ' + scope.relativePath : copy.wholeFolder}</span>
        {scope.accessScope === 'folder' && <Button size="sm" variant="ghost" onClick={() => { setBrowsing(null); onChange({ ...scope, accessScope: 'group', relativePath: '' }) }}>{copy.wholeFolder}</Button>}
        <Button size="sm" variant="outline" onClick={() => { void browse(scope.relativePath) }}>{copy.chooseSubfolder}</Button></div>
      {browsing && <div className="work-subfolder-browser">
        <div className="flex items-center gap-2"><Button size="sm" variant="ghost" disabled={browsing.busy || !browsing.path} onClick={() => { void browse(browsing.path.split(/[\\/]/).slice(0, -1).join('/')) }}><ChevronLeft size={15} />{copy.parent}</Button>
          <span className="min-w-0 flex-1 truncate">{folder.name}{browsing.path ? ' / ' + browsing.path : ''}</span>
          <Button size="sm" disabled={browsing.busy || !!browsing.error || !browsing.path} onClick={() => { onChange({ ...scope, accessScope: 'folder', relativePath: browsing.path }); setBrowsing(null) }}>{copy.useThisFolder}</Button></div>
        {browsing.busy ? <LoaderCircle size={16} className="m-3 animate-spin" /> : browsing.error ? <p role="alert" className="text-danger">{browsing.error}</p>
          : browsing.entries.length ? browsing.entries.map(entry => <button type="button" key={entry.relativePath} onClick={() => { void browse(entry.relativePath) }}><Folder size={14} />{entry.name}</button>)
            : <p>{copy.noFiles}</p>}
        <small>{copy.subfolderHint}</small></div>}
    </div>}
  </>
}

/**
 * Moves a Claude Code, Codex or commander tab to other folders: its program restarts there, Claude Code with the same
 * conversation. A commander's running agents finish where they are.
 */
function MoveSessionDialog({ session, snapshot, copy, name, onClose, onMove }: {
  session: WorkSession; snapshot: CompanionSnapshot | null; copy: CompanionCopy
  /** The program as the user knows it: the commander, Claude Code or Codex. */
  name: string
  onClose: () => void; onMove: (scope: WorkScope) => void
}) {
  const { t } = useTranslation()
  const codex = programOf(session)?.kind === 'codex'
  // A commander and Codex work in folders on this computer only.
  const localOnly = !!session.commander || codex
  const [scope, setScope] = useState<WorkScope>(() => ({ workspaceId: session.workspaceId, groupId: session.groupId, accessScope: session.accessScope, relativePath: session.relativePath }))
  const info = describeWorkScope(snapshot, scope)
  const ready = !sameScope(session, scope) && !info.missing && !(localOnly && info.remote) && !(scope.accessScope === 'folder' && !scope.relativePath)
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}><DialogContent className="companion-settings max-h-[88vh] max-w-lg overflow-y-auto" data-move-dialog>
    <DialogHeader><DialogTitle className="flex items-center gap-2"><FolderPen size={18} />{t('companion.work.moveTitle')}</DialogTitle>
      <DialogDescription>{t(codex ? 'companion.work.moveHintCodex' : 'companion.work.moveHint', { name })}{session.commander ? ' ' + t('companion.work.moveHintAgents') : ''}</DialogDescription></DialogHeader>
    <div className="grid gap-4">
      <WorkScopeFields snapshot={snapshot} copy={copy} scope={scope} localOnly={localOnly} onChange={setScope} />
      <div className="work-scope-summary" role="status">
        <p><strong>{info.name}</strong><span className="work-chip" data-access={info.access}>{accessText(copy, info.access)}</span><span className="work-chip">{info.commands ? copy.commandsAsk : copy.commandsOff}</span></p>
        {info.paths.map(path => <p key={path} className="work-scope-path">{path}</p>)}
      </div>
    </div>
    <DialogFooter><Button variant="outline" onClick={onClose}>{copy.cancel}</Button>
      <Button data-move-apply disabled={!ready} onClick={() => onMove(scope)}><FolderPen size={15} className="mr-2" />{t('companion.work.moveApply')}</Button></DialogFooter>
  </DialogContent></Dialog>
}
