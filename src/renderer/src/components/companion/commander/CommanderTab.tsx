import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Bot, CircleHelp, LoaderCircle, Network, ScrollText, Square, SquareTerminal, Users, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useConfirm } from '@/components/ui/confirmation-provider'
import { ActivityMark } from '../ActivityMark'
import { AgentLog } from '../command/AgentLog'
import { CommanderRoster } from './CommanderRoster'
import { toDrafts, toRoster, saveRosterPreference, type RosterDraft } from '@/lib/commandRuns'
import { useErrorText } from '@/lib/errors'
import { folderLabel } from '@/lib/folderLabel'
import { combineActivity, type ActivityState } from '@/lib/terminalActivity'
import type { CommanderProfileInput, CommanderState, CommanderWorker } from '@shared/commander'
import type { AgentProgram } from '@shared/orchestration'
import '../command/command.css'
const TaskTerminal = lazy(() => import('../command/TaskTerminal').then(module => ({ default: module.TaskTerminal })))

export const workerActivity = (worker: Pick<CommanderWorker, 'status' | 'waiting'>): ActivityState =>
  worker.status === 'running' ? worker.waiting ? 'waiting' : 'working' : worker.status === 'failed' ? 'error' : worker.status === 'done' ? 'done' : 'idle'

/**
 * A commander's Work tab: Claude Code (the commander, `children`) and, beside it, the agents it started — each one's
 * terminal or, for agents in the background, what it said and did. The agents belong to the main process: they go on
 * while the tab is out of sight or its terminal restarts, and end with their processes when the session is closed. The
 * user may close one agent too (its tab's ×): it stops, its terminal and processes end, and it leaves the strip.
 */
