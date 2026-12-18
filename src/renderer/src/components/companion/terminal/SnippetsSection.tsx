import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { BookmarkPlus, Pencil, Plus, Trash2, X } from 'lucide-react'
import { useConfirm } from '@/components/ui/confirmation-provider'
import { clearHistory, forgetCommand, historyEnabled, onHistory, readHistory, searchHistory, setHistoryEnabled } from '@/lib/terminalHistory'
import { onSnippets, readSnippets, removeSnippet, saveSnippet, type TerminalSnippet } from '@/lib/terminalSnippets'

const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason)

/** Saved commands, typed into the selected terminal with one click. `ready`: a running terminal is selected. */
export function SnippetsSection({ visible, ready, onInsert }: { visible: boolean; ready: boolean; onInsert: (snippet: TerminalSnippet) => void }) {
  const { t } = useTranslation()
  const confirm = useConfirm(visible)
  const [snippets, setSnippets] = useState(readSnippets), [query, setQuery] = useState(''), [error, setError] = useState('')
  const [draft, setDraft] = useState<Partial<TerminalSnippet> | null>(null)
  useEffect(() => onSnippets(() => setSnippets(readSnippets())), [])
  const words = query.trim().toLowerCase()
  const shown = snippets.filter(item => !words || [item.name, item.command, item.group].some(value => value.toLowerCase().includes(words)))
  const groups = [...new Set(shown.map(item => item.group))].sort()
  const save = (value: Partial<TerminalSnippet>) => { try { saveSnippet(value); setDraft(null); setError('') } catch (reason) { setError(message(reason)) } }
  return <div className="terminal-side-body">
    <div className="terminal-side-search"><input aria-label={t('remote.snippets.search')} placeholder={t('remote.snippets.search')} value={query} onChange={event => setQuery(event.target.value)} />
      <button type="button" aria-label={t('remote.snippets.add')} title={t('remote.snippets.add')} onClick={() => { setError(''); setDraft({ run: true }) }}><Plus size={15} /></button></div>
    {draft && <form className="terminal-side-card" onSubmit={event => { event.preventDefault(); save(draft) }}>
      <label>{t('remote.snippets.command')}<textarea autoFocus required rows={3} spellCheck={false} value={draft.command || ''} onChange={event => setDraft({ ...draft, command: event.target.value })} /></label>
      <label>{t('remote.snippets.name')}<input maxLength={80} value={draft.name || ''} onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
      <label>{t('remote.snippets.group')}<input maxLength={40} value={draft.group || ''} onChange={event => setDraft({ ...draft, group: event.target.value })} /></label>
      <label className="is-check"><input type="checkbox" checked={draft.run !== false} onChange={event => setDraft({ ...draft, run: event.target.checked })} />{t('remote.snippets.run')}</label>
      <div className="terminal-side-actions"><button type="submit" className="is-primary">{t('common.save')}</button><button type="button" onClick={() => setDraft(null)}>{t('common.cancel')}</button></div></form>}
    {error && <p className="terminal-side-error" role="alert">{error}</p>}
    {!snippets.length && !draft && <p className="terminal-side-note">{t('remote.snippets.empty')}</p>}
    {groups.map(group => <section key={group || '-'}>{group && <h4>{group}</h4>}<ul className="terminal-side-list">{shown.filter(item => item.group === group).map(item => <li key={item.id}>
      <button type="button" className="terminal-side-item" disabled={!ready} title={item.command} onClick={() => onInsert(item)}><span>{item.name}<small className="font-mono">{item.command.split('\n')[0]}</small></span></button>
      <span className="terminal-side-tools"><button type="button" aria-label={t('remote.snippets.edit', { name: item.name })} title={t('remote.snippets.edit', { name: item.name })} onClick={() => { setError(''); setDraft(item) }}><Pencil size={13} /></button>
        <button type="button" aria-label={t('remote.snippets.remove', { name: item.name })} title={t('remote.snippets.remove', { name: item.name })} onClick={async () => { if (await confirm(t('remote.snippets.removeConfirm', { name: item.name }))) removeSnippet(item.id) }}><Trash2 size={13} /></button></span></li>)}</ul></section>)}
  </div>
}

/** Commands typed at shell prompts in this app. Choosing one types it without running it. */
export function HistorySection({ visible, place, placeName, ready, onInsert }: { visible: boolean; place: string; placeName: string; ready: boolean; onInsert: (command: string) => void }) {
  const { t } = useTranslation()
  const confirm = useConfirm(visible)
  const [entries, setEntries] = useState(readHistory), [enabled, setEnabled] = useState(historyEnabled)
  const [query, setQuery] = useState(''), [everywhere, setEverywhere] = useState(false), [error, setError] = useState('')
  useEffect(() => onHistory(() => { setEntries(readHistory()); setEnabled(historyEnabled()) }), [])
  const shown = searchHistory(entries, query, everywhere ? undefined : place).slice(0, 200)
  return <div className="terminal-side-body">
    <div className="terminal-side-search"><input aria-label={t('remote.history.search')} placeholder={t('remote.history.search')} spellCheck={false} value={query} onChange={event => setQuery(event.target.value)} /></div>
    <label className="terminal-side-check"><input type="checkbox" checked={everywhere} onChange={event => setEverywhere(event.target.checked)} />{t('remote.history.everywhere', { name: placeName })}</label>
    <label className="terminal-side-check"><input type="checkbox" checked={enabled} onChange={event => setHistoryEnabled(event.target.checked)} />{t('remote.history.enabled')}</label>
    {error && <p className="terminal-side-error" role="alert">{error}</p>}
    {!shown.length && <p className="terminal-side-note">{t(enabled ? 'remote.history.empty' : 'remote.history.off')}</p>}
    <ul className="terminal-side-list">{shown.map(item => <li key={item.place + '\n' + item.command}>
      <button type="button" className="terminal-side-item" disabled={!ready} title={item.command} onClick={() => onInsert(item.command)}><span className="font-mono">{item.command}</span>{item.count > 1 && <small>×{item.count}</small>}</button>
      <span className="terminal-side-tools"><button type="button" aria-label={t('remote.history.keep')} title={t('remote.history.keep')} onClick={() => { try { saveSnippet({ command: item.command, run: false }) } catch (reason) { setError(message(reason)) } }}><BookmarkPlus size={13} /></button>
        <button type="button" aria-label={t('remote.history.forget')} title={t('remote.history.forget')} onClick={() => forgetCommand(item)}><X size={13} /></button></span></li>)}</ul>
    {!!entries.length && <div className="terminal-side-actions"><button type="button" onClick={async () => { if (await confirm(t('remote.history.clearConfirm'))) clearHistory(everywhere ? undefined : place) }}>{t(everywhere ? 'remote.history.clearAll' : 'remote.history.clear')}</button></div>}
    <p className="terminal-side-note">{t('remote.history.privacy')}</p>
  </div>
}
