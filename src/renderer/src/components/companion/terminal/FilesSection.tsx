import { useEffect, useRef, useState, type DragEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowUp, Download, File, FileSymlink, Folder, FolderPlus, FolderUp, LoaderCircle, LocateFixed, Pin, PinOff, RefreshCw, Trash2, Upload, X } from 'lucide-react'
import { useConfirm } from '@/components/ui/confirmation-provider'
import { foldersOf, useSshStore } from '@/stores/sshStore'
import { REMOTE_TEXT_LIMIT, remoteJoin, remoteParent, type RemoteEntry, type RemoteListing, type SshHostView, type SshTransfer } from '@shared/ssh'
import { fileSize, modeText } from '@/lib/fileFormat'
import { RemoteEditor } from './RemoteEditor'

const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason)
const isFolder = (entry: RemoteEntry) => entry.type === 'directory' || !!entry.linkToDirectory

/**
 * Files of one server over SFTP. `terminalPath` is where the selected terminal is; `start` a folder chosen elsewhere
 * (a remembered one). The pin keeps the shown folder among the server's folders, as a bookmark does in MobaXterm.
 */
export function FilesSection({ host, visible, terminalPath, start }: { host: SshHostView; visible: boolean; terminalPath?: string; start?: { path: string; at: number } }) {
  const { t, i18n } = useTranslation()
  const confirm = useConfirm(visible)
  const api = window.electronAPI.ssh
  const transfers = useSshStore(state => state.status.transfers).filter(item => item.hostId === host.id)
  const index = useSshStore(state => state.folders), remembered = foldersOf(index, host.id)
  const [listing, setListing] = useState<RemoteListing | null>(null), [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [dragging, setDragging] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set()), [editing, setEditing] = useState('')
  const [form, setForm] = useState<{ kind: 'newFolder' | 'rename' | 'mode'; value: string; entry?: RemoteEntry } | null>(null)
  // Only the newest request may show its answer: a slow folder must not replace the one opened after it.
  const request = useRef(0)
  const open = async (path: string) => {
    const id = ++request.current
    setBusy(true); setError('')
    try { const next = await api.list(host.id, path); if (id === request.current) { setListing(next); setTyped(next.path); setSelected(new Set()); setForm(null) } }
    catch (reason) { if (id === request.current) setError(message(reason)) } finally { if (id === request.current) setBusy(false) }
  }
  useEffect(() => { setListing(null); void open(start?.path || (terminalPath?.startsWith('/') ? terminalPath : host.directory || '~')); return () => { request.current++ } }, [host.id])
  const opened = useRef(start?.at)
  useEffect(() => { if (start && start.at !== opened.current) { opened.current = start.at; void open(start.path) } }, [start?.at])
  const pinned = !!listing && remembered.some(folder => folder.path === listing.path && folder.pinned)
  const refresh = () => open(listing?.path || '~')
  // A finished upload shows up without a manual refresh.
  const uploads = transfers.filter(item => item.direction === 'upload' && item.status === 'done' && item.target === listing?.path).length, counted = useRef(uploads)
  useEffect(() => { if (uploads > counted.current) void refresh(); counted.current = uploads }, [uploads])
  const run = async (work: () => Promise<unknown>, reload = true) => { setError(''); setBusy(true); try { await work(); if (reload) await refresh() } catch (reason) { setError(message(reason)) } finally { setBusy(false) } }
  const upload = async (paths: string[]) => {
    if (!paths.length || !listing) return
    await run(async () => {
      const result = await api.upload(host.id, paths, listing.path, false)
      if ('conflicts' in result && await confirm(t('remote.files.overwrite', { names: result.conflicts.slice(0, 5).join(', ') + (result.conflicts.length > 5 ? ' …' : '') }))) await api.upload(host.id, paths, listing.path, true)
    }, false)
  }
  const pick = (folders: boolean) => void api.pickUpload(folders).then(upload).catch(reason => setError(message(reason)))
  const drop = (event: DragEvent) => {
    event.preventDefault(); event.stopPropagation(); setDragging(false)
    void upload([...event.dataTransfer.files].map(file => window.electronAPI.getPathForFile(file)).filter(Boolean))
  }
  const entries = listing?.entries || [], chosen = entries.filter(entry => selected.has(entry.path)), one = chosen.length === 1 ? chosen[0] : undefined
  const submit = () => {
    if (!form || !listing) return
    const value = form.value.trim()
    if (!value) return
    if (form.kind === 'mode') { if (!/^[0-7]{3,4}$/.test(value)) { setError(t('remote.files.badMode')); return } void run(() => api.changeMode(host.id, form.entry!.path, parseInt(value, 8))); return }
    if (value.includes('/') || value === '.' || value === '..') { setError(t('remote.files.badName')); return }
    void run(() => form.kind === 'newFolder' ? api.makeDirectory(host.id, remoteJoin(listing.path, value)) : api.renamePath(host.id, form.entry!.path, remoteJoin(listing.path, value)))
  }
  const remove = async () => { if (await confirm(t('remote.files.removeConfirm', { count: chosen.length, name: chosen[0]?.name }), t('remote.files.removeHint'))) void run(async () => {
    // What was deleted before a failure must not stay in the list.
    try { for (const entry of chosen) await api.removePath(host.id, entry.path) } catch (reason) { await refresh(); throw reason }
  }) }
  const tool = (label: string, icon: JSX.Element, action: () => void, disabled = !listing) => <button type="button" aria-label={label} title={label} disabled={disabled} onClick={action}>{icon}</button>
  const details = (entry: RemoteEntry) => [entry.name, modeText(entry.mode) + (isFolder(entry) ? '' : ' · ' + fileSize(entry.size)), entry.modifiedAt ? new Date(entry.modifiedAt).toLocaleString(i18n.language) : ''].filter(Boolean).join('\n')
  return <div data-own-drop className={'terminal-side-body' + (dragging ? ' is-dropping' : '')} onDragOver={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.stopPropagation(); setDragging(true) } }}
    onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false) }} onDrop={drop}>
    <form className="terminal-side-search" onSubmit={event => { event.preventDefault(); void open(typed.trim() || '~') }}>
      {tool(t('remote.files.parent'), <ArrowUp size={15} />, () => void open(remoteParent(listing!.path)), !listing || listing.path === '/')}
      <input aria-label={t('remote.files.path')} spellCheck={false} value={typed} placeholder="~" list={'remote-folders-' + host.id} onChange={event => setTyped(event.target.value)} />
      <datalist id={'remote-folders-' + host.id}>{remembered.map(folder => <option key={folder.path} value={folder.path}>{folder.label}</option>)}</datalist>
      {tool(t('remote.files.refresh'), busy ? <LoaderCircle size={15} className="animate-spin" /> : <RefreshCw size={15} />, () => void refresh(), busy)}</form>
    <div className="terminal-side-toolbar">
      {tool(t('remote.files.upload'), <Upload size={15} />, () => pick(false))}
      {tool(t('remote.files.uploadFolder'), <FolderUp size={15} />, () => pick(true))}
      {tool(t('remote.files.newFolder'), <FolderPlus size={15} />, () => setForm({ kind: 'newFolder', value: '' }))}
      {listing && listing.path !== '/' && tool(t(pinned ? 'remote.folders.unpinHere' : 'remote.folders.pinHere'), pinned ? <PinOff size={15} /> : <Pin size={15} />, () => void run(() => api.pinFolder(host.id, listing.path, !pinned), false))}
      {terminalPath?.startsWith('/') && terminalPath !== listing?.path && tool(t('remote.files.follow'), <LocateFixed size={15} />, () => void open(terminalPath), false)}
      {!!chosen.length && <span className="terminal-side-selection"><small>{t('remote.files.selected', { count: chosen.length })}</small>
        {tool(t('remote.files.download'), <Download size={15} />, () => void run(() => api.download(host.id, chosen.map(entry => entry.path)), false))}
        {one && <button type="button" onClick={() => setForm({ kind: 'rename', value: one.name, entry: one })}>{t('remote.files.rename')}</button>}
        {one && <button type="button" onClick={() => setForm({ kind: 'mode', value: one.mode.toString(8).padStart(3, '0'), entry: one })}>{t('remote.files.mode')}</button>}
        {tool(t('remote.files.remove'), <Trash2 size={15} />, () => void remove())}
        {tool(t('remote.files.clearSelection'), <X size={15} />, () => setSelected(new Set()))}</span>}
    </div>
    {form && <form className="terminal-side-inline" onSubmit={event => { event.preventDefault(); submit() }}><label>{t('remote.files.' + form.kind)}<input autoFocus spellCheck={false} value={form.value} onChange={event => setForm({ ...form, value: event.target.value })} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setForm(null) } }} /></label>
      <button type="submit" className="is-primary" disabled={busy}>{t('common.confirm')}</button><button type="button" onClick={() => setForm(null)}>{t('common.cancel')}</button></form>}
    {error && <p className="terminal-side-error" role="alert">{error}</p>}
    {!listing && busy && <p className="terminal-side-note" role="status">{t('remote.files.loading')}</p>}
    {listing && <ul className="terminal-side-list is-files" aria-busy={busy}>{entries.map(entry => <li key={entry.path} className={selected.has(entry.path) ? 'is-selected' : ''}>
      <input type="checkbox" aria-label={t('remote.files.select', { name: entry.name })} checked={selected.has(entry.path)} onChange={event => setSelected(current => { const next = new Set(current); if (event.target.checked) next.add(entry.path); else next.delete(entry.path); return next })} />
      <button type="button" className="terminal-side-item" title={details(entry)} onClick={() => { if (isFolder(entry)) void open(entry.path); else if (entry.size > REMOTE_TEXT_LIMIT) setError(t('remote.files.tooLarge', { name: entry.name })); else setEditing(entry.path) }}>
        {isFolder(entry) ? <Folder size={14} className="is-folder" /> : entry.type === 'link' ? <FileSymlink size={14} /> : <File size={14} />}<span>{entry.name}</span>{!isFolder(entry) && <small>{fileSize(entry.size)}</small>}</button></li>)}
      {!entries.length && <li className="terminal-side-note">{t('remote.files.empty')}</li>}
      {listing.truncated && <li className="terminal-side-note">{t('remote.files.truncated')}</li>}</ul>}
    {dragging && <p className="terminal-side-drop" aria-hidden="true">{t('remote.files.drop', { path: listing?.path || '' })}</p>}
    {!!transfers.length && <Transfers transfers={transfers} onError={reason => setError(message(reason))} />}
    {editing && <RemoteEditor hostId={host.id} hostName={host.name} path={editing} onClose={() => setEditing('')} onSaved={() => void refresh()} />}
  </div>
}

