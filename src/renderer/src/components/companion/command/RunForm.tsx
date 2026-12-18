import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Folder, FolderCog, LoaderCircle, Plus, Send, Server, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { AGENT_NAMES, choiceProblem, defaultAgents, draftKey, OWN_MODELS, readPreferences, savePreferences, switchKind, type CommandDraft, type WorkerDraft } from '@/lib/commandRuns'
import { useErrorText } from '@/lib/errors'
import { useSshStore } from '@/stores/sshStore'
import type { CompanionSnapshot } from '@shared/companion'
import { MAX_CONCURRENCY, MAX_RUN_PROJECTS, MAX_WORKERS, type AgentChoice, type AgentKind, type AgentProgram, type CommandRun } from '@shared/orchestration'

const KINDS: AgentKind[] = ['claude', 'codex', 'builtin']

/** One agent: the program, whose account it uses and the model. */
function AgentFields({ value, programs, models, disabled, label, onChange }: { value: AgentChoice; programs: AgentProgram[]; models: string[]; disabled: boolean; label: string; onChange: (value: AgentChoice) => void }) {
  const { t } = useTranslation()
  const installed = (kind: AgentKind) => kind === 'builtin' || programs.some(program => program.kind === kind && program.available)
  const name = (kind: AgentKind) => kind === 'builtin' ? t('command.agent.builtin') : AGENT_NAMES[kind]
  const problem = choiceProblem(value, programs), own = value.account === 'own' && value.kind !== 'builtin'
  return <div className="command-agent-fields">
    <select aria-label={t('command.agent.kind', { name: label })} value={value.kind} disabled={disabled} onChange={event => onChange(switchKind(value, event.target.value as AgentKind, models))}>
      {KINDS.map(kind => <option key={kind} value={kind} disabled={!installed(kind) && kind !== value.kind}>{name(kind)}{installed(kind) ? '' : t('companion.work.notInstalled')}</option>)}</select>
    {value.kind !== 'builtin' && <select aria-label={t('command.agent.account', { name: label })} value={value.account} disabled={disabled} onChange={event => onChange(event.target.value === 'own' ? { ...value, account: 'own', model: '' } : { ...value, account: 'app', model: models[0] || '' })}>
      <option value="own">{t('command.agent.own')}</option><option value="app">{t('command.agent.app')}</option></select>}
    {own ? <><input aria-label={t('command.agent.model', { name: label })} list={'command-models-' + value.kind} value={value.model} maxLength={300} spellCheck={false} disabled={disabled} placeholder={t('command.agent.defaultModel')} onChange={event => onChange({ ...value, model: event.target.value })} />
      <datalist id={'command-models-' + value.kind}>{OWN_MODELS[value.kind].map(model => <option key={model} value={model} />)}</datalist></>
      : <select aria-label={t('command.agent.model', { name: label })} value={value.model} disabled={disabled} onChange={event => onChange({ ...value, model: event.target.value })}>
        <option value="" disabled>{t('command.agent.chooseModel')}</option>{value.model && !models.includes(value.model) && <option value={value.model}>{value.model}</option>}{models.map(model => <option key={model} value={model}>{model}</option>)}</select>}
    {problem && <p className="command-problem">{t(problem === 'model' ? 'command.agent.modelMissing' : 'command.agent.missing', { name: name(value.kind) })}</p>}
  </div>
}

