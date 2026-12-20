import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, CheckCircle2, Circle, CircleAlert, CircleSlash, Clock3, LoaderCircle, Play, Send, Square, Trash2, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirmation-provider'
import { AGENT_NAMES, elapsed } from '@/lib/commandRuns'
import type { CommandRun, CommandTask } from '@shared/orchestration'
import { useErrorText } from '@/lib/errors'
import { AgentLog, AgentMarkdown } from './AgentLog'
import { TaskDetail } from './TaskDetail'

const ICONS = { planned: Circle, queued: Clock3, running: LoaderCircle, done: CheckCircle2, failed: CircleAlert, cancelled: CircleSlash }
const tokens = (value: number) => value < 1000 ? String(value) : (value / 1000).toFixed(value < 10000 ? 1 : 0) + 'k'

function TaskRow({ run, task, now, onOpen }: { run: CommandRun; task: CommandTask; now: number; onOpen: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const Icon = ICONS[task.status], worker = run.workers.find(item => item.id === task.worker), project = run.projects.find(item => item.key === task.project)
  return <li><button type="button" className={'command-task is-' + task.status} onClick={onOpen}>
    <Icon size={16} className={task.status === 'running' ? 'animate-spin' : ''} aria-hidden="true" />
    <span className="command-task-main"><b><span className="sr-only">{t('command.taskStatus.' + task.status)}: </span>{task.title}</b>
      <small><span>{worker?.name || task.worker}</span><span>{project?.name || task.project}</span>{task.access === 'read' && <span>{t('companion.readOnly')}</span>}{task.isolation === 'worktree' && <span>{t('command.task.copy')}</span>}
        {!!task.dependsOn.length && <span>{t('command.task.after', { names: task.dependsOn.join(', ') })}</span>}</small>
      {task.status === 'failed' && task.error && <small className="is-error">{errorText(task.error).split('\n')[0]}</small>}</span>
    <span className="command-task-side"><small>{task.id}</small>{!!task.startedAt && <small>{elapsed(task, now)}</small>}
      {task.changes && !!task.changes.files && <small><b className="is-add">+{task.changes.additions}</b> <b className="is-remove">−{task.changes.deletions}</b></small>}</span>
  </button></li>
}

/** One run: the talk with the commander on the left, its tasks or one of them on the right. */
export function RunView({ run, visible, focus, onRemoved, onError }: { run: CommandRun; visible: boolean; focus?: { task: string; nonce: number }; onRemoved: () => void; onError: (message: string) => void }) {
  const { t } = useTranslation()
  const confirm = useConfirm(visible), errorText = useErrorText()
  const api = window.electronAPI.orchestration
  const [taskId, setTaskId] = useState(''), [text, setText] = useState(''), [now, setNow] = useState(Date.now()), [side, setSide] = useState<'talk' | 'tasks'>('talk')
  const task = run.tasks.find(item => item.id === taskId), running = run.tasks.filter(item => item.status === 'running').length
  const commander = run.commander.kind === 'builtin' ? run.commander.model : AGENT_NAMES[run.commander.kind]
  useEffect(() => { if (!running || !visible) return; const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer) }, [running, visible])
  // The agent board opens a task: show it.
  useEffect(() => { if (focus && run.tasks.some(item => item.id === focus.task)) { setTaskId(focus.task); setSide('tasks') } }, [focus?.nonce])
  // Where only one side fits, show the plan that waits for an answer.
  useEffect(() => { if (run.status === 'approval') setSide('tasks') }, [run.status])
  const perform = async (work: () => Promise<unknown>) => { try { await work(); return true } catch (reason) { onError(errorText(reason)); return false } }
  const approval = run.status === 'approval', active = run.commanderBusy || !!running || run.tasks.some(item => item.status === 'queued')
  const send = async () => {
    const value = text.trim()
    if (value && await perform(() => approval ? api.reject(run.id, value) : api.send(run.id, value))) setText('')
  }
  const remove = async () => {
    const copies = run.tasks.filter(item => item.worktree && !item.applied).length
    if (await confirm(t('command.run.removeConfirm', { name: run.title }), copies ? t('command.run.removeCopies', { count: copies }) : t('command.run.removeHint')) && await perform(() => api.remove(run.id))) onRemoved()
  }
  const usage = [run.usage, ...run.tasks.map(item => item.usage)].reduce((sum, item) => ({ input: sum.input + (item?.input || 0), output: sum.output + (item?.output || 0) }), { input: 0, output: 0 })
  return <div className="command-run" data-side={side} data-run-status={run.status}>
    <header><div><h2 title={run.goal}>{run.title}</h2><p><span className={'command-status is-' + run.status}>{t('command.status.' + run.status)}</span>{run.projects.map(project => <span key={project.key} title={project.path}>{project.remote ? project.remote.hostName + ':' : ''}{project.name}</span>)}
      {!!(usage.input + usage.output) && <span title={t('command.run.usageHint')}>{t('command.run.usage', { input: tokens(usage.input), output: tokens(usage.output) })}</span>}</p></div>
      <div className="command-side-switch" role="group" aria-label={t('command.run.show')}><button type="button" aria-pressed={side === 'talk'} onClick={() => setSide('talk')}>{t('command.run.talk')}</button><button type="button" aria-pressed={side === 'tasks'} onClick={() => setSide('tasks')}>{t('command.run.tasks')} {run.tasks.length}</button></div>
      {active && <Button size="sm" variant="outline" onClick={() => void perform(() => api.stop(run.id))}><Square size={13} className="mr-1.5" />{t('command.run.stop')}</Button>}
      {!active && run.status === 'stopped' && run.tasks.some(item => item.status === 'planned') && <Button size="sm" variant="outline" onClick={() => void perform(() => api.approve(run.id))}><Play size={13} className="mr-1.5" />{t('command.run.resume')}</Button>}
      <button type="button" className="companion-icon-button" aria-label={t('command.run.remove')} title={t('command.run.remove')} onClick={() => void remove()}><Trash2 size={16} /></button></header>
    <div className="command-columns">
      <section className="command-talk" aria-label={t('command.run.talk')}>
        <AgentLog entries={run.entries} busy={run.commanderBusy} empty={t('command.run.noTalk')} agent={commander} />
        {run.error && <p role="alert" className="command-problem">{errorText(run.error)}</p>}
        <form className="command-composer" onSubmit={event => { event.preventDefault(); void send() }}>
          <textarea rows={2} aria-label={t(approval ? 'command.run.change' : 'command.run.message')} placeholder={t(approval ? 'command.run.change' : run.commanderBusy ? 'command.run.later' : 'command.run.message')} value={text} maxLength={100000} onChange={event => setText(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send() } }} />
          <button type="submit" className="companion-icon-button" aria-label={t('companion.send')} title={t('companion.send')} disabled={!text.trim()}><Send size={16} /></button></form>
      </section>
      {task ? <TaskDetail key={task.id} run={run} task={task} visible={visible} perform={perform} onBack={() => setTaskId('')} />
        : <section className="command-tasks" aria-label={t('command.run.tasks')}>
          {approval && <div className="command-approval" role="status"><p><b>{t('command.run.approve')}</b>{t('command.run.approveHint')}</p><div><Button size="sm" onClick={() => void perform(() => api.approve(run.id))}><Check size={14} className="mr-1.5" />{t('command.run.approveButton')}</Button>
            <Button size="sm" variant="outline" onClick={() => void perform(() => api.reject(run.id, ''))}><X size={14} className="mr-1.5" />{t('command.run.reject')}</Button></div></div>}
          <div className="command-scroll">
            {run.report && <div className="command-final"><h3>{t('command.run.report')}</h3><AgentMarkdown text={run.report} /></div>}
            {run.plan && <details className="command-plan" open={!run.report}><summary>{t('command.run.plan')}</summary><AgentMarkdown text={run.plan} /></details>}
            {run.tasks.length ? <ol>{run.tasks.map(item => <TaskRow key={item.id} run={run} task={item} now={now} onOpen={() => setTaskId(item.id)} />)}</ol> : <p className="command-note">{t(run.commanderBusy ? 'command.run.planning' : 'command.run.noTasks')}</p>}
          </div></section>}
    </div>
  </div>
}
