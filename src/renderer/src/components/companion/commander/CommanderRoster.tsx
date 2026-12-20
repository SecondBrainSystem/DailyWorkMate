import { useTranslation } from 'react-i18next'
import { Plus, Trash2 } from 'lucide-react'
import { AgentFields } from '../command/RunForm'
import { draftKey, switchKind, usesGlobalModel, type RosterDraft } from '@/lib/commandRuns'
import { GlobalModelStatus } from '../command/GlobalModelStatus'
import { MAX_COMMANDER_PROFILES } from '@shared/commander'
import type { AgentProgram } from '@shared/orchestration'
import '../command/command.css'

/**
 * The agents a commander may start: program, account, model and whether each runs in a visible terminal. With agents on
 * the global local model it shows the forced model; `onGlobalReady` tells whether they can start.
 */
export function CommanderRoster({ value, programs, models, disabled = false, onChange, onGlobalReady, globalStatus = true }: { value: RosterDraft[]; programs: AgentProgram[]; models: string[]; disabled?: boolean; onChange: (value: RosterDraft[]) => void; onGlobalReady?: (ready: boolean) => void
  /** False when the page shows the global model's status itself (the commander may use it too). */
  globalStatus?: boolean }) {
  const { t } = useTranslation()
  const set = (key: string, change: Partial<RosterDraft>) => onChange(value.map(item => item.key === key ? { ...item, ...change } : item))
  const installed = (kind: 'claude' | 'codex') => programs.some(program => program.kind === kind && program.available)
  const add = () => {
    const kind = installed('codex') ? 'codex' : installed('claude') ? 'claude' : 'builtin'
    onChange([...value, { ...switchKind({ kind: 'builtin', account: 'app', model: '' }, kind, models), key: draftKey(), name: '', note: '', mode: kind === 'builtin' ? 'background' : 'terminal' }])
  }
  return <div className="commander-roster">
    {value.map((item, index) => {
      const label = item.name || t('command.form.worker', { n: index + 1 })
      return <div key={item.key} className="command-worker" data-roster-agent>
        <div><input aria-label={t('command.form.workerName')} value={item.name} maxLength={60} disabled={disabled} placeholder={t('command.form.workerName')} onChange={event => set(item.key, { name: event.target.value })} />
          <input aria-label={t('command.form.workerNote')} value={item.note} maxLength={500} disabled={disabled} placeholder={t('command.form.workerNote')} onChange={event => set(item.key, { note: event.target.value })} />
          <button type="button" className="companion-icon-button" aria-label={t('command.form.removeWorker', { name: label })} title={t('command.form.removeWorker', { name: label })} disabled={disabled} onClick={() => onChange(value.filter(other => other !== item))}><Trash2 size={15} /></button></div>
        <div className="commander-roster-fields">
          <AgentFields value={item} programs={programs} models={models} disabled={disabled} label={label}
            onChange={choice => set(item.key, { ...choice, mode: choice.kind === 'builtin' ? 'background' : item.kind === 'builtin' ? 'terminal' : item.mode })} />
          <select aria-label={t('commander.mode', { name: label })} value={item.mode} disabled={disabled || item.kind === 'builtin'} onChange={event => set(item.key, { mode: event.target.value === 'background' ? 'background' : 'terminal' })}>
            <option value="terminal">{t('commander.modeTerminal')}</option><option value="background">{t('commander.modeBackground')}</option></select>
        </div>
      </div>
    })}
    {!value.length && <p className="command-note">{t('commander.noAgents')}</p>}
    {globalStatus && usesGlobalModel(value) && <GlobalModelStatus onReady={onGlobalReady} />}
    <button type="button" className="commander-roster-add" disabled={disabled || value.length >= MAX_COMMANDER_PROFILES} onClick={add}><Plus size={13} aria-hidden="true" />{t('command.form.addWorker')}</button>
  </div>
}
