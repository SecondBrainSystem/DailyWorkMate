import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { FolderOpen } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { foldersOf, useSshStore } from '@/stores/sshStore'
import { parseSshAddress, type SshAuthMethod, type SshHostInput, type SshHostView } from '@shared/ssh'

export const HOST_COLORS = ['#e5484d', '#f2994a', '#e2b93b', '#46a758', '#3b9eff', '#8e6cef', '#d6409f', '#8b8d98']
const select = 'h-9 w-full min-w-0 rounded-lg border border-input bg-card px-3 text-sm'

/** Adds or changes a saved server. `host` without an ID is a new one, possibly prefilled. */
export function HostEditor({ host, onClose, onSaved }: { host: Partial<SshHostView>; onClose: () => void; onSaved: (host: SshHostView) => void }) {
  const { t } = useTranslation()
  const hosts = useSshStore(state => state.hosts), canStore = useSshStore(state => state.canStoreSecrets)
  const [draft, setDraft] = useState({ name: '', host: '', port: 22, user: '', auth: 'auto' as SshAuthMethod, keyPath: '', jumpId: '', group: '', color: '', directory: '', startup: '', keepAlive: 30, ...host })
  const [password, setPassword] = useState(''), [forget, setForget] = useState(false)
  const [proxy, setProxy] = useState({ type: host.proxy?.type || '', host: host.proxy?.host || '', port: host.proxy?.port || 1080 })
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const set = (change: Partial<typeof draft>) => setDraft(current => ({ ...current, ...change }))
  const groups = [...new Set(hosts.map(item => item.group).filter(Boolean))]
  const secret = draft.auth === 'key' ? 'passphrase' as const : 'password' as const
  const saved = secret === 'password' ? host.savedPassword : host.savedPassphrase
  // `user@host:port` pasted into the address field fills all three fields.
  const splitAddress = () => { const parsed = /[@:]|^ssh\s/i.test(draft.host) ? parseSshAddress(draft.host) : undefined; if (parsed && !/^[0-9a-f:]+$/i.test(draft.host)) set({ host: parsed.host, port: parsed.port, ...(parsed.user ? { user: parsed.user } : {}) }) }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    setBusy(true); setError('')
    try {
      const { savedPassword: _password, savedPassphrase: _passphrase, ...fields } = draft
      const input = { ...fields, proxy: proxy.type ? { type: proxy.type as 'socks5' | 'http', host: proxy.host.trim(), port: proxy.port } : undefined } as SshHostInput
      let result = await window.electronAPI.ssh.saveHost(input)
      if (password) result = await window.electronAPI.ssh.setSecret(result.id, secret, password)
      else if (forget) result = await window.electronAPI.ssh.setSecret(result.id, secret, null)
      onSaved(result)
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); setBusy(false) }
  }
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }}>
    <DialogContent className="max-w-xl" onInteractOutside={event => event.preventDefault()}>
      <form className="ssh-host-form" onSubmit={event => void submit(event)}>
        <DialogHeader><DialogTitle>{t(host.id ? 'remote.host.edit' : 'remote.host.add')}</DialogTitle><DialogDescription>{t('remote.host.hint')}</DialogDescription></DialogHeader>
        <div className="ssh-host-grid">
          <label className="is-wide">{t('remote.host.address')}<Input autoFocus required value={draft.host} spellCheck={false} placeholder="server.example.com" onBlur={splitAddress} onChange={event => set({ host: event.target.value })} /></label>
          <label>{t('remote.host.port')}<Input type="number" min={1} max={65535} required value={draft.port || ''} onChange={event => set({ port: Number(event.target.value) })} /></label>
          <label className="is-wide">{t('remote.host.user')}<Input value={draft.user} spellCheck={false} autoComplete="off" placeholder={t('remote.host.userPlaceholder')} onChange={event => set({ user: event.target.value })} /></label>
          <label>{t('remote.host.name')}<Input value={draft.name} maxLength={80} placeholder={draft.host} onChange={event => set({ name: event.target.value })} /></label>
          <label className="is-wide">{t('remote.host.auth')}<select className={select} value={draft.auth} onChange={event => { set({ auth: event.target.value as SshAuthMethod }); setPassword(''); setForget(false) }}>
            {(['auto', 'password', 'key', 'agent'] as const).map(value => <option key={value} value={value}>{t('remote.host.auths.' + value)}</option>)}</select></label>
          <label>{t('remote.host.group')}<Input value={draft.group} maxLength={60} list="ssh-host-groups" onChange={event => set({ group: event.target.value })} /><datalist id="ssh-host-groups">{groups.map(group => <option key={group} value={group} />)}</datalist></label>
          {(draft.auth === 'key' || draft.auth === 'auto') && <label className="is-full">{t(draft.auth === 'key' ? 'remote.host.keyFile' : 'remote.host.keyFileOptional')}<span className="flex gap-2"><Input value={draft.keyPath} spellCheck={false} placeholder="~/.ssh/id_ed25519" onChange={event => set({ keyPath: event.target.value })} />
            <Button type="button" variant="outline" size="icon" className="shrink-0" aria-label={t('remote.host.pickKey')} title={t('remote.host.pickKey')} onClick={() => { void window.electronAPI.ssh.pickKey().then(file => { if (file) set({ keyPath: file }) }).catch(reason => setError(String(reason))) }}><FolderOpen size={16} /></Button></span></label>}
          {draft.auth !== 'agent' && canStore && <label className="is-full">{t(secret === 'password' ? 'remote.host.password' : 'remote.host.passphrase')}<Input type="password" autoComplete="new-password" value={password} placeholder={saved && !forget ? t('remote.host.savedPlaceholder') : t('remote.host.askPlaceholder')} onChange={event => { setPassword(event.target.value); setForget(false) }} />
            {saved && !password && <span className="flex items-center gap-2 font-normal"><input type="checkbox" checked={forget} onChange={event => setForget(event.target.checked)} />{t('remote.host.forget')}</span>}</label>}
        </div>
        <details className="ssh-host-more" open={!!(host.jumpId || host.proxy || host.startup || host.directory)}>
          <summary>{t('remote.host.more')}</summary>
          <div className="ssh-host-grid">
            <label className="is-wide">{t('remote.host.directory')}<Input value={draft.directory} spellCheck={false} placeholder="~" list="ssh-host-folders" onChange={event => set({ directory: event.target.value })} />
              {/* The folders its terminals used, as a start folder in one click. */}
              <datalist id="ssh-host-folders">{(host.id ? foldersOf(useSshStore.getState().folders, host.id) : []).map(folder => <option key={folder.path} value={folder.path}>{folder.label}</option>)}</datalist></label>
            <label>{t('remote.host.keepAlive')}<Input type="number" min={0} max={3600} value={draft.keepAlive} onChange={event => set({ keepAlive: Number(event.target.value) })} /></label>
            <label className="is-full">{t('remote.host.startup')}<Input value={draft.startup} spellCheck={false} placeholder="tmux attach || tmux new" onChange={event => set({ startup: event.target.value })} /></label>
            <label className="is-full">{t('remote.host.jump')}<select className={select} value={draft.jumpId} onChange={event => set({ jumpId: event.target.value })}><option value="">{t('remote.host.noJump')}</option>{hosts.filter(item => item.id !== host.id).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
            {!draft.jumpId && <><label>{t('remote.host.proxy')}<select className={select} value={proxy.type} onChange={event => setProxy(current => ({ ...current, type: event.target.value as typeof proxy.type }))}><option value="">{t('remote.host.noProxy')}</option><option value="socks5">SOCKS5</option><option value="http">HTTP</option></select></label>
              {proxy.type && <><label>{t('remote.host.proxyHost')}<Input required value={proxy.host} spellCheck={false} placeholder="127.0.0.1" onChange={event => setProxy(current => ({ ...current, host: event.target.value }))} /></label>
                <label>{t('remote.host.port')}<Input type="number" min={1} max={65535} required value={proxy.port || ''} onChange={event => setProxy(current => ({ ...current, port: Number(event.target.value) }))} /></label></>}</>}
          </div>
        </details>
        <fieldset className="ssh-host-colors"><legend>{t('remote.host.color')}</legend>
          <button type="button" aria-pressed={!draft.color} aria-label={t('remote.host.noColor')} title={t('remote.host.noColor')} className="is-none" onClick={() => set({ color: '' })} />
          {HOST_COLORS.map((color, index) => <button key={color} type="button" aria-pressed={draft.color === color} aria-label={t('remote.host.colorLabel', { n: index + 1 })} style={{ background: color }} onClick={() => set({ color })} />)}</fieldset>
        {error && <p className="text-sm text-danger" role="alert">{error}</p>}
        <DialogFooter><Button type="button" variant="outline" disabled={busy} onClick={onClose}>{t('common.cancel')}</Button><Button type="submit" disabled={busy || !draft.host.trim()}>{t('common.save')}</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}