function Transfers({ transfers, onError }: { transfers: SshTransfer[]; onError: (reason: unknown) => void }) {
  const { t } = useTranslation()
  const api = window.electronAPI.ssh
  return <section className="terminal-transfers" aria-label={t('remote.transfers.title')}>
    <header>{t('remote.transfers.title')}{transfers.some(item => item.status !== 'running') && <button type="button" onClick={() => void api.clearTransfers().catch(onError)}>{t('remote.transfers.clear')}</button>}</header>
    <ul>{[...transfers].reverse().map(item => {
      const percent = item.total ? Math.min(100, Math.floor(item.bytes / item.total * 100)) : item.status === 'done' ? 100 : 0
      return <li key={item.id} data-status={item.status}>
        <div>{item.direction === 'upload' ? <Upload size={12} aria-hidden="true" /> : <Download size={12} aria-hidden="true" />}<span title={item.current || item.name}>{item.name}</span><small>{item.status === 'running' ? percent + '%' : t('remote.transfers.' + item.status)}</small>
          {item.status === 'running' ? <button type="button" aria-label={t('remote.transfers.cancel', { name: item.name })} title={t('remote.transfers.cancel', { name: item.name })} onClick={() => void api.cancelTransfer(item.id).catch(onError)}><X size={12} /></button>
            : item.status === 'done' && item.direction === 'download' && <button type="button" onClick={() => void api.revealTransfer(item.id).catch(onError)}>{t('remote.transfers.reveal')}</button>}</div>
        {item.status === 'running' && <><progress max={100} value={percent} aria-label={item.name} /><small>{fileSize(item.bytes)} / {fileSize(item.total)}{item.files > 1 ? ' · ' + t('remote.transfers.files', { done: item.filesDone, total: item.files }) : ''}</small></>}
        {item.error && <p>{item.error}</p>}
      </li>
    })}</ul></section>
}
