import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CircleAlert, CircleCheck, FolderSearch, LoaderCircle, Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useErrorText } from '@/lib/errors'
import { AGENT_NAMES } from '@/lib/commandRuns'
import { useCliEnvironments } from '@/stores/cliEnvironmentStore'
import { CLI_HOME_VARIABLE, formatCliVariables, isSecretVariable, parseCliVariables, type CliAccountFound, type CliAccountKind, type CliEnvironment, type CliEnvironmentPreview, type CliKind } from '@shared/cliEnvironments'
import '../command/command.css'

const KINDS: CliAccountKind[] = ['claude', 'codex', 'other']
/** Command-line AIs with accounts of their own, as suggestions for the start command. */
const OTHER_PROGRAMS = ['opencode', 'gemini', 'qwen', 'kilo']
const windows = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent)
/** A setting as it is typed in a terminal; for Claude Code and Codex, a sign-in folder named after the account. */
const example = (kind: CliAccountKind, account = '') => {
  const folder = account.trim().replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'work'
  const [name, value] = kind === 'other' ? ['GEMINI_API_KEY', '…'] : [CLI_HOME_VARIABLE[kind], (windows ? '$env:USERPROFILE\\' : '$HOME/') + (kind === 'codex' ? '.codex-' : '.claude-') + folder]
  return windows ? `$env:${name} = "${value}"` : `export ${name}="${value}"`
}
interface Draft { id: string; kind: CliAccountKind; name: string; text: string; setup: string; command: string }
const draftOf = (account: CliEnvironment): Draft => ({ id: account.id, kind: account.kind, name: account.name, text: formatCliVariables(account.variables), setup: account.setup ?? '', command: account.command ?? '' })
const blank = (kind: CliAccountKind): Draft => ({ id: '', kind, name: '', text: '', setup: '', command: '' })

/**
 * The one place that edits AI accounts: what is set before Claude Code, Codex or another command-line AI starts, typed
 * or pasted as in a terminal, with what it sets and whether the sign-in folder it chooses is signed in. Terminals, Work
 * sessions, the commander and its agents all choose from this list.
 */