export function CommanderTab({ session, roster, models, hidden, visible, focus, screenReaderMode, onRoster, onActivity, onError, children }: {
  /** The Work session. */
  session: string
  roster: CommanderProfileInput[]
  /** The models of this application its agents may use. */
  models: string[]
  /** Another tab is shown. */
  hidden: boolean
  /** The Work view is on screen. */
  visible: boolean
  /** An agent the agent board asked to show. */
  focus?: { worker: string; nonce: number }
  screenReaderMode: boolean
  onRoster: (workers: CommanderProfileInput[]) => void
  /** The agents together: one waiting for the user, working, or idle. */
  onActivity?: (state: ActivityState) => void
  onError: (message: string) => void
  /** The commander's terminal; hidden while an agent is shown. */
  children: (hidden: boolean) => ReactNode
}) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const api = window.electronAPI.commander
  const [state, setState] = useState<CommanderState | null>(null)
  const [selected, setSelected] = useState('commander')
  const [editing, setEditing] = useState(false)
  const shown = !hidden && visible
  const confirm = useConfirm(shown)
  const shownRef = useRef(shown); shownRef.current = shown
  const readRef = useRef<() => void>(() => {})
  useEffect(() => {
    let active = true, latest = 0, last = 0, timer: ReturnType<typeof setTimeout> | undefined
    const read = async () => {
      const id = ++latest
      last = Date.now()
      try { const next = await api.state(session); if (active && id === latest) setState(next) }
      catch (error) { console.error('[Commander] Read agents:', error) }
    }
    // A streaming agent changes many times a second; a tab out of sight reads it at most every two seconds.
    const schedule = () => {
      if (timer) return
      timer = setTimeout(() => { timer = undefined; void read() }, shownRef.current ? 0 : Math.max(0, 2000 - (Date.now() - last)))
    }
    readRef.current = schedule
    void read()
    const stop = api.onChange(id => { if (id === session) schedule() })
    return () => { active = false; clearTimeout(timer); stop() }
  }, [session, api])
  useEffect(() => { if (shown) readRef.current() }, [shown])
  useEffect(() => { if (focus) setSelected(focus.worker) }, [focus?.nonce])
  const workers = state?.workers || []
  const worker = selected === 'commander' ? undefined : workers.find(item => item.id === selected)
  useEffect(() => { if (state && selected !== 'commander' && !worker) setSelected('commander') }, [state, selected, worker])
  const summary = combineActivity(workers.map(item => item.status === 'running' ? workerActivity(item) : 'idle'))
  const report = useRef(onActivity); report.current = onActivity
  useEffect(() => { report.current?.(summary) }, [summary])
  const closeWorker = async (item: CommanderWorker) => {
    if (item.status === 'running' && !await confirm(t('commander.closeRunningConfirm', { id: item.id }))) return
    if (selected === item.id) setSelected('commander')
    try { await api.remove(session, item.id) } catch (error) { onError(errorText(error)) }
  }

  return <div className="commander-tab" hidden={hidden} data-commander={session}>
    <div className="commander-strip" role="tablist" aria-label={t('commander.views')}>
      <button type="button" role="tab" aria-selected={selected === 'commander'} data-commander-view="commander" onClick={() => setSelected('commander')}><Network size={13} aria-hidden="true" />{t('commander.self')}</button>
      {workers.map(item => <div key={item.id} className={'commander-strip-agent' + (selected === item.id ? ' is-active' : '')}>
        <button type="button" role="tab" aria-selected={selected === item.id} data-commander-view={item.id}
          title={`${item.title}\n${item.name}${item.account === 'global' ? ' · ' + t('command.agent.global') : item.model ? ' · ' + item.model : ''} · ${t(item.mode === 'terminal' ? 'commander.modeTerminal' : 'commander.modeBackground')}\n${item.directory}`} onClick={() => setSelected(item.id)}>
          <ActivityMark state={workerActivity(item)} idle={<Bot size={12} aria-hidden="true" />} /><b>{item.id}</b><span className="commander-strip-title">{item.title}</span></button>
        <button type="button" className="commander-strip-close" data-commander-close={item.id} aria-label={t('commander.closeAgent') + ' ' + item.id} title={t('commander.closeAgentHint')} onClick={() => void closeWorker(item)}><X size={11} /></button>
      </div>)}
      <span className="commander-strip-fill" />
      {!!state?.reports && <span className="work-chip" title={t('commander.reportsHint')}>{t('commander.reports', { count: state.reports })}</span>}
      <button type="button" className="commander-strip-action" title={t('commander.agentsTitle')} onClick={() => setEditing(true)}><Users size={13} aria-hidden="true" />{t('commander.agents', { count: roster.length })}</button>
    </div>
    <div className="commander-body">
      {children(hidden || !!worker)}
      {worker && <WorkerView key={worker.id} session={session} worker={worker} hidden={hidden} screenReaderMode={screenReaderMode} onClose={() => closeWorker(worker)} onError={message => onError(errorText(message))} />}
    </div>
    {editing && <RosterDialog roster={roster} models={models} onClose={() => setEditing(false)} onSave={async workers => {
      setEditing(false)
      onRoster(workers)
      try { await api.setup(session, { workers, models }) } catch (error) { onError(errorText(error)) }
    }} />}
  </div>
}

