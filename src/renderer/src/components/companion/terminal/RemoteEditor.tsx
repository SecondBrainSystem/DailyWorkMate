import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { LoaderCircle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirmation-provider'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { remoteBaseName, type RemoteTextFile } from '@shared/ssh'

/** Opens one remote text file. Saving never overwrites a file that changed on the server meanwhile. */
export function RemoteEditor({ hostId, hostName, path, readOnly = false, onClose, onSaved }: { hostId: string; hostName: string; path: string; readOnly?: boolean; onClose: () => void; onSaved?: () => void }) {
  const { t } = useTranslation()
  const confirm = useConfirm()
  const [file, setFile] = useState<RemoteTextFile | null>(null), [content, setContent] = useState('')
  const [busy, setBusy] = useState(true), [error, setError] = useState(''), [saved, setSaved] = useState(false)
  // A text area turns every line end into \n, so both sides are compared and edited that way.
  const original = file?.content.replace(/\r\n?/g, '\n')
  const changed = original !== undefined && content !== original
  const load = async () => {
    setBusy(true); setError('')
    try { const next = await window.electronAPI.ssh.readText(hostId, path); setFile(next); setContent(next.content.replace(/\r\n?/g, '\n')) }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) } finally { setBusy(false) }
  }
  useEffect(() => { void load() }, [hostId, path])
  const save = async () => {
    if (!file || !changed || busy || readOnly) return
    setBusy(true); setError('')
    // A file with Windows line ends keeps them.
    const text = /\r\n/.test(file.content) && !/(?:^|[^\r])\n/.test(file.content) ? content.replace(/\n/g, '\r\n') : content
    try { setFile(await window.electronAPI.ssh.writeText(hostId, path, text, file.revision)); setSaved(true); onSaved?.() }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) } finally { setBusy(false) }
  }
  const close = async () => { if (!changed || await confirm(t('remote.editor.discard'))) onClose() }
  return <Dialog open onOpenChange={open => { if (!open) void close() }}>
    <DialogContent className="flex h-[85vh] max-w-4xl flex-col" onInteractOutside={event => event.preventDefault()}>
      <DialogHeader><DialogTitle className="truncate pr-8">{remoteBaseName(path)}{changed ? ' •' : ''}</DialogTitle><DialogDescription className="break-all">{hostName}:{path}</DialogDescription></DialogHeader>
      {!file && busy ? <div className="grid flex-1 place-items-center" role="status" aria-label={t('remote.files.loading')}><LoaderCircle className="animate-spin" /></div>
        : file && <textarea className="ssh-editor" aria-label={path} spellCheck={false} wrap="off" readOnly={readOnly} value={content} onChange={event => { setContent(event.target.value); setSaved(false) }}
          onKeyDown={event => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); void save() } }} />}
      {error && <p className="text-sm text-danger" role="alert">{error}</p>}
      <div className="flex items-center justify-end gap-2"><span className="mr-auto text-xs text-[var(--text-muted)]" role="status">{saved && !changed ? t('remote.editor.saved') : ''}</span>
        {error && <Button variant="outline" disabled={busy} onClick={async () => { if (!changed || await confirm(t('remote.editor.discard'))) void load() }}>{t('remote.editor.reload')}</Button>}
        <Button variant="outline" onClick={() => void close()}>{t('common.close')}</Button>{!readOnly && <Button disabled={busy || !changed} onClick={() => void save()}>{t('common.save')}</Button>}</div>
    </DialogContent>
  </Dialog>
}
