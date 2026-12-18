import { useState, type CSSProperties, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronRight, Download, Folder, Pencil, Plus, Server, Trash2, Unplug } from 'lucide-react'
import { useConfirm } from '@/components/ui/confirmation-provider'
import { connectionOf, useSshStore } from '@/stores/sshStore'
import { parseSshAddress, sshLabel, type SshHostView, type SshImportCandidate } from '@shared/ssh'
import { HostEditor } from './HostEditor'

const text = (reason: unknown) => reason instanceof Error ? reason.message : String(reason)
/** Saved servers by group, plus a field that connects to any address right away. */
export function ServersSection({ visible, onOpen, onFiles }: { visible: boolean; onOpen: (host: SshHostView) => void; onFiles: (host: SshHostView) => void }) {
  const { t } = useTranslation()
  const confirm = useConfirm(visible)
  const { hosts, status, loaded, error: loadError } = useSshStore()
  const [query, setQuery] = useState(''), [error, setError] = useState('')
  const [editing, setEditing] = useState<Partial<SshHostView> | null>(null)
  const [candidates, setCandidates] = useState<SshImportCandidate[] | null>(null), [chosen, setChosen] = useState<Set<number>>(new Set())
  const [folded, setFolded] = useState<Set<string>>(new Set())
  const run = async (work: () => Promise<unknown>) => { setError(''); try { await work() } catch (reason) { setError(text(reason)) } }
  const words = query.trim().toLowerCase()
  const matches = hosts.filter(host => !words || [host.name, sshLabel(host), host.group].some(value => value.toLowerCase().includes(words)))
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt || a.name.localeCompare(b.name))
  const groups = [...new Set(matches.map(host => host.group))].sort((a, b) => Number(!b) - Number(!a) || a.localeCompare(b))
  const connect = (event: FormEvent) => {
    event.preventDefault()
    if (matches.length === 1 && words && !/[@:]/.test(words)) { onOpen(matches[0]); setQuery(''); return }
    const address = parseSshAddress(query)
    if (!address) { setError(t('remote.servers.badAddress')); return }
    void run(async () => { const existing = hosts.find(host => sshLabel(host).toLowerCase() === sshLabel(address).toLowerCase()); onOpen(existing || await window.electronAPI.ssh.saveHost(address)); setQuery('') })
  }
  const remove = async (host: SshHostView) => { if (await confirm(t('remote.servers.removeConfirm', { name: host.name }), t('remote.servers.removeHint'))) void run(() => window.electronAPI.ssh.removeHost(host.id)) }
  return <div className="terminal-side-body">
    <form className="terminal-side-search" onSubmit={connect}><input aria-label={t('remote.servers.search')} placeholder={t('remote.servers.search')} spellCheck={false} value={query} onChange={event => { setQuery(event.target.value); setError('') }} />
      <button type="button" aria-label={t('remote.host.add')} title={t('remote.host.add')} onClick={() => { const address = parseSshAddress(query); setEditing(address && !matches.length ? address : {}) }}><Plus size={15} /></button>
      <button type="button" aria-label={t('remote.servers.import')} title={t('remote.servers.import')} onClick={() => void run(async () => { const found = await window.electronAPI.ssh.importCandidates(); setCandidates(found); setChosen(new Set(found.map((_host, index) => index))) })}><Download size={15} /></button></form>
    {(error || loadError) && <p className="terminal-side-error" role="alert">{error || loadError}</p>}
    {candidates && <div className="terminal-side-card">
      {candidates.length ? <><p>{t('remote.servers.importHint')}</p><ul className="terminal-side-checks">{candidates.map((host, index) => <li key={index}><label><input type="checkbox" checked={chosen.has(index)} onChange={event => setChosen(current => { const next = new Set(current); if (event.target.checked) next.add(index); else next.delete(index); return next })} /><span>{host.name}<small>{sshLabel({ host: host.host, port: host.port ?? 22, user: host.user ?? '' })}{host.jump ? ' · ' + t('remote.servers.importVia', { jump: host.jump }) : ''}</small></span></label></li>)}</ul></> : <p>{t('remote.servers.importNone')}</p>}
      <div className="terminal-side-actions">{!!candidates.length && <button type="button" className="is-primary" disabled={!chosen.size} onClick={() => void run(async () => { const open = await window.electronAPI.ssh.importHosts(candidates.filter((_host, index) => chosen.has(index))); setCandidates(null); if (open.length) setError(t('remote.servers.importNeedsJump', { list: open.map(item => item.name + ' → ' + item.jump).join(', ') })) })}>{t('remote.servers.importButton', { count: chosen.size })}</button>}<button type="button" onClick={() => setCandidates(null)}>{t('common.cancel')}</button></div>
    </div>}
    {loaded && !hosts.length && !candidates && <div className="terminal-side-empty"><Server size={22} aria-hidden="true" /><p>{t('remote.servers.empty')}</p></div>}
    {!!hosts.length && !matches.length && <p className="terminal-side-note">{t('remote.servers.enterConnects')}</p>}
    {groups.map(group => { const open = !folded.has(group) || !!words; return <section key={group || '-'}>
      {(groups.length > 1 || group) && <button type="button" className="terminal-side-group" aria-expanded={open} onClick={() => setFolded(current => { const next = new Set(current); if (!next.delete(group)) next.add(group); return next })}><ChevronRight size={13} className={open ? 'rotate-90' : ''} aria-hidden="true" />{group || t('remote.servers.ungrouped')}</button>}
      {open && <ul className="terminal-side-list">{matches.filter(host => host.group === group).map(host => {
        const connection = connectionOf(status, host.id)
        return <li key={host.id}><button type="button" className="terminal-side-item" title={t('remote.servers.open', { name: host.name }) + '\n' + sshLabel(host)} onClick={() => onOpen(host)}>
          <i className={'ssh-dot' + (connection ? ' is-' + connection.status : '')} style={host.color ? { '--host-color': host.color } as CSSProperties : undefined} aria-hidden="true" /><span>{host.name}<small>{sshLabel(host)}{connection?.status === 'connecting' ? ' · ' + t('remote.servers.connecting') : connection ? ' · ' + t('remote.servers.connected') : ''}</small></span></button>
          <span className="terminal-side-tools">
            {connection && <button type="button" aria-label={t('remote.servers.disconnect', { name: host.name })} title={t('remote.servers.disconnect', { name: host.name })} onClick={async () => { if (connection.terminals && !await confirm(t('remote.servers.disconnectConfirm', { count: connection.terminals }))) return; void run(() => window.electronAPI.ssh.disconnect(host.id)) }}><Unplug size={13} /></button>}
            <button type="button" aria-label={t('remote.servers.files', { name: host.name })} title={t('remote.servers.files', { name: host.name })} onClick={() => onFiles(host)}><Folder size={13} /></button>
            <button type="button" aria-label={t('remote.servers.edit', { name: host.name })} title={t('remote.servers.edit', { name: host.name })} onClick={() => setEditing(host)}><Pencil size={13} /></button>
            <button type="button" aria-label={t('remote.servers.remove', { name: host.name })} title={t('remote.servers.remove', { name: host.name })} onClick={() => void remove(host)}><Trash2 size={13} /></button></span></li> })}</ul>}
    </section> })}
    {editing && <HostEditor host={editing} onClose={() => setEditing(null)} onSaved={() => setEditing(null)} />}
  </div>
}
