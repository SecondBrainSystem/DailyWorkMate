import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, Search } from 'lucide-react'
import { cn } from '@/lib/utils'

export interface ModelOption { value: string; label: string }
export interface ModelGroup { label: string; options: ModelOption[] }

// Shared by the Assistant and AI Chat: the models picked most recently, newest first.
const RECENT_KEY = 'dailyworkmate.models.recent'
const RECENT_LIMIT = 6
const listeners = new Set<() => void>()
let cachedRaw: string | null | undefined
let cached: string[] = []
function readRecent(): string[] {
  let raw: string | null = null
  try { raw = localStorage.getItem(RECENT_KEY) } catch { return cached }
  if (raw === cachedRaw) return cached
  cachedRaw = raw
  try {
    const value: unknown = JSON.parse(raw || '[]')
    cached = Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && !!item && item.length <= 300).slice(0, RECENT_LIMIT) : []
  } catch { cached = [] }
  return cached
}
/** Remembers a model the user chose, for the "Recent" group of every model menu. */
export function recordRecentModel(model: string) {
  if (!model) return
  const next = [model, ...readRecent().filter(item => item !== model)].slice(0, RECENT_LIMIT)
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)) } catch (error) { console.warn('[Models] Save recent models:', error) }
  listeners.forEach(listener => listener())
}
export function useRecentModels(): string[] {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener) } }, readRecent)
}
/** Recent models that are still offered, labelled as in their own group. */
export function recentOptions(recent: string[], groups: ModelGroup[]): ModelOption[] {
  const all = new Map(groups.flatMap(group => group.options.map(option => [option.value, option] as const)))
  return recent.flatMap(value => all.has(value) ? [all.get(value)!] : [])
}

/**
 * A search button beside a model menu: type part of a model's name or ID and pick it with the arrow keys and Enter.
 * The menu itself stays a normal select, so the button only adds a faster way to reach a model in a long list.
 */
export function ModelSearch({ groups, value, onChange, disabled, className }: {
  groups: ModelGroup[]; value: string; onChange: (value: string) => void; disabled?: boolean; className?: string
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const id = useId()
  const recent = recentOptions(useRecentModels(), groups)
  const sections = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const matches = (option: ModelOption) => words.every(word => option.label.toLowerCase().includes(word) || option.value.toLowerCase().includes(word))
    const shown = [...(words.length ? [] : [{ label: t('modelSearch.recent'), options: recent }]), ...groups]
    return shown.map(group => ({ ...group, options: group.options.filter(matches) })).filter(group => group.options.length)
  }, [groups, query, recent, t])
  const flat = sections.flatMap(group => group.options)
  useEffect(() => { setActive(0) }, [query, open])
  useEffect(() => {
    if (!open) return
    const close = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [open])
  useEffect(() => { list.current?.querySelector('[data-active=true]')?.scrollIntoView({ block: 'nearest' }) }, [active])
  const finish = (choice?: string) => {
    setOpen(false); setQuery('')
    if (choice) { recordRecentModel(choice); if (choice !== value) onChange(choice) }
    trigger.current?.focus()
  }
  let position = -1
  return <div ref={root} className={cn('model-search', className)}>
    <button ref={trigger} type="button" className="model-search-trigger" aria-haspopup="listbox" aria-expanded={open} aria-label={t('modelSearch.open')} title={t('modelSearch.title')}
      disabled={disabled} onClick={() => setOpen(current => !current)}><Search size={14} aria-hidden="true" /></button>
    {open && <div className="model-search-panel" role="dialog" aria-label={t('modelSearch.open')}>
      <input autoFocus role="combobox" aria-expanded="true" aria-controls={id} aria-autocomplete="list" aria-activedescendant={flat[active] ? id + '-' + active : undefined}
        placeholder={t('modelSearch.placeholder')} value={query} onChange={event => setQuery(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); if (flat.length) setActive(current => (current + (event.key === 'ArrowDown' ? 1 : -1) + flat.length) % flat.length) }
          else if (event.key === 'Enter') { event.preventDefault(); if (flat[active]) finish(flat[active].value) }
          else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish() }
          else if (event.key === 'Tab') setOpen(false)
        }} />
      <ul ref={list} id={id} role="listbox" aria-label={t('modelSearch.results')}>
        {!flat.length && <li className="model-search-empty" role="presentation">{t('modelSearch.empty')}</li>}
        {sections.map(group => <li key={group.label} role="presentation"><span className="model-search-group" aria-hidden="true">{group.label}</span>
          <ul role="group" aria-label={group.label}>{group.options.map(option => {
            position += 1
            const index = position
            return <li key={group.label + ':' + option.value} id={id + '-' + index} role="option" aria-selected={option.value === value} data-active={index === active}
              onMouseEnter={() => setActive(index)} onMouseDown={event => event.preventDefault()} onClick={() => finish(option.value)}>
              <Check size={13} aria-hidden="true" className={option.value === value ? '' : 'invisible'} /><span>{option.label}</span>{option.label !== option.value && <small>{option.value}</small>}
            </li>
          })}</ul></li>)}
      </ul>
    </div>}
  </div>
}
