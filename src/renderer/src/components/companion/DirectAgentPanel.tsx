import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, ShieldQuestion, Send, Square, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { AgentLog } from './command/AgentLog'
import { useErrorText } from '@/lib/errors'
import type { ActivityState } from '@/lib/terminalActivity'
import type { WorkSession } from '@/lib/workSessions'
import { MAX_DIRECT_MESSAGE, type DirectAgentState } from '@shared/directAgent'
import type { AgentEntry } from '@shared/orchestration'
import './command/command.css'

const IDLE: DirectAgentState = { status: 'idle', entries: [], sessionId: '', error: '' }

/**
 * A direct Work tab with the built-in agent: its log, the message box, and a command waiting for the user's yes. The
 * turn runs in the main process, so it goes on while the tab is hidden or the view changes.
 */
export function DirectAgentPanel({ session, hidden, visible, details, name, onSession, onActivity, onError }: {
  session: WorkSession
  hidden: boolean
  /** The Work view is showing. */
  visible: boolean
  details: ReactNode
  /** The agent's name in the log: the built-in agent and its model. */
  name: string
  onSession: (sessionId: string) => void
  onActivity: (state: ActivityState) => void
  onError: (message: string) => void
}) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const api = window.electronAPI.directAgent
  const [state, setState] = useState<DirectAgentState>(IDLE)
  // A conversation saved before this run of the app; the agent takes it over with the first new message.
  const [history, setHistory] = useState<AgentEntry[]>([])
  const [text, setText] = useState(''), [busy, setBusy] = useState(false)
  // The status the tab last knew; null until the first state arrives (a turn that ended before is not news).
  const known = useRef<DirectAgentState['status'] | null>(null)
  useEffect(() => {
    let alive = true
    const load = () => api.state(session.id).then(next => { if (!alive) return; known.current ??= next.status; setState(next) }, error => console.error('[Companion] Agent state:', error))
    void load()
    const off = api.onChange(id => { if (id === session.id) void load() })
    return () => { alive = false; off() }
  }, [session.id])
  useEffect(() => {
    if (!session.sessionId) return
    let alive = true
    void api.history(session.sessionId).then(entries => { if (alive) setHistory(entries) }, error => console.error('[Companion] Agent history:', error))
    return () => { alive = false }
  }, [session.id])
  const saved = useRef(onSession); saved.current = onSession
  useEffect(() => { if (state.sessionId && state.sessionId !== session.sessionId) saved.current(state.sessionId) }, [state.sessionId])

  const shown = visible && !hidden
  // A turn that finishes while the tab is hidden stays marked until the tab is seen.
  const [unseen, setUnseen] = useState(false)
  useEffect(() => { if (shown) setUnseen(false) }, [shown])
  useEffect(() => {
    if (known.current === null) return
    if (state.status === 'done' && known.current !== 'done' && !shown) setUnseen(true)
    known.current = state.status
  }, [state.status])
  const activity: ActivityState = state.approval ? 'waiting' : state.status === 'running' ? 'working' : state.status === 'failed' ? 'error' : unseen ? 'done' : 'idle'
  const report = useRef(onActivity); report.current = onActivity
  useEffect(() => { report.current(activity) }, [activity])

  const running = state.status === 'running'
  const perform = async (action: () => Promise<unknown>) => {
    setBusy(true)
    try { await action() } catch (error) { onError(errorText(error)) } finally { setBusy(false) }
  }
  const send = async () => {
    const message = text.trim()
    if (!message || running || busy) return
    await perform(async () => {
      const next = await api.send({ session: session.id, workspaceId: session.workspaceId, groupId: session.groupId, accessScope: session.accessScope, relativePath: session.relativePath,
        account: session.program?.account === 'global' ? 'global' : 'app', model: session.model, sessionId: state.sessionId || session.sessionId, message })
      setState(next); setText('')
    })
  }
  const entries = state.entries.length ? state.entries : history
  return <div className="command-panel direct-agent" hidden={hidden} data-direct-agent={session.id}>
    <div className="companion-terminal-toolbar">{details}
      {running && <Button size="sm" variant="outline" disabled={busy} onClick={() => void perform(() => api.stop(session.id))}><Square size={13} className="mr-1.5" />{t('companion.work.agentStop')}</Button>}</div>
    <AgentLog entries={entries} busy={running} empty={t('companion.work.agentEmpty')} agent={name} />
    {state.approval && <div className="command-approval direct-agent-approval" role="alertdialog" aria-label={t('companion.work.agentApproval')}>
      <p><ShieldQuestion size={15} aria-hidden="true" /><b>{t('companion.work.agentApproval')}</b>{state.approval.folder && <span>{state.approval.folder}</span>}</p>
      <pre>{state.approval.command}</pre>
      <div><Button size="sm" disabled={busy} onClick={() => void perform(() => api.answer(session.id, state.approval!.id, true))}><Check size={14} className="mr-1.5" />{t('companion.work.agentAllow')}</Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void perform(() => api.answer(session.id, state.approval!.id, false))}><X size={14} className="mr-1.5" />{t('companion.work.agentDeny')}</Button></div></div>}
    <form className="command-composer" onSubmit={event => { event.preventDefault(); void send() }}>
      <textarea rows={2} aria-label={t('companion.work.agentMessage')} placeholder={t(running ? 'companion.work.agentBusy' : 'companion.work.agentMessage')} value={text} maxLength={MAX_DIRECT_MESSAGE}
        onChange={event => setText(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send() } }} />
      <button type="submit" className="companion-icon-button" aria-label={t('companion.send')} title={t('companion.send')} disabled={!text.trim() || running || busy}><Send size={16} /></button></form>
  </div>
}
