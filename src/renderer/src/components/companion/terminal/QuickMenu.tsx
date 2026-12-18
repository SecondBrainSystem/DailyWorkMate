import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown } from 'lucide-react'

export interface QuickItem { id: string; group: string; name: string; detail?: string; icon?: ReactNode; disabled?: string; run: () => void }

/** Finds and starts anything from the keyboard: shells, servers, saved commands and panel actions. */
export function QuickMenu({ open, onOpenChange, items }: { open: boolean; onOpenChange: (open: boolean) => void; /** Built only while open. */ items: () => QuickItem[] }) {
  const { t } = useTranslation()
  const root = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null), list = useRef<HTMLDivElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const [query, setQuery] = useState(''), [at, setAt] = useState(0), [height, setHeight] = useState(0)
  // The terminal panel clips what leaves it, so the list is as tall as the room below the button.
  useLayoutEffect(() => {
    if (!open || !root.current) return
    const measure = () => { const area = root.current?.closest('.unified-terminal')?.getBoundingClientRect(), from = root.current?.getBoundingClientRect(); if (area && from) setHeight(Math.max(160, Math.min(416, area.bottom - from.bottom - 14))) }
    measure(); window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [open])
  const id = useId()
  const close = (restore: boolean) => { onOpenChange(false); if (restore) (returnFocus.current?.isConnected ? returnFocus.current : button.current)?.focus() }
  useEffect(() => {
    if (!open) return
    returnFocus.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null
    setQuery(''); setAt(0)
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) onOpenChange(false) }
    document.addEventListener('pointerdown', outside, true)
    return () => document.removeEventListener('pointerdown', outside, true)
  }, [open])
  useEffect(() => { list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' }) }, [at, query])
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const shown = open ? items().filter(item => words.every(word => [item.name, item.detail || '', item.group].join('\n').toLowerCase().includes(word))) : []
  const selected = Math.min(at, Math.max(0, shown.length - 1))
  const run = (item: QuickItem | undefined) => { if (!item || item.disabled) return; close(false); item.run() }
  return <div ref={root} className="quick-menu">
    <button ref={button} type="button" className="quick-menu-button" aria-label={t('terminal.quick.label')} title={t('terminal.quick.title')} aria-haspopup="dialog" aria-expanded={open} onClick={() => open ? close(true) : onOpenChange(true)}><ChevronDown size={14} /></button>
    {open && <div className="quick-menu-panel" role="dialog" aria-label={t('terminal.quick.label')} data-state="open" style={{ maxHeight: height || undefined }} onKeyDown={event => {
      if (event.nativeEvent.isComposing) return
      const steps: Record<string, number> = { ArrowDown: selected + 1, ArrowUp: selected - 1, Home: 0, End: shown.length - 1 }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true) }
      else if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); run(shown[selected]) }
      else if (event.key in steps && shown.length && !((event.key === 'Home' || event.key === 'End') && query)) { event.preventDefault(); event.stopPropagation(); setAt((steps[event.key] + shown.length) % shown.length) }
    }}>
      <input autoFocus role="combobox" aria-expanded="true" aria-controls={id} aria-activedescendant={shown.length ? id + '-' + selected : undefined} aria-label={t('terminal.quick.search')} placeholder={t('terminal.quick.search')} spellCheck={false} value={query} onChange={event => { setQuery(event.target.value); setAt(0) }} />
      <div ref={list} id={id} role="listbox" aria-label={t('terminal.quick.label')}>
        {shown.map((item, index) => <div key={item.id}>
          {item.group !== shown[index - 1]?.group && <small role="presentation">{item.group}</small>}
          <button type="button" role="option" id={id + '-' + index} tabIndex={-1} aria-selected={index === selected} aria-disabled={!!item.disabled} title={item.disabled || item.detail} onMouseMove={() => { if (index !== selected) setAt(index) }} onClick={() => run(item)}>{item.icon}<span>{item.name}</span>{(item.disabled || item.detail) && <small>{item.disabled || item.detail}</small>}</button>
        </div>)}
        {!shown.length && <p>{t('terminal.quick.nothing')}</p>}
      </div>
    </div>}
  </div>
}