export function AccountsDialog({ kind, selected, onClose, onPick }: {
  /** Only this program's accounts (for an agent being set up). */
  kind?: CliKind; selected?: string; onClose: () => void
  /** The account saved last, to use for the agent being set up. Without it the dialog stays open after saving. */
  onPick?: (id: string) => void
}) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const list = useCliEnvironments(state => state.list), overview = useCliEnvironments(state => state.overview)
  useEffect(() => { if (!list) void useCliEnvironments.getState().load(); void useCliEnvironments.getState().inspect() }, [])
  const kinds = kind ? [kind] : KINDS
  const accounts = useMemo(() => (list ?? []).filter(item => kinds.includes(item.kind)), [list, kind])
  const found = (overview?.found ?? []).filter(item => kinds.includes(item.kind))
  const [draft, setDraft] = useState<Draft>(() => { const start = accounts.find(item => item.id === selected) ?? accounts[0]; return start ? draftOf(start) : blank(kind ?? 'claude') })
  const set = (change: Partial<Draft>) => { setDraft(current => ({ ...current, ...change })); setSaved(false); setError('') }
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [confirming, setConfirming] = useState(false), [saved, setSaved] = useState(false)
  const [preview, setPreview] = useState<CliEnvironmentPreview | null>(null)
  const current = accounts.find(item => item.id === draft.id)
  const parsed = useMemo(() => parseCliVariables(draft.text), [draft.text])
  const open = (next: Draft) => { setDraft(next); setError(''); setConfirming(false); setSaved(false) }
  const programName = (value: CliAccountKind) => value === 'other' ? t('accounts.other') : AGENT_NAMES[value]
  // What the variables set on this computer, read a moment after typing stops.
  useEffect(() => {
    if (parsed.errors.length || !window.electronAPI?.cliEnvironments) { setPreview(null); return }
    let live = true
    const timer = setTimeout(() => {
      window.electronAPI.cliEnvironments.preview(draft.kind === 'other' ? 'codex' : draft.kind, parsed.variables).then(result => { if (live) setPreview(result) }, () => { if (live) setPreview(null) })
    }, 300)
    return () => { live = false; clearTimeout(timer) }
  }, [draft.kind, parsed, overview])
  const something = !!parsed.variables.length || !!draft.setup.trim() || !!draft.command.trim()
  const ready = !!draft.name.trim() && something && !parsed.errors.length
  const save = async () => {
    if (!ready || busy) return
    setBusy(true); setError('')
    try {
      const account = await useCliEnvironments.getState().save({ ...(current ? { id: current.id } : {}), kind: draft.kind, name: draft.name.trim(), variables: parsed.variables,
        ...(draft.setup.trim() ? { setup: draft.setup } : {}), ...(draft.command.trim() ? { command: draft.command } : {}) })
      if (onPick) { onPick(account.id); onClose(); return }
      open(draftOf(account)); setSaved(true)
    } catch (reason) { setError(errorText(reason)) }
    setBusy(false)
  }
  const remove = async () => {
    if (!current || busy) return
    if (!confirming) { setConfirming(true); return }
    setBusy(true); setError('')
    try { await useCliEnvironments.getState().remove(current.id); const next = accounts.find(item => item.id !== current.id); open(next ? draftOf(next) : blank(current.kind)) }
    catch (reason) { setError(errorText(reason)) }
    finally { setBusy(false) }
  }
  const adopt = (item: CliAccountFound) => open({ ...blank(item.kind), name: item.name, text: formatCliVariables(item.variables) })
  const home = draft.kind === 'other' ? undefined : preview?.home
  const hasKey = parsed.variables.some(item => item.value && isSecretVariable(item.name))
  return <Dialog open onOpenChange={value => { if (!value) onClose() }}><DialogContent className="companion-settings max-w-3xl" data-ai-accounts>
    <DialogHeader><DialogTitle>{kind ? t('accounts.titleFor', { program: AGENT_NAMES[kind] }) : t('accounts.title')}</DialogTitle>
      <DialogDescription>{t('accounts.hint')}</DialogDescription></DialogHeader>
    <div className="cli-env">
      <nav className="cli-env-list" aria-label={t('accounts.list')}>
        {kinds.map(item => { const mine = accounts.filter(account => account.kind === item); return !!mine.length && <div key={item} role="group" aria-label={programName(item)}>
          <h3>{programName(item)}</h3>
          {mine.map(account => <button key={account.id} type="button" aria-pressed={account.id === draft.id} onClick={() => open(draftOf(account))}><span>{account.name}</span></button>)}
        </div> })}
        <button type="button" className="cli-env-add" aria-pressed={!draft.id} onClick={() => open(blank(kind ?? draft.kind))}><Plus size={13} aria-hidden="true" /><span>{t('accounts.add')}</span></button>
        {!!found.length && <div role="group" aria-label={t('accounts.found')} data-accounts-found>
          <h3>{t('accounts.found')}</h3>
          {found.map(item => <button key={item.path} type="button" title={item.path} aria-pressed={false} onClick={() => adopt(item)}><FolderSearch size={13} aria-hidden="true" /><span>{item.name}</span><small>{AGENT_NAMES[item.kind]}</small></button>)}
        </div>}
      </nav>
      <div className="cli-env-editor">
        <div className="cli-env-head">
          {!kind && <label className="companion-field">{t('accounts.program')}
            <select value={draft.kind} onChange={event => set({ kind: event.target.value as CliAccountKind })}>{KINDS.map(item => <option key={item} value={item}>{programName(item)}</option>)}</select></label>}
          <label className="companion-field">{t('accounts.name')}
            <input value={draft.name} maxLength={60} autoFocus={!current} placeholder={t('accounts.namePlaceholder')} onChange={event => set({ name: event.target.value })} /></label>
        </div>
        <label className="companion-field">{t('accounts.variables')}
          <textarea rows={3} spellCheck={false} value={draft.text} placeholder={example(draft.kind, draft.name)} onChange={event => set({ text: event.target.value })} /></label>
        {draft.kind !== 'other' && !draft.text.trim() && <button type="button" className="cli-env-fill" onClick={() => set({ text: example(draft.kind, draft.name) })}><Plus size={13} aria-hidden="true" />{t('accounts.fill')}</button>}
        <p className="work-kind-note">{t('accounts.syntax')}</p>
        {parsed.errors.map(item => <p key={item} className="command-problem">{errorText(item)}</p>)}
        {preview && !!preview.variables.length && <div className="cli-env-preview" aria-label={t('accounts.preview')}>
          {preview.variables.map((item, index) => <p key={item.name + index}><b>{item.name}</b> {item.unset ? <i>{t('accounts.unset')}</i> : <code>{isSecretVariable(item.name) ? '••••••' + item.value.slice(-4) : item.value}</code>}</p>)}
        </div>}
        {home && !hasKey && <p className="cli-env-home" data-state={home.signedIn ? 'ok' : 'warn'}>
          {home.signedIn ? <CircleCheck size={14} aria-hidden="true" /> : <CircleAlert size={14} aria-hidden="true" />}
          <span>{!home.exists ? t('accounts.missing', { path: home.path })
            : home.signedIn ? t('accounts.signedIn', { path: home.path })
            : home.signedIn === null ? t('accounts.keychain', { path: home.path })
            : t('accounts.signedOut', { path: home.path })}
            {!home.custom && ' ' + t('accounts.defaultHome', { name: home.name })}</span></p>}
        <label className="companion-field">{t('accounts.setup')}
          <textarea rows={2} spellCheck={false} value={draft.setup} placeholder="conda activate ai" onChange={event => set({ setup: event.target.value })} /></label>
        <label className="companion-field">{t('accounts.command')}
          <input value={draft.command} maxLength={1000} spellCheck={false} placeholder={draft.kind === 'other' ? 'gemini' : draft.kind} list={draft.kind === 'other' ? 'ai-account-programs' : undefined} onChange={event => set({ command: event.target.value })} /></label>
        <datalist id="ai-account-programs">{OTHER_PROGRAMS.map(item => <option key={item} value={item} />)}</datalist>
        <p className="work-kind-note">{t(draft.kind === 'other' ? 'accounts.terminalOnlyOther' : 'accounts.terminalOnly', { command: draft.kind })}</p>
        {error && <p role="alert" className="command-problem">{error}</p>}
      </div>
    </div>
    <DialogFooter>
      {current && <Button variant="outline" className="mr-auto" disabled={busy} onClick={() => { void remove() }}><Trash2 size={14} className="mr-2" />{t(confirming ? 'accounts.confirmRemove' : 'accounts.remove')}</Button>}
      {saved && <span className="cli-env-saved" role="status"><CircleCheck size={14} aria-hidden="true" />{t('accounts.saved')}</span>}
      <Button variant="outline" onClick={onClose}>{t(onPick ? 'common.cancel' : 'common.close')}</Button>
      <Button data-save-account disabled={!ready || busy} onClick={() => { void save() }}>{busy && <LoaderCircle size={14} className="mr-2 animate-spin" />}{t(onPick ? 'accounts.saveAndUse' : 'accounts.save')}</Button>
    </DialogFooter>
  </DialogContent></Dialog>
}