/** Sets up a run: the goal, the projects, the commander and its workers. */
export function RunForm({ snapshot, models, programs, onFolders, onCreated }: { snapshot: CompanionSnapshot; models: string[]; programs: AgentProgram[]; onFolders: () => void; onCreated: (run: CommandRun) => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const hosts = useSshStore(state => state.hosts)
  useEffect(() => { if (snapshot.remoteWorkspaces?.length) useSshStore.getState().start() }, [snapshot.remoteWorkspaces?.length])
  const [draft, setDraft] = useState<CommandDraft>(() => ({ goal: '', workspaceIds: [], ...(readPreferences(localStorage) || defaultAgents(programs, models, { builtin: t('command.agent.builtin') })) }))
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const set = (change: Partial<CommandDraft>) => setDraft(current => ({ ...current, ...change }))
  const projects = useMemo(() => [...snapshot.workspaces.map(item => ({ ...item, server: '' })), ...(snapshot.remoteWorkspaces || []).map(item => ({ ...item, server: hosts.find(host => host.id === item.hostId)?.name || 'SSH' }))], [snapshot, hosts])
  const chosen = draft.workspaceIds.filter(id => projects.some(project => project.id === id))
  const toggle = (id: string) => set({ workspaceIds: chosen.includes(id) ? chosen.filter(item => item !== id) : [...chosen, id] })
  const groups = (snapshot.groups || []).map(group => ({ ...group, members: group.workspaceIds.filter(id => projects.some(project => project.id === id)) })).filter(group => group.members.length)
  const worker = (key: string, change: Partial<WorkerDraft>) => set({ workers: draft.workers.map(item => item.key === key ? { ...item, ...change } : item) })
  const add = () => set({ workers: [...draft.workers, { ...switchKind(draft.commander, 'builtin', models), key: draftKey(), name: '', note: '' }] })
  const problems = [draft.commander, ...draft.workers].some(item => choiceProblem(item, programs))
  const ready = !!draft.goal.trim() && !!chosen.length && chosen.length <= MAX_RUN_PROJECTS && !!draft.workers.length && !problems
  const start = async () => {
    if (!ready || busy) return
    setBusy(true); setError('')
    try {
      savePreferences(localStorage, draft)
      onCreated(await window.electronAPI.orchestration.create({ ...draft, goal: draft.goal.trim(), workspaceIds: chosen, workers: draft.workers.map(({ key: _key, ...item }) => ({ ...item, name: item.name.trim() || (item.kind === 'builtin' ? item.model : AGENT_NAMES[item.kind]) })) }))
    } catch (reason) { setError(errorText(reason)); setBusy(false) }
  }
  return <form className="command-form" onSubmit={event => { event.preventDefault(); void start() }}>
    <header><h2>{t('command.form.title')}</h2><p>{t('command.form.hint')}</p></header>
    <section><h3><label htmlFor="command-goal">{t('command.form.goal')}</label></h3>
      <textarea id="command-goal" autoFocus rows={5} maxLength={100000} value={draft.goal} disabled={busy} placeholder={t('command.form.goalPlaceholder')} onChange={event => set({ goal: event.target.value })}
        onKeyDown={event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) { event.preventDefault(); void start() } }} /></section>
    <section><h3>{t('command.form.projects')}<button type="button" onClick={onFolders}><FolderCog size={13} aria-hidden="true" />{t('command.form.manage')}</button></h3>
      {!projects.length ? <p className="command-note">{t('command.form.noProjects')}</p> : <>
        {!!groups.length && <div className="command-groups">{groups.map(group => <button key={group.id} type="button" disabled={busy} aria-pressed={group.members.every(id => chosen.includes(id))} onClick={() => set({ workspaceIds: group.members.every(id => chosen.includes(id)) ? chosen.filter(id => !group.members.includes(id)) : [...new Set([...chosen, ...group.members])] })}>{group.name} · {group.members.length}</button>)}</div>}
        <div className="command-projects">{projects.map(project => <label key={project.id} title={project.path}><input type="checkbox" checked={chosen.includes(project.id)} disabled={busy} onChange={() => toggle(project.id)} />
          {project.server ? <Server size={14} aria-hidden="true" /> : <Folder size={14} aria-hidden="true" />}<span><b>{project.name}</b><small>{project.server ? project.server + ':' : ''}{project.path}</small></span>
          <span className="work-chip" data-access={project.writable ? 'edit' : 'read'}>{t(project.writable ? 'companion.writable' : 'companion.readOnly')}</span></label>)}</div></>}
      {chosen.length > MAX_RUN_PROJECTS && <p className="command-problem">{t('command.form.tooMany', { max: MAX_RUN_PROJECTS })}</p>}</section>
    <section><h3>{t('command.form.commander')}</h3><p className="command-note">{t('command.form.commanderHint')}</p>
      <AgentFields value={draft.commander} programs={programs} models={models} disabled={busy} label={t('command.form.commander')} onChange={commander => set({ commander })} /></section>
    <section><h3>{t('command.form.workers')}<button type="button" disabled={busy || draft.workers.length >= MAX_WORKERS} onClick={add}><Plus size={13} aria-hidden="true" />{t('command.form.addWorker')}</button></h3><p className="command-note">{t('command.form.workersHint')}</p>
      {draft.workers.map((item, index) => { const label = item.name || t('command.form.worker', { n: index + 1 }); return <div key={item.key} className="command-worker">
        <div><input aria-label={t('command.form.workerName')} value={item.name} maxLength={60} disabled={busy} placeholder={t('command.form.workerName')} onChange={event => worker(item.key, { name: event.target.value })} />
          <input aria-label={t('command.form.workerNote')} value={item.note} maxLength={500} disabled={busy} placeholder={t('command.form.workerNote')} onChange={event => worker(item.key, { note: event.target.value })} />
          <button type="button" className="companion-icon-button" aria-label={t('command.form.removeWorker', { name: label })} title={t('command.form.removeWorker', { name: label })} disabled={busy || draft.workers.length === 1} onClick={() => set({ workers: draft.workers.filter(other => other !== item) })}><Trash2 size={15} /></button></div>
        <AgentFields value={item} programs={programs} models={models} disabled={busy} label={label} onChange={value => worker(item.key, value)} /></div> })}</section>
    <section className="command-options">
      <label>{t('command.form.concurrency')}<select value={draft.concurrency} disabled={busy} onChange={event => set({ concurrency: Number(event.target.value) })}>{Array.from({ length: MAX_CONCURRENCY }, (_, index) => <option key={index} value={index + 1}>{index + 1}</option>)}</select></label>
      <label><input type="checkbox" checked={draft.autoStart} disabled={busy} onChange={event => set({ autoStart: event.target.checked })} /><span>{t('command.form.autoStart')}<small>{t('command.form.autoStartHint')}</small></span></label></section>
    <p className="command-note">{t('command.form.risk')}</p>
    {error && <p role="alert" className="command-problem">{error}</p>}
    <footer><Button type="submit" disabled={!ready || busy}>{busy ? <LoaderCircle size={15} className="mr-2 animate-spin" /> : <Send size={15} className="mr-2" />}{t('command.form.start')}</Button></footer>
  </form>
}
