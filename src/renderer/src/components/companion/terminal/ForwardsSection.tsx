import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Play, Plus, Square, Trash2 } from 'lucide-react'
import { connectionOf, useSshStore } from '@/stores/sshStore'
import { MAX_SSH_FORWARDS, type SshForward, type SshForwardType, type SshHostView } from '@shared/ssh'

const TYPES: readonly SshForwardType[] = ['local', 'remote', 'dynamic']
const describe = (forward: SshForward) => forward.type === 'dynamic' ? 'SOCKS5 127.0.0.1:' + forward.bindPort
  : forward.type === 'local' ? '127.0.0.1:' + forward.bindPort + ' → ' + forward.targetHost + ':' + forward.targetPort : forward.bindPort + ' ← ' + forward.targetHost + ':' + forward.targetPort
const empty = { type: 'local' as SshForwardType, bindPort: '', targetHost: '127.0.0.1', targetPort: '', label: '', auto: false }

/** Port forwards of one server: saved with it, started and stopped here. */
export function ForwardsSection({ host }: { host: SshHostView }) {
  const { t } = useTranslation()
  const running = connectionOf(useSshStore(state => state.status), host.id)?.forwards || []
  const [draft, setDraft] = useState<typeof empty | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const api = window.electronAPI.ssh
  const run = async (work: () => Promise<unknown>) => { setBusy(true); setError(''); try { await work() } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) } finally { setBusy(false) } }
  const add = (values: typeof empty) => run(async () => {
    const forward: SshForward = { ...values, id: crypto.randomUUID(), bindPort: Number(values.bindPort), targetPort: Number(values.targetPort) || 0 }
    await api.saveHost({ ...host, forwards: [...host.forwards, forward] })
    setDraft(null)
    await api.startForward(host.id, forward)
  })
  const remove = (forward: SshForward, active: boolean) => run(async () => {
    if (active) await api.stopForward(host.id, forward.id)
    await api.saveHost({ ...host, forwards: host.forwards.filter(item => item.id !== forward.id) })
  })
  return <div className="terminal-side-body">
    <p className="terminal-side-note">{t('remote.forwards.hint')}</p>
    {!draft && <div className="terminal-side-actions"><button type="button" className="is-primary" disabled={host.forwards.length >= MAX_SSH_FORWARDS} onClick={() => setDraft(empty)}><Plus size={13} />{t('remote.forwards.add')}</button></div>}
    {draft && <form className="terminal-side-card" onSubmit={event => { event.preventDefault(); void add(draft) }}>
      <label>{t('remote.forwards.type')}<select value={draft.type} onChange={event => setDraft({ ...draft, type: event.target.value as SshForwardType })}>{TYPES.map(type => <option key={type} value={type}>{t('remote.forwards.types.' + type)}</option>)}</select></label>
      <small>{t('remote.forwards.explain.' + draft.type)}</small>
      <label>{t(draft.type === 'remote' ? 'remote.forwards.remotePort' : 'remote.forwards.localPort')}<input type="number" min={1} max={65535} required value={draft.bindPort} onChange={event => setDraft({ ...draft, bindPort: event.target.value })} /></label>
      {draft.type !== 'dynamic' && <><label>{t('remote.forwards.targetHost')}<input required spellCheck={false} value={draft.targetHost} onChange={event => setDraft({ ...draft, targetHost: event.target.value })} /></label>
        <label>{t('remote.forwards.targetPort')}<input type="number" min={1} max={65535} required value={draft.targetPort} onChange={event => setDraft({ ...draft, targetPort: event.target.value })} /></label></>}
      <label>{t('remote.forwards.label')}<input maxLength={80} value={draft.label} onChange={event => setDraft({ ...draft, label: event.target.value })} /></label>
      <label className="is-check"><input type="checkbox" checked={draft.auto} onChange={event => setDraft({ ...draft, auto: event.target.checked })} />{t('remote.forwards.auto')}</label>
      <div className="terminal-side-actions"><button type="submit" className="is-primary" disabled={busy}>{t('remote.forwards.start')}</button><button type="button" disabled={busy} onClick={() => setDraft(null)}>{t('common.cancel')}</button></div>
    </form>}
    {error && <p className="terminal-side-error" role="alert">{error}</p>}
    {!host.forwards.length && !draft && <p className="terminal-side-note">{t('remote.forwards.empty')}</p>}
    <ul className="terminal-side-list">{host.forwards.map(forward => {
      const state = running.find(item => item.id === forward.id), on = state?.status === 'active' || state?.status === 'starting'
      const toggle = t(on ? 'remote.forwards.stop' : 'remote.forwards.start')
      return <li key={forward.id}>
        <div className="terminal-side-item"><i className={'ssh-dot' + (state?.status === 'active' ? ' is-connected' : state?.status === 'starting' ? ' is-connecting' : state ? ' is-error' : '')} aria-hidden="true" />
          <span>{forward.label || t('remote.forwards.types.' + forward.type)}<small>{describe(forward)}{state?.status === 'active' ? ' · ' + t('remote.forwards.connections', { count: state.connections }) : ''}</small>{state?.error && <small className="is-error">{state.error}</small>}</span></div>
        <span className="terminal-side-tools is-shown">
          <button type="button" disabled={busy} aria-label={toggle} title={toggle} onClick={() => void run(() => on ? api.stopForward(host.id, forward.id) : api.startForward(host.id, forward))}>{on ? <Square size={12} /> : <Play size={13} />}</button>
          <button type="button" disabled={busy} aria-label={t('remote.forwards.remove')} title={t('remote.forwards.remove')} onClick={() => void remove(forward, !!state)}><Trash2 size={13} /></button></span>
      </li>
    })}</ul>
  </div>
}
