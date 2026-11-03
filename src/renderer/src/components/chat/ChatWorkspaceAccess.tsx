import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, Folder, FolderPlus, Lock, PencilLine, RefreshCw, Settings2, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ErrorText } from '@/components/ui/error-text'
import type { AgentSnapshot, CompanionSnapshot } from '@shared/companion'
import { EMPTY_CHAT_WORKSPACE, type ChatWorkspaceSelection } from '@/lib/workspaceAgent'

/**
 * The chat's workspace as one chip in a toolbar row: a picker (folder or whole group, with its access) and an attached
 * button that manages folder access. The full path is in the picker's tooltip, so the chip never needs a second line.
 */
export function ChatWorkspaceAccess({ selection, onChange, disabled = false, snapshot: supplied, onSnapshot, onManage, separator = false }: {
  selection: ChatWorkspaceSelection; onChange(selection: ChatWorkspaceSelection): void
  disabled?: boolean; snapshot?: CompanionSnapshot; onSnapshot?(snapshot: CompanionSnapshot): void
  /** Opens the page's own folder access dialog; without it the chip opens a small one of its own. */
  onManage?(): void
  /** A divider before the chip, for rows where other controls come first. */
  separator?: boolean
}) {
  const { t } = useTranslation()
  const [loaded, setLoaded] = useState<CompanionSnapshot | null>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const alive = useRef(true)
  const snapshot = supplied || loaded
  const folders = snapshot?.workspaces || []
  const groups = snapshot?.groups || []
  const selected = folders.find(folder => folder.id === selection.workspaceId)
  const group = groups.find(group => group.id === selection.groupId)
  const available = !!selected && (!selection.groupId || !!group?.workspaceIds.includes(selected.id))
  const accessOf = (members: typeof folders) => members.every(folder => folder.writable) ? t('workspaceAccess.readWrite')
    : members.every(folder => !folder.writable) ? t('workspaceAccess.readOnly') : t('workspaceAccess.mixed')
  const membersOf = (id: string) => folders.filter(folder => groups.find(group => group.id === id)?.workspaceIds.includes(folder.id))
  const members = group ? membersOf(group.id) : selected ? [selected] : []
  const access = accessOf(members)
  const apply = (next: CompanionSnapshot) => { if (alive.current) { setLoaded(next); onSnapshot?.(next) } }
  const perform = async (work: () => Promise<CompanionSnapshot>) => {
    if (busy) return
    setBusy(true); setError('')
    try { apply(await work()) }
    catch (failure) { if (alive.current) setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { if (alive.current) setBusy(false) }
  }
  const refresh = () => void perform(() => window.electronAPI.companion.get({ assets: false }))
  useEffect(() => {
    alive.current = true
    if (!supplied && window.electronAPI.companion) refresh()
    return () => { alive.current = false }
  }, [])
  const value = !selection.workspaceId ? 'none' : selection.groupId ? 'group:' + selection.groupId : 'folder:' + selection.workspaceId
  const choose = (value: string) => {
    if (value === 'none') { onChange({ ...EMPTY_CHAT_WORKSPACE }); return }
    const [kind, ...rest] = value.split(':')
    const id = rest.join(':')
    if (kind === 'group') {
      const group = groups.find(group => group.id === id)
      const selected = folders.find(folder => group?.workspaceIds.includes(folder.id))
      if (selected) onChange({ workspaceId: selected.id, groupId: id, accessScope: 'group', relativePath: '' })
    } else onChange({ workspaceId: id, groupId: '', accessScope: 'group', relativePath: '' })
  }
  const lost = !!selection.workspaceId && !available
  const tooltip = available ? `${group ? group.name + ' · ' : ''}${selected.path}${selection.relativePath ? ' / ' + selection.relativePath : ''} · ${access}`
    : lost ? t('workspaceAccess.accessChanged') : t('workspaceAccess.choose')
  const shownGroups = groups.filter(group => membersOf(group.id).length)
  // The chip shows the name and the access as an icon; the list keeps the words ("name · Read & write").
  const label = available ? (group ? group.name : selected.name) : lost ? t('workspaceAccess.unavailable') : t('workspaceAccess.none')
  const writable = available && members.every(folder => folder.writable), readOnly = available && members.every(folder => !folder.writable)
  return <>
    {separator && <div className="hidden h-6 w-px bg-border sm:block" aria-hidden="true" />}
    <section data-chat-workspace={selection.workspaceId} aria-label={t('workspaceAccess.label')}
      className={'workspace-chip inline-flex h-10 min-w-0 max-w-full shrink items-stretch rounded-md border bg-background text-sm has-[select:focus-visible]:ring-2 has-[select:focus-visible]:ring-ring' + (lost ? ' border-amber-500/70' : '')}>
      <div className={'relative flex min-w-0 items-center gap-1.5 pl-2.5 pr-2' + (disabled || busy ? ' opacity-60' : '')}>
        <Folder size={14} aria-hidden="true" className={'shrink-0 ' + (lost ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground')} />
        <span aria-hidden="true" className={'min-w-0 max-w-[14rem] truncate' + (available ? '' : ' text-muted-foreground')}>{label}</span>
        {writable && <PencilLine size={13} aria-hidden="true" className="shrink-0 text-muted-foreground" />}
        {available && !writable && <Lock size={12} aria-hidden="true" className={'shrink-0 text-muted-foreground' + (readOnly ? '' : ' opacity-50')} />}
        <ChevronDown size={14} aria-hidden="true" className="shrink-0 text-muted-foreground" />
        {/* The real picker lies invisibly over the chip: native list, keyboard and screen reader behaviour. */}
        <select aria-label={t('workspaceAccess.select')} title={tooltip} value={value} disabled={disabled || busy} onChange={event => choose(event.target.value)}
          className="absolute inset-0 h-full w-full cursor-pointer appearance-none rounded-l-md opacity-0 disabled:cursor-not-allowed">
          <option value="none">{t('workspaceAccess.none')}</option>
          {lost && <option value={value} disabled>{t('workspaceAccess.unavailable')}</option>}
          {!!shownGroups.length && <optgroup label={t('workspaceAccess.wholeGroup')}>{shownGroups.map(group => <option key={group.id} value={'group:' + group.id}>{group.name} · {accessOf(membersOf(group.id))}</option>)}</optgroup>}
          <optgroup label={t('workspaceAccess.folders')}>{folders.map(folder => <option key={folder.id} value={'folder:' + folder.id}>{folder.name} · {folder.writable ? t('workspaceAccess.readWrite') : t('workspaceAccess.readOnly')}</option>)}</optgroup>
        </select>
      </div>
      <button type="button" data-workspace-manage title={t('workspaceAccess.manage')} disabled={disabled || busy}
        className="flex w-8 shrink-0 items-center justify-center rounded-r-md border-l text-muted-foreground hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        onClick={() => { if (onManage) onManage(); else setOpen(true) }}>
        <Settings2 size={14} aria-hidden="true" /><span className="sr-only">{t('workspaceAccess.manage')}</span>
      </button>
    </section>
    {error && !open && <span role="alert" className="min-w-0 text-xs text-destructive"><ErrorText error={error} /></span>}
    {!onManage && <Dialog open={open} onOpenChange={setOpen}><DialogContent className="max-h-[80vh] max-w-2xl overflow-y-auto"><DialogHeader><DialogTitle>{t('workspaceAccess.dialogTitle')}</DialogTitle><DialogDescription>{t('workspaceAccess.dialogDescription')}</DialogDescription></DialogHeader>
      <div className="flex items-center gap-2"><Button size="sm" disabled={disabled || busy} onClick={() => void perform(() => window.electronAPI.companion.addWorkspace())}><FolderPlus size={15} className="mr-1" />{t('workspaceAccess.addFolder')}</Button>
        <Button size="icon" variant="ghost" disabled={disabled || busy} aria-label={t('workspaceAccess.refresh')} title={t('workspaceAccess.refresh')} onClick={refresh}><RefreshCw size={14} className={busy ? 'animate-spin' : ''} /></Button></div>
      {!folders.length && <p className="text-sm text-muted-foreground">{t('workspaceAccess.noFolders')}</p>}
      {folders.map(folder => <div className="flex flex-wrap items-center gap-2 rounded-md border p-3" key={folder.id}><div className="min-w-0 flex-1"><p className="font-medium">{folder.name}</p><p className="break-all text-xs text-muted-foreground">{folder.path}</p></div>
        <select aria-label={t('workspaceAccess.folderAccess', { name: folder.name })} className="rounded-md border bg-background p-2 text-sm" disabled={disabled || busy} value={folder.writable ? 'write' : 'read'} onChange={event => void perform(() => window.electronAPI.companion.updateWorkspace(folder.id, event.target.value === 'write'))}><option value="read">{t('workspaceAccess.readOnly')}</option><option value="write">{t('workspaceAccess.readWrite')}</option></select>
        <Button size="icon" variant="ghost" disabled={disabled || busy} aria-label={t('workspaceAccess.removeAccess', { name: folder.name })} onClick={() => void perform(() => window.electronAPI.companion.updateWorkspace(folder.id, null))}><Trash2 size={15} /></Button></div>)}
      {error && <div role="alert" className="text-destructive"><ErrorText error={error} /></div>}
    </DialogContent></Dialog>}
  </>
}

export function WorkspaceAgentStatus({ snapshot, onReply, disabled = false, showTools = true }: {
  snapshot: AgentSnapshot | null; onReply?(id: string, allow: boolean): Promise<void>; disabled?: boolean; showTools?: boolean
}) {
  const { t } = useTranslation()
  const [replying, setReplying] = useState('')
  const [error, setError] = useState('')
  if (!snapshot) return null
  const reply = async (id: string, allow: boolean) => {
    setReplying(id); setError('')
    try { await onReply?.(id, allow) }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { setReplying('') }
  }
  return <div data-agent-activity={snapshot.sessionId} className="space-y-2 text-xs" aria-live="polite">
    {error && <div role="alert" className="text-destructive"><ErrorText error={error} /></div>}
    {showTools && !!snapshot.tools.length && <details className="mt-2 rounded-md border p-2" open={snapshot.running || undefined}><summary className="cursor-pointer">{t('workspaceAccess.actions')} · {snapshot.tools.length}</summary><ul className="mt-2 space-y-1">{snapshot.tools.map(tool => <li key={tool.id} className="break-words">{tool.name} · {tool.status}{tool.title ? ' · ' + tool.title : ''}</li>)}</ul></details>}
    {snapshot.permissions.map(permission => <div role="alert" className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3" key={permission.id}><p className="font-medium">{t('workspaceAccess.needsApproval')} · {permission.permission}</p><pre className="mt-1 whitespace-pre-wrap break-all font-sans">{permission.patterns.join('\n')}</pre><div className="mt-2 flex gap-2"><Button size="sm" disabled={disabled || !!replying || !onReply} onClick={() => void reply(permission.id, true)}>{t('workspaceAccess.allowOnce')}</Button><Button size="sm" variant="outline" disabled={disabled || !!replying || !onReply} onClick={() => void reply(permission.id, false)}>{t('workspaceAccess.reject')}
</Button></div></div>)}
  </div>
}