function WorkerView({ session, worker, hidden, screenReaderMode, onClose, onError }: { session: string; worker: CommanderWorker; hidden: boolean; screenReaderMode: boolean; onClose: () => Promise<void>; onError: (error: unknown) => void }) {
  const { t } = useTranslation()
  const [view, setView] = useState<'terminal' | 'log'>(worker.terminal ? 'terminal' : 'log')
  useEffect(() => { setView(worker.terminal ? 'terminal' : 'log') }, [worker.terminal])
  const [busy, setBusy] = useState(false)
  const stop = async () => {
    setBusy(true)
    try { await window.electronAPI.commander.stop(session, worker.id) } catch (error) { onError(error) } finally { setBusy(false) }
  }
  const close = async () => { setBusy(true); try { await onClose() } finally { setBusy(false) } }
  return <div className="commander-worker command-panel" data-commander-worker={worker.id}>
    <header>
      <div className="min-w-0 flex-1"><p className="commander-worker-title"><b>{worker.id}</b> {worker.title}</p>
        <p className="commander-worker-meta"><span className="work-chip" data-status={worker.status}>{t('commander.status.' + worker.status)}</span>
          <span>{worker.name}{worker.account === 'global' ? ' · ' + t('command.agent.global') : worker.model && worker.model !== worker.name ? ' · ' + worker.model : ''}</span>
          <span>{t(worker.mode === 'terminal' ? 'commander.modeTerminal' : 'commander.modeBackground')}</span>
          <span className="work-chip" data-access={worker.access === 'write' ? 'edit' : 'read'}>{t(worker.access === 'write' ? 'companion.writable' : 'companion.readOnly')}</span>
          <span className="commander-worker-folder" title={worker.directory}>{folderLabel(worker.directory)}</span></p></div>
      {worker.terminal && <div className="commander-worker-views" role="group" aria-label={t('commander.views')}>
        <button type="button" aria-pressed={view === 'terminal'} onClick={() => setView('terminal')}><SquareTerminal size={13} aria-hidden="true" />{t('commander.viewTerminal')}</button>
        <button type="button" aria-pressed={view === 'log'} onClick={() => setView('log')}><ScrollText size={13} aria-hidden="true" />{t('commander.viewLog')}</button></div>}
      {worker.status === 'running' ? <Button size="sm" variant="outline" disabled={busy} onClick={() => void stop()}><Square size={13} className="mr-2" />{t('commander.stop')}</Button>
        : <>{worker.terminal && <Button size="sm" variant="ghost" disabled={busy} title={t('commander.closeTerminalHint')} onClick={() => void stop()}><SquareTerminal size={13} className="mr-2" />{t('commander.closeTerminal')}</Button>}
          <Button size="sm" variant="outline" disabled={busy} title={t('commander.closeAgentHint')} data-commander-close-agent onClick={() => void close()}><X size={13} className="mr-2" />{t('commander.closeAgent')}</Button></>}
    </header>
    {worker.waiting && <p className="commander-waiting" role="status"><CircleHelp size={14} aria-hidden="true" />{t('commander.waiting', { question: worker.waiting })}</p>}
    {worker.error && worker.status !== 'running' && <p className="command-problem px-4">{worker.error}</p>}
    {view === 'terminal' && worker.terminal
      ? <Suspense fallback={<div className="work-panel" role="status"><LoaderCircle size={22} className="animate-spin" /></div>}><TaskTerminal id={worker.terminal} hidden={hidden} screenReaderMode={screenReaderMode} /></Suspense>
      : <AgentLog entries={worker.entries} busy={worker.status === 'running'} empty={t('commander.noEntries')} agent={worker.name} />}
  </div>
}

function RosterDialog({ roster, models, onClose, onSave }: { roster: CommanderProfileInput[]; models: string[]; onClose: () => void; onSave: (workers: CommanderProfileInput[]) => void }) {
  const { t } = useTranslation()
  const [drafts, setDrafts] = useState<RosterDraft[]>(() => toDrafts(roster))
  const [programs, setPrograms] = useState<AgentProgram[] | null>(null)
  useEffect(() => { void window.electronAPI.orchestration.programs().then(setPrograms, () => setPrograms([])) }, [])
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}><DialogContent className="companion-settings max-h-[88vh] max-w-2xl overflow-y-auto">
    <DialogHeader><DialogTitle className="flex items-center gap-2"><Users size={18} />{t('commander.agentsTitle')}</DialogTitle><DialogDescription>{t('commander.agentsHint')}</DialogDescription></DialogHeader>
    {programs ? <CommanderRoster value={drafts} programs={programs} models={models} onChange={setDrafts} /> : <LoaderCircle size={18} className="animate-spin" />}
    <DialogFooter><Button variant="outline" onClick={onClose}>{t('common.cancel')}</Button>
      <Button disabled={!programs} onClick={() => { saveRosterPreference(localStorage, drafts); onSave(toRoster(drafts)) }}>{t('common.save')}</Button></DialogFooter>
  </DialogContent></Dialog>
}
