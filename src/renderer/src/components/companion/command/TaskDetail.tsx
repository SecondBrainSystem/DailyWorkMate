import { lazy, Suspense, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, Check, Play, RotateCcw, Send, Square, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirmation-provider'
import type { CommandRun, CommandTask, TaskEdit } from '@shared/orchestration'
import { taskSettled } from '@shared/orchestration'
import { useErrorText } from '@/lib/errors'
import { AgentLog, AgentMarkdown } from './AgentLog'
import { PatchView } from './PatchView'
// xterm loads with the first task terminal shown.
const TaskTerminal = lazy(() => import('./TaskTerminal').then(module => ({ default: module.TaskTerminal })))

type Tab = 'terminal' | 'log' | 'result' | 'changes' | 'order'

/** One task: what it was told, what its agent does, the result and the changed files. */
export function TaskDetail({ run, task, visible, onBack, perform }: { run: CommandRun; task: CommandTask; visible: boolean; onBack: () => void; perform: (work: () => Promise<unknown>) => Promise<boolean> }) {
  const { t } = useTranslation()
  const confirm = useConfirm(visible), errorText = useErrorText()
  const api = window.electronAPI.orchestration
  const open = task.status === 'planned' || task.status === 'queued', settled = taskSettled(task)
  // A task in a terminal is watched (and answered) there while it runs.
  const [tab, setTab] = useState<Tab>(open ? 'order' : task.status === 'done' ? 'result' : task.terminal ? 'terminal' : 'log')
  useEffect(() => { if (task.terminal && task.status === 'running') setTab(current => current === 'log' ? 'terminal' : current) }, [task.terminal, task.status])
  const [patch, setPatch] = useState<{ text: string; error: string } | null>(null), [text, setText] = useState(''), [edit, setEdit] = useState<TaskEdit>({})
  const worker = run.workers.find(item => item.id === task.worker), project = run.projects.find(item => item.key === task.project)
  useEffect(() => {
    if (tab !== 'changes') return
    let current = true
    api.taskPatch(run.id, task.id).then(value => current && setPatch({ text: value, error: '' }), reason => current && setPatch({ text: '', error: errorText(reason) }))
    return () => { current = false }
  }, [tab, run.id, task.id, task.status, task.finishedAt])
  const tabs: Tab[] = [...(task.terminal ? ['terminal' as const] : []), 'log', 'result', 'changes', 'order'], usable = (value: Tab) => value === 'order' || value === 'terminal' || (value === 'changes' ? !!task.changes : value === 'result' ? !!(task.result || task.error) : !open)
  const send = async () => { const value = text.trim(); if (value && await perform(() => api.messageTask(run.id, task.id, value))) { setText(''); setTab(task.terminal ? 'terminal' : 'log') } }
  const value = { instructions: edit.instructions ?? task.instructions, worker: edit.worker ?? task.worker, access: edit.access ?? task.access, isolation: edit.isolation ?? task.isolation }
  const discard = async () => { if (await confirm(t('command.task.discardConfirm'), t('command.task.discardHint'))) void perform(() => api.discardTask(run.id, task.id)) }
  return <section className="command-detail" aria-label={task.title}>
    <header><button type="button" className="companion-icon-button" aria-label={t('command.task.back')} title={t('command.task.back')} onClick={onBack}><ArrowLeft size={16} /></button>
      <div><h3>{task.title}</h3><p>{worker?.name || task.worker} · {project?.remote ? project.remote.hostName + ':' : ''}{project?.name || task.project}{task.branch && task.worktree ? ' · ' + task.branch : ''}</p></div>
      {task.status === 'running' && <Button size="sm" variant="outline" onClick={() => void perform(() => api.cancelTask(run.id, task.id))}><Square size={13} className="mr-1.5" />{t('command.task.stop')}</Button>}
      {settled && task.status !== 'done' && <Button size="sm" variant="outline" onClick={() => void perform(() => api.retryTask(run.id, task.id)).then(done => done && setTab('log'))}><RotateCcw size={13} className="mr-1.5" />{t('command.task.retry')}</Button>}
      {task.status === 'planned' && run.status !== 'approval' && <Button size="sm" variant="outline" onClick={() => void perform(() => api.retryTask(run.id, task.id))}><Play size={13} className="mr-1.5" />{t('command.task.start')}</Button>}
    </header>
    <div className="command-detail-tabs" role="tablist" aria-label={task.title}>{tabs.map(item => <button key={item} type="button" role="tab" aria-selected={tab === item} disabled={!usable(item)} onClick={() => setTab(item)}>{t('command.task.tabs.' + item)}{item === 'changes' && task.changes && <small>{task.changes.files}</small>}</button>)}</div>
    {tab === 'terminal' && task.terminal && <Suspense fallback={<p className="command-note">{t('common.loading')}</p>}><TaskTerminal key={task.terminal} id={task.terminal} hidden={!visible} /></Suspense>}
    {tab === 'log' && <AgentLog entries={task.entries} busy={task.status === 'running'} empty={t('command.task.noLog')} agent={worker?.name || task.worker} />}
    {tab === 'result' && <div className="command-scroll" tabIndex={0}>{task.error && <p role="alert" className="command-problem">{errorText(task.error)}</p>}{task.result && <AgentMarkdown text={task.result} />}</div>}
    {tab === 'changes' && <div className="command-scroll">{!patch ? <p className="command-note">{t('common.loading')}</p> : patch.error ? <p role="alert" className="command-problem">{patch.error}</p> : <PatchView patch={patch.text} />}</div>}
    {tab === 'order' && <div className="command-scroll command-order">
      {open ? <><label>{t('command.task.worker')}<select value={value.worker} onChange={event => setEdit({ ...edit, worker: event.target.value })}>{run.workers.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <label>{t('command.task.access')}<select value={value.access} onChange={event => setEdit({ ...edit, access: event.target.value as TaskEdit['access'] })}><option value="read">{t('companion.readOnly')}</option><option value="write" disabled={!project?.writable}>{t('companion.writable')}</option></select></label>
        <label>{t('command.task.isolation')}<select value={value.isolation} disabled={value.access === 'read'} onChange={event => setEdit({ ...edit, isolation: event.target.value as TaskEdit['isolation'] })}><option value="shared">{t('command.task.shared')}</option><option value="worktree" disabled={!!project?.remote}>{t('command.task.worktree')}</option></select></label>
        <label className="is-wide">{t('command.task.instructions')}<textarea rows={10} maxLength={50000} value={value.instructions} onChange={event => setEdit({ ...edit, instructions: event.target.value })} /></label>
        <div className="is-wide"><Button size="sm" variant="outline" disabled={!Object.keys(edit).length || !value.instructions.trim()} onClick={() => void perform(() => api.editTask(run.id, task.id, edit)).then(done => done && setEdit({}))}><Check size={14} className="mr-1.5" />{t('common.save')}</Button></div></>
        : <><p className="command-note is-wide">{t(task.access === 'write' ? 'companion.writable' : 'companion.readOnly')} · {t('command.task.' + task.isolation)}{task.attempts > 1 ? ' · ' + t('command.task.attempt', { n: task.attempts }) : ''}</p><div className="is-wide"><AgentMarkdown text={task.instructions} /></div></>}
    </div>}
    {settled && task.worktree && <div className="command-apply">{task.applied ? <span><Check size={14} aria-hidden="true" />{t('command.task.applied')}</span> : <><span>{t('command.task.notApplied')}</span><Button size="sm" onClick={() => void perform(() => api.applyTask(run.id, task.id))}><Check size={14} className="mr-1.5" />{t('command.task.apply')}</Button></>}
      <Button size="sm" variant="ghost" onClick={() => void discard()}><Trash2 size={14} className="mr-1.5" />{t('command.task.discard')}</Button></div>}
    {settled && <form className="command-composer" onSubmit={event => { event.preventDefault(); void send() }}>
      <textarea rows={1} aria-label={t('command.task.message')} placeholder={t('command.task.message')} value={text} maxLength={50000} onChange={event => setText(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send() } }} />
      <button type="submit" className="companion-icon-button" aria-label={t('companion.send')} title={t('companion.send')} disabled={!text.trim()}><Send size={16} /></button></form>}
  </section>
}
