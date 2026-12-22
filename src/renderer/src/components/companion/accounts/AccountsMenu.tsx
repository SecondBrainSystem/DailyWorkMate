import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CornerDownLeft, FolderSearch, Play, Settings2, SquareTerminal } from 'lucide-react'
import { useErrorText } from '@/lib/errors'
import { AGENT_NAMES } from '@/lib/commandRuns'
import { useCliEnvironments } from '@/stores/cliEnvironmentStore'
import { DEFAULT_ACCOUNTS, isDefaultAccount, type CliAccountFound, type CliAccountKind, type CliEnvironment } from '@shared/cliEnvironments'

const KINDS: CliAccountKind[] = ['claude', 'codex', 'other']

/**
 * The accounts of every program: start one in a new terminal, switch the shown terminal to it, or only open a shell with
 * it. Blocked actions stay focusable, so their tooltip can say why.
 */
export function AccountsMenu({ folder, blocked, switchBlocked, current, onOpen, onSwitch, onManage }: {
  /** Where a new terminal opens. */
  folder: string
  /** Why no terminal can be opened, or the shown one cannot be switched ('' when it can). */
  blocked: string; switchBlocked: string
  /** The shown terminal's account. */
  current?: string
  onOpen: (account: string, start: boolean) => void; onSwitch: (account: string) => void; onManage: () => void
}) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const list = useCliEnvironments(state => state.list), overview = useCliEnvironments(state => state.overview), loadError = useCliEnvironments(state => state.error)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  // Signing in happens in a terminal, so it is read again each time the menu opens.
  useEffect(() => { const store = useCliEnvironments.getState(); if (!store.list) void store.load(); void store.inspect() }, [])
  const found = overview?.found ?? []
  const add = async (items: CliAccountFound[]) => {
    setBusy(true); setError('')
    try { for (const item of items) await useCliEnvironments.getState().adopt(item) } catch (reason) { setError(errorText(reason)) }
    setBusy(false)
  }
  const accounts = [...DEFAULT_ACCOUNTS, ...(list ?? [])]
  const row = (account: CliEnvironment) => {
    const state = overview?.states[account.id], name = isDefaultAccount(account.id) ? t('accounts.default') : account.name
    const program = account.kind === 'other' ? account.command || t('accounts.shellOnly') : AGENT_NAMES[account.kind]
    const starts = account.kind !== 'other' || !!account.command
    return <li key={account.id} data-account={account.id} aria-current={account.id === current || undefined}>
      <button type="button" className="ai-account-open" aria-disabled={!!blocked} title={blocked || (starts ? t('accounts.startTitle', { program, name }) : t('accounts.shellTitle', { name })) + (state?.path ? '\n' + state.path : '')} onClick={() => { if (!blocked) onOpen(account.id, true) }}>
        {starts ? <Play size={13} aria-hidden="true" /> : <SquareTerminal size={13} aria-hidden="true" />}
        <span className="ai-account-name">{name}</span>
        {account.kind === 'other' ? <small>{program}</small> : state && <small data-status={state.status}>{t('accounts.status.' + state.status)}</small>}
      </button>
      <button type="button" className="ai-account-action" aria-disabled={!!switchBlocked} aria-label={t('accounts.switchLabel', { name })} title={switchBlocked || t('accounts.switchTitle')} onClick={() => { if (!switchBlocked) onSwitch(account.id) }}><CornerDownLeft size={13} /></button>
      {starts && <button type="button" className="ai-account-action" aria-disabled={!!blocked} aria-label={t('accounts.shellLabel', { name })} title={blocked || t('accounts.shellTitle', { name })} onClick={() => { if (!blocked) onOpen(account.id, false) }}><SquareTerminal size={13} /></button>}
    </li>
  }
  return <div className="ai-accounts" data-ai-accounts-menu>
    <header><h3>{t('accounts.title')}</h3><button type="button" className="ai-account-manage" onClick={onManage}><Settings2 size={13} aria-hidden="true" />{t('accounts.manage')}</button></header>
    <p title={folder}>{t('accounts.menuHint', { folder })}</p>
    {KINDS.map(kind => { const mine = accounts.filter(account => account.kind === kind); return !!mine.length && <section key={kind} aria-label={kind === 'other' ? t('accounts.other') : AGENT_NAMES[kind]}>
      <h4>{kind === 'other' ? t('accounts.other') : AGENT_NAMES[kind]}</h4><ul>{mine.map(row)}</ul></section> })}
    {!!found.length && <section className="ai-accounts-found" aria-label={t('accounts.found')} data-accounts-found>
      <h4>{t('accounts.found')}</h4>
      <ul>{found.map(item => <li key={item.path}><span className="ai-account-open" title={item.path}><FolderSearch size={13} aria-hidden="true" /><span className="ai-account-name">{item.name}</span><small>{AGENT_NAMES[item.kind]} · {t('accounts.status.' + item.status)}</small></span>
        <button type="button" className="ai-account-action is-text" disabled={busy} aria-label={t('accounts.adoptLabel', { name: item.name })} onClick={() => { void add([item]) }}>{t('accounts.adopt')}</button></li>)}</ul>
      {found.length > 1 && <button type="button" className="ai-account-manage" disabled={busy} onClick={() => { void add(found) }}>{t('accounts.adoptAll', { count: found.length })}</button>}
    </section>}
    {(error || loadError) && <p role="alert" className="command-problem">{error || errorText(loadError)}</p>}
  </div>
}
