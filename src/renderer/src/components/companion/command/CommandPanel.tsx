import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Plus } from 'lucide-react'
import { ActivityMark } from '../ActivityMark'
import type { CommandRunsModel } from '@/hooks/useCommandRuns'
import type { ActivityState } from '@/lib/terminalActivity'
import type { CompanionSnapshot } from '@shared/companion'
import type { AgentProgram, CommandRun, RunStatus } from '@shared/orchestration'
import { RunForm } from './RunForm'
import { RunView } from './RunView'
import './command.css'

const MARKS: Record<RunStatus, ActivityState> = { planning: 'working', working: 'working', approval: 'waiting', waiting: 'idle', done: 'done', stopped: 'idle' }

/** A commander plans the work on several projects and hands its tasks to other agents. */
export function CommandPanel({ runs, snapshot, models, visible, onFolders, onError }: { runs: CommandRunsModel; snapshot: CompanionSnapshot; models: string[]; visible: boolean; onFolders: () => void; onError: (message: string) => void }) {
  const { t, i18n } = useTranslation()
  const api = window.electronAPI.orchestration
  const [selected, setSelected] = useState<string | null>(null), [run, setRun] = useState<CommandRun | null>(null), [programs, setPrograms] = useState<AgentProgram[] | null>(null)
  // Opens the newest run; '' is the form for a new one.
  const current = selected ?? (runs.loaded ? runs.runs[0]?.id ?? '' : null)
  const report = useRef(onError); report.current = onError
  useEffect(() => {
    // Programs may be installed while the application is open.
    if (visible && current === '') void api.programs().then(setPrograms).catch(reason => { setPrograms(list => list || []); report.current(String(reason)) })
  }, [visible, current, api])
  useEffect(() => {
    if (!current || !visible) return
    let latest = 0, active = true
    const read = async () => { const id = ++latest; try { const next = await api.get(current); if (active && id === latest) setRun(next) } catch (reason) { if (active && id === latest) { setSelected(null); setRun(null); report.current(reason instanceof Error ? reason.message : String(reason)) } } }
    void read()
    const stop = api.onChange(id => { if (id === current) void read() })
    return () => { active = false; stop() }
  }, [current, visible, api])
  const open = (id: string) => { if (id !== current) setRun(null); setSelected(id) }
  return <div className="command-panel" hidden={!visible}>
    <nav className="command-runs" aria-label={t('command.runs')}>
      <button type="button" className="command-new" aria-current={current === ''} onClick={() => open('')}><Plus size={15} aria-hidden="true" />{t('command.new')}</button>
      <ul>{runs.runs.map(item => <li key={item.id}><button type="button" aria-current={item.id === current} title={item.title} onClick={() => open(item.id)}>
        <span><b>{item.title}</b><ActivityMark state={MARKS[item.status]} announce={false} /></span>
        <small>{t('command.status.' + item.status)}{item.total ? ` · ${item.done}/${item.total}` : ''} · {new Date(item.createdAt).toLocaleDateString(i18n.language, { month: 'short', day: 'numeric' })}</small></button></li>)}</ul>
      {runs.error && <p role="alert" className="command-problem">{runs.error}</p>}
    </nav>
    <div className="command-main">
      {current === '' && programs && <RunForm snapshot={snapshot} models={models} programs={programs} onFolders={onFolders} onCreated={next => { setRun(next); setSelected(next.id); void runs.refresh() }} />}
      {!!current && run?.id === current && <RunView key={run.id} run={run} visible={visible} onError={onError} onRemoved={() => { setRun(null); setSelected(null); void runs.refresh() }} />}
      {(current === null || (current === '' ? !programs : run?.id !== current)) && <p className="command-note p-6">{t('common.loading')}</p>}
    </div>
  </div>
}
