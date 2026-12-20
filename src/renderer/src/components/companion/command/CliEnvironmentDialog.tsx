import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CircleAlert, CircleCheck, LoaderCircle, Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useErrorText } from '@/lib/errors'
import { AGENT_NAMES } from '@/lib/commandRuns'
import { useCliEnvironments } from '@/stores/cliEnvironmentStore'
import { CLI_HOME_VARIABLE, formatCliVariables, parseCliVariables, type CliEnvironmentPreview, type CliKind } from '@shared/cliEnvironments'

const NEW = ''
const windows = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent)
/** Values that look like keys are not shown in full. */
const secret = (name: string) => /KEY|TOKEN|SECRET|PASSWORD|AUTH/i.test(name)
const example = (kind: CliKind) => {
  const name = CLI_HOME_VARIABLE[kind], folder = kind === 'codex' ? '.codex-work' : '.claude-work'
  return windows ? `$env:${name} = "$env:USERPROFILE\\${folder}"` : `export ${name}="$HOME/${folder}"`
}

/**
 * Edits the launch environments of Claude Code or Codex: named sets of variables, typed or pasted as in a terminal,
 * with what they set and whether the sign-in folder they choose is signed in.
 */
export function CliEnvironmentDialog({ kind, selected, onClose, onPick }: { kind: CliKind; selected?: string; onClose: () => void
  /** The environment saved last, to use for the agent being set up. */
  onPick: (id: string) => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const list = useCliEnvironments(state => state.list)
  const mine = useMemo(() => (list ?? []).filter(item => item.kind === kind), [list, kind])
  const [editing, setEditing] = useState<string>(() => selected && mine.some(item => item.id === selected) ? selected : mine[0]?.id ?? NEW)
  const current = mine.find(item => item.id === editing)
  const [name, setName] = useState(current?.name ?? '')
  const [text, setText] = useState(current ? formatCliVariables(current.variables) : '')
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [confirming, setConfirming] = useState(false)
  const [preview, setPreview] = useState<CliEnvironmentPreview | null>(null)
  const parsed = useMemo(() => parseCliVariables(text), [text])
  const open = (id: string) => {
    const item = mine.find(entry => entry.id === id)
    setEditing(id); setName(item?.name ?? ''); setText(item ? formatCliVariables(item.variables) : ''); setError(''); setConfirming(false)
  }
  // What the variables set on this computer, read a moment after typing stops.
  useEffect(() => {
    if (parsed.errors.length || !window.electronAPI?.cliEnvironments) { setPreview(null); return }
    let live = true
    const timer = setTimeout(() => {
      window.electronAPI.cliEnvironments.preview(kind, parsed.variables).then(result => { if (live) setPreview(result) }, () => { if (live) setPreview(null) })
    }, 300)
    return () => { live = false; clearTimeout(timer) }
  }, [kind, parsed])
  const ready = !!name.trim() && !!parsed.variables.length && !parsed.errors.length
  const save = async () => {
    if (!ready || busy) return
    setBusy(true); setError('')
    try {
      const saved = await useCliEnvironments.getState().save({ ...(current ? { id: current.id } : {}), kind, name: name.trim(), variables: parsed.variables })
      onPick(saved.id); onClose()
    } catch (reason) { setError(errorText(reason)); setBusy(false) }
  }
  const remove = async () => {
    if (!current || busy) return
    if (!confirming) { setConfirming(true); return }
    setBusy(true); setError('')
    try { await useCliEnvironments.getState().remove(current.id); open(mine.find(item => item.id !== current.id)?.id ?? NEW) }
    catch (reason) { setError(errorText(reason)) }
    finally { setBusy(false) }
  }
  const home = preview?.home
  return <Dialog open onOpenChange={value => { if (!value) onClose() }}><DialogContent className="companion-settings max-w-2xl" data-cli-environments>
    <DialogHeader><DialogTitle>{t('command.environment.title', { program: AGENT_NAMES[kind] })}</DialogTitle>
      <DialogDescription>{t('command.environment.hint', { program: AGENT_NAMES[kind], name: CLI_HOME_VARIABLE[kind] })}</DialogDescription></DialogHeader>
    <div className="cli-env">
      <nav className="cli-env-list" aria-label={t('command.environment.list')}>
        {mine.map(item => <button key={item.id} type="button" aria-pressed={item.id === editing} onClick={() => open(item.id)}>{item.name}</button>)}
        <button type="button" aria-pressed={editing === NEW} onClick={() => open(NEW)}><Plus size={13} aria-hidden="true" />{t('command.environment.add')}</button>
      </nav>
      <div className="cli-env-editor">
        <label className="companion-field">{t('command.environment.name')}
          <input value={name} maxLength={60} autoFocus={!current} placeholder={t('command.environment.namePlaceholder')} onChange={event => setName(event.target.value)} /></label>
        <label className="companion-field">{t('command.environment.variables')}
          <textarea rows={5} spellCheck={false} value={text} placeholder={example(kind)} onChange={event => setText(event.target.value)} /></label>
        <p className="work-kind-note">{t('command.environment.syntax')}</p>
        {parsed.errors.map(item => <p key={item} className="command-problem">{errorText(item)}</p>)}
        {preview && !!preview.variables.length && <div className="cli-env-preview" aria-label={t('command.environment.preview')}>
          {preview.variables.map((item, index) => <p key={item.name + index}><b>{item.name}</b> {item.unset ? <i>{t('command.environment.unset')}</i> : <code>{secret(item.name) ? '••••••' + item.value.slice(-4) : item.value}</code>}</p>)}
        </div>}
        {home && <p className="cli-env-home" data-state={home.signedIn ? 'ok' : 'warn'}>
          {home.signedIn ? <CircleCheck size={14} aria-hidden="true" /> : <CircleAlert size={14} aria-hidden="true" />}
          <span>{!home.exists ? t('command.environment.missing', { name: home.name, path: home.path })
            : home.signedIn ? t('command.environment.signedIn', { name: home.name, path: home.path })
            : home.signedIn === null ? t('command.environment.keychain', { name: home.name, path: home.path })
            : t('command.environment.signedOut', { name: home.name, path: home.path, command: kind === 'codex' ? 'codex login' : 'claude → /login' })}
            {!home.custom && ' ' + t('command.environment.defaultHome', { name: home.name })}</span></p>}
        {error && <p role="alert" className="command-problem">{error}</p>}
      </div>
    </div>
    <DialogFooter>
      {current && <Button variant="outline" className="mr-auto" disabled={busy} onClick={() => { void remove() }}><Trash2 size={14} className="mr-2" />{t(confirming ? 'command.environment.confirmRemove' : 'command.environment.remove')}</Button>}
      <Button variant="outline" onClick={onClose}>{t('common.cancel')}</Button>
      <Button data-save-environment disabled={!ready || busy} onClick={() => { void save() }}>{busy && <LoaderCircle size={14} className="mr-2 animate-spin" />}{t('command.environment.save')}</Button>
    </DialogFooter>
  </DialogContent></Dialog>
}
