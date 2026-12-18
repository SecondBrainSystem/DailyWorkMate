import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowUp, Folder, LoaderCircle, Plus, Server } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { useErrorText } from '@/lib/errors'
import { useSshStore } from '@/stores/sshStore'
import type { RemoteWorkspaceInput } from '@shared/companion'
import { remoteParent, type RemoteEntry, type RemoteListing, type SshHostView } from '@shared/ssh'
import { HostEditor } from './terminal/HostEditor'

const isFolder = (entry: RemoteEntry) => entry.type === 'directory' || !!entry.linkToDirectory

/** Authorizes a folder on a saved server: choose the server, browse to the folder, choose the access. */
export function RemoteFolderDialog({ onAdd, onClose }: { onAdd: (input: RemoteWorkspaceInput) => Promise<void>; onClose: () => void }) {
  const { t } = useTranslation()
  const message = useErrorText()
  const hosts = useSshStore(state => state.hosts), loaded = useSshStore(state => state.loaded)
  useEffect(() => useSshStore.getState().start(), [])
  const [hostId, setHostId] = useState(''), [adding, setAdding] = useState(false)
  const [listing, setListing] = useState<RemoteListing | null>(null), [typed, setTyped] = useState('')
  const [name, setName] = useState(''), [writable, setWritable] = useState(false)
  const [busy, setBusy] = useState(false), [saving, setSaving] = useState(false), [error, setError] = useState('')
  const host = hosts.find(item => item.id === hostId)
  // Only the newest request may show its answer: a slow folder must not replace the one opened after it.
  const request = useRef(0)
  useEffect(() => () => { request.current++ }, [])
  const open = async (id: string, path: string) => {
    const current = ++request.current
    setBusy(true); setError('')
    try { const next = await window.electronAPI.ssh.list(id, path); if (current === request.current) { setListing(next); setTyped(next.path) } }
    catch (reason) { if (current === request.current) setError(message(reason)) } finally { if (current === request.current) setBusy(false) }
  }
  const choose = (next: SshHostView) => { setHostId(next.id); setListing(null); setTyped(next.directory || '~'); void open(next.id, next.directory || '~') }
  const add = async () => {
    if (!host || !listing) return
    setSaving(true); setError('')
    try { await onAdd({ hostId: host.id, path: listing.path, name: name.trim(), writable }); onClose() }
    catch (reason) { setError(message(reason)); setSaving(false) }
  }
  const folders = (listing?.entries || []).filter(isFolder)
  return <>
    <Dialog open onOpenChange={next => { if (!next && !saving) onClose() }}><DialogContent className="max-w-xl" onInteractOutside={event => event.preventDefault()}>
      <DialogHeader><DialogTitle>{t('companion.remoteFolder.title')}</DialogTitle><DialogDescription>{t('companion.remoteFolder.hint')}</DialogDescription></DialogHeader>
      <div className="remote-folder">
        <div className="remote-folder-hosts" role="group" aria-label={t('remote.side.server')}>
          {hosts.map(item => <button key={item.id} type="button" aria-pressed={item.id === hostId} disabled={saving} onClick={() => choose(item)}><Server size={14} style={item.color ? { color: item.color } : undefined} aria-hidden="true" /><span>{item.name}</span></button>)}
          <button type="button" disabled={saving} onClick={() => setAdding(true)}><Plus size={14} aria-hidden="true" /><span>{t('remote.host.add')}</span></button>
        </div>
        {loaded && !hosts.length && <p className="remote-folder-note">{t('companion.remoteFolder.noHosts')}</p>}
        {host && <>
          <form className="remote-folder-path" onSubmit={event => { event.preventDefault(); void open(host.id, typed.trim() || '~') }}>
            <button type="button" className="companion-icon-button" aria-label={t('remote.files.parent')} title={t('remote.files.parent')} disabled={busy || !listing || listing.path === '/'} onClick={() => void open(host.id, remoteParent(listing!.path))}><ArrowUp size={16} /></button>
            <Input aria-label={t('remote.files.path')} value={typed} spellCheck={false} onChange={event => setTyped(event.target.value)} />
            {busy && <LoaderCircle size={16} className="shrink-0 animate-spin" aria-label={t('remote.files.loading')} />}
          </form>
          <div className="remote-folder-list" aria-busy={busy}>
            {folders.map(entry => <button key={entry.path} type="button" disabled={busy || saving} onClick={() => void open(host.id, entry.path)}><Folder size={14} aria-hidden="true" /><span>{entry.name}</span></button>)}
            {listing && !folders.length && !busy && <p className="remote-folder-note">{t('companion.remoteFolder.noFolders')}</p>}
            {!listing && busy && <p className="remote-folder-note">{t('companion.remoteFolder.connecting', { name: host.name })}</p>}
          </div>
          <div className="remote-folder-options">
            <label>{t('companion.remoteFolder.name')}<Input value={name} maxLength={255} disabled={saving} placeholder={listing ? listing.path.split('/').pop() || '/' : ''} onChange={event => setName(event.target.value)} /></label>
            <label>{t('companion.remoteFolder.access')}<select value={writable ? 'edit' : 'read'} disabled={saving} onChange={event => setWritable(event.target.value === 'edit')}><option value="read">{t('companion.readOnly')}</option><option value="edit">{t('companion.writable')}</option></select></label>
          </div>
        </>}
        {error && <p role="alert" className="text-sm text-danger break-words">{error}</p>}
      </div>
      <DialogFooter><Button variant="outline" disabled={saving} onClick={onClose}>{t('common.cancel')}</Button>
        <Button disabled={!listing || busy || saving} title={listing?.path} onClick={() => void add()}>{saving && <LoaderCircle size={14} className="mr-2 animate-spin" />}{t('companion.remoteFolder.add')}</Button></DialogFooter>
    </DialogContent></Dialog>
    {adding && <HostEditor host={{}} onClose={() => setAdding(false)} onSaved={saved => { setAdding(false); void useSshStore.getState().refresh().then(() => choose(saved)) }} />}
  </>
}
