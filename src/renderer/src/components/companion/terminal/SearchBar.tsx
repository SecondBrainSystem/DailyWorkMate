import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ISearchOptions, SearchAddon } from '@xterm/addon-search'
import { CaseSensitive, ChevronDown, ChevronUp, Regex, WholeWord, X } from 'lucide-react'

const COLORS = { matchBackground: '#5a4a1f', matchOverviewRuler: '#c9a227', activeMatchBackground: '#c9a227', activeMatchColorOverviewRuler: '#ffd75e' }
/** Searches one terminal's output. Enter goes back through it, the way a terminal is read: newest first. */
export function SearchBar({ addon, onClose }: { addon: SearchAddon; onClose: () => void }) {
  const { t } = useTranslation()
  const input = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState(''), [invalid, setInvalid] = useState(false)
  const [options, setOptions] = useState<Pick<ISearchOptions, 'caseSensitive' | 'wholeWord' | 'regex'>>({})
  const [result, setResult] = useState({ resultIndex: -1, resultCount: 0 })
  useEffect(() => { input.current?.focus(); const listener = addon.onDidChangeResults(setResult); return () => { listener.dispose(); addon.clearDecorations() } }, [addon])
  const find = (forward: boolean, text = query, next = options, incremental = false) => {
    setInvalid(false)
    if (!text) { addon.clearDecorations(); setResult({ resultIndex: -1, resultCount: 0 }); return }
    if (next.regex) { try { new RegExp(text) } catch { setInvalid(true); return } }
    const search = { ...next, incremental, decorations: COLORS }
    if (forward) addon.findNext(text, search); else addon.findPrevious(text, search)
  }
  const toggle = (name: keyof typeof options, label: string, icon: JSX.Element) => <button type="button" aria-label={label} title={label} aria-pressed={!!options[name]} onClick={() => { const next = { ...options, [name]: !options[name] }; setOptions(next); find(false, query, next) }}>{icon}</button>
  return <div className="terminal-search" role="search" onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose() } }}>
    <input ref={input} aria-label={t('terminal.search.label')} aria-invalid={invalid} placeholder={t('terminal.search.label')} spellCheck={false} value={query}
      onChange={event => { setQuery(event.target.value); find(false, event.target.value, options, true) }}
      onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); find(event.shiftKey) } }} />
    <small role="status">{invalid ? t('terminal.search.invalid') : !query ? '' : result.resultCount ? (result.resultIndex < 0 ? '?' : result.resultIndex + 1) + '/' + result.resultCount : t('terminal.search.none')}</small>
    {toggle('caseSensitive', t('terminal.search.case'), <CaseSensitive size={15} />)}{toggle('wholeWord', t('terminal.search.word'), <WholeWord size={15} />)}{toggle('regex', t('terminal.search.regex'), <Regex size={14} />)}
    <button type="button" aria-label={t('terminal.search.previous')} title={t('terminal.search.previous')} disabled={!query} onClick={() => find(false)}><ChevronUp size={15} /></button>
    <button type="button" aria-label={t('terminal.search.next')} title={t('terminal.search.next')} disabled={!query} onClick={() => find(true)}><ChevronDown size={15} /></button>
    <button type="button" aria-label={t('terminal.search.close')} title={t('terminal.search.close')} onClick={onClose}><X size={15} /></button>
  </div>
}
