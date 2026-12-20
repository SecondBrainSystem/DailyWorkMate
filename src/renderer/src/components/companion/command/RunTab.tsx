import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { LoaderCircle, Network, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useErrorText } from '@/lib/errors'
import type { CompanionSnapshot } from '@shared/companion'
import type { AgentProgram, CommandRun } from '@shared/orchestration'
import { RunForm } from './RunForm'
import { RunView } from './RunView'
import './command.css'

/**
 * A commander's Work tab: the form for a new run until it starts, then the run. The run is kept by the main process and
 * goes on when the tab closes; "Recent sessions" opens it again.
 */
export function RunTab({ runId, snapshot, models, visible, focus, onStarted, onRemoved, onClose, onFolders, onError }: {
  runId: string; snapshot: CompanionSnapshot; models: string[]; visible: boolean
  /** A task the agent board asked to show. */
  focus?: { task: string; nonce: number }
  onStarted: (run: CommandRun) => void; onRemoved: () => void; onClose: () => void; onFolders: () => void; onError: (message: string) => void
}) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const api = window.electronAPI.orchestration
  const [run, setRun] = useState<CommandRun | null>(null), [gone, setGone] = useState(''), [programs, setPrograms] = useState<AgentProgram[] | null>(null)
  const report = useRef(onError); report.current = onError
  useEffect(() => {
    // Programs may be installed while the application is open.
    if (visible && !runId) void api.programs().then(setPrograms).catch(reason => { setPrograms(list => list || []); report.current(errorText(reason)) })
  }, [visible, runId, api])
  useEffect(() => {
    if (!runId || !visible) return
    let latest = 0, active = true
    const read = async () => {
      const id = ++latest
      try { const next = await api.get(runId); if (active && id === latest) { setRun(next); setGone('') } }
      catch (reason) { if (active && id === latest) { setRun(null); setGone(errorText(reason)) } }
    }
    void read()
    const stop = api.onChange(id => { if (id === runId) void read() })
    return () => { active = false; stop() }
  }, [runId, visible, api])
  return <div className="command-panel command-tab" hidden={!visible}>
    <div className="command-main">
      {!runId && (programs ? <RunForm snapshot={snapshot} models={models} programs={programs} onFolders={onFolders} onCreated={next => { setRun(next); onStarted(next) }} />
        : <p className="command-note p-6">{t('common.loading')}</p>)}
      {!!runId && run?.id === runId && <RunView key={run.id} run={run} visible={visible} focus={focus} onError={onError} onRemoved={onRemoved} />}
      {!!runId && run?.id !== runId && (gone ? <div className="work-panel"><Network size={28} /><p>{t('command.run.gone')}</p><p className="command-note">{gone}</p>
        <Button size="sm" variant="outline" onClick={onClose}><X size={14} className="mr-2" />{t('companion.work.closeTab')}</Button></div>
        : <div className="work-panel" role="status"><LoaderCircle size={22} className="animate-spin" /></div>)}
    </div>
  </div>
}
