import { useEffect, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { KeyRound, ShieldAlert, ShieldCheck } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { useSshStore } from '@/stores/sshStore'
import type { SshPrompt, SshPromptReply } from '@shared/ssh'

/** Asks what only the user can answer while a server connects. Mounted once; questions wait in line. */
export function SshPromptDialog() {
  const start = useSshStore(state => state.start), prompt = useSshStore(state => state.prompts[0])
  useEffect(start, [start])
  return prompt ? <Question key={prompt.id} prompt={prompt} /> : null
}

function Question({ prompt }: { prompt: SshPrompt }) {
  const { t } = useTranslation()
  const canStore = useSshStore(state => state.canStoreSecrets)
  const [answers, setAnswers] = useState<string[]>(() => prompt.fields.map(() => ''))
  const [remember, setRemember] = useState(false)
  const [understood, setUnderstood] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const hostKey = prompt.kind === 'host-key' || prompt.kind === 'host-key-changed', changed = prompt.kind === 'host-key-changed'
  const reply = async (value: SshPromptReply) => {
    if (busy) return
    setBusy(true)
    try { await window.electronAPI.ssh.reply(prompt.id, value) }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); setBusy(false); void useSshStore.getState().refresh() }
  }
  const submit = (event: FormEvent) => { event.preventDefault(); if (!changed || understood) void reply({ accept: true, ...(hostKey ? {} : { answers, remember }) }) }
  const title = t('remote.prompt.' + (hostKey ? changed ? 'changedTitle' : 'newTitle' : prompt.kind === 'passphrase' ? 'passphraseTitle' : prompt.kind === 'interactive' ? 'interactiveTitle' : 'passwordTitle'))
  return <Dialog open onOpenChange={open => { if (!open) void reply({ accept: false }) }}>
    <DialogContent className="max-w-md" onInteractOutside={event => event.preventDefault()}>
      <form onSubmit={submit} className="grid gap-4">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 pr-8">{changed ? <ShieldAlert size={18} className="shrink-0 text-danger" /> : hostKey ? <ShieldCheck size={18} className="shrink-0" /> : <KeyRound size={18} className="shrink-0" />}{title}</DialogTitle>
          <DialogDescription className="break-words"><strong>{prompt.hostName}</strong> · {prompt.address}</DialogDescription>
        </DialogHeader>
        {hostKey && <>
          <p className={'text-sm leading-relaxed' + (changed ? ' text-danger' : '')}>{t(changed ? 'remote.prompt.changedHint' : 'remote.prompt.newHint')}</p>
          <dl className="ssh-fingerprints">
            {changed && prompt.previousFingerprint && <><dt>{t('remote.prompt.savedKey')}</dt><dd>{prompt.previousFingerprint}</dd></>}
            <dt>{changed ? t('remote.prompt.receivedKey') : t('remote.prompt.fingerprint')} · {prompt.keyType}</dt><dd>{prompt.fingerprint}</dd>
          </dl>
          {changed && <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" checked={understood} onChange={event => setUnderstood(event.target.checked)} />{t('remote.prompt.understood')}</label>}
        </>}
        {!hostKey && <>
          {prompt.attempt > 1 && <p className="text-sm text-danger" role="alert">{t(prompt.kind === 'passphrase' ? 'remote.prompt.wrongPassphrase' : prompt.kind === 'interactive' ? 'remote.prompt.wrongAnswer' : 'remote.prompt.wrongPassword')}</p>}
          {prompt.keyPath && <p className="break-all text-xs text-[var(--text-muted)]">{prompt.keyPath}</p>}
          {/* Written by the server: shown as its words, never as the app's. */}
          {(prompt.title || prompt.instructions) && <blockquote className="whitespace-pre-wrap break-words border-l-2 pl-3 text-sm text-[var(--text-secondary)]"><small className="block">{t('remote.prompt.serverSays')}</small>{[prompt.title, prompt.instructions].filter(Boolean).join('\n')}</blockquote>}
          {prompt.fields.map((field, index) => <label key={index} className="grid gap-1.5 text-sm">{field.label || t(prompt.kind === 'passphrase' ? 'remote.prompt.passphrase' : 'remote.prompt.password')}
            <Input autoFocus={!index} type={field.echo ? 'text' : 'password'} autoComplete="off" spellCheck={false} value={answers[index]} disabled={busy} onChange={event => setAnswers(current => current.map((answer, at) => at === index ? event.target.value : answer))} /></label>)}
          {prompt.canRemember && (canStore ? <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)} />{t('remote.prompt.remember')}</label>
            : <p className="text-xs text-[var(--text-muted)]">{t('remote.prompt.noStorage')}</p>)}
        </>}
        {error && <p className="text-sm text-danger" role="alert">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" autoFocus={hostKey} disabled={busy} onClick={() => void reply({ accept: false })}>{t('common.cancel')}</Button>
          <Button type="submit" variant={changed ? 'destructive' : 'default'} disabled={busy || (changed && !understood)}>{t(changed ? 'remote.prompt.replace' : hostKey ? 'remote.prompt.trust' : 'remote.prompt.continue')}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}
