import { useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { dragTab, moveTarget } from '@/lib/tabDrag'

/**
 * Each child wraps a tab button and its close button, so both scroll into view together. With `onMove` the tabs can be
 * dragged into another order (or moved with Ctrl+Shift+← / →); each child then names itself in `data-session-tab`.
 */
export function ScrollableSessionTabs({ activeId, visible, label, className = '', onMove, children }: {
  activeId?: string; visible: boolean; label: string; className?: string; children: ReactNode
  /** `id` was moved in front of `before`, or to the end without one. */
  onMove?: (id: string, before?: string) => void
}) {
  const { t } = useTranslation()
  const id = useId()
  const strip = useRef<HTMLDivElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const items = useRef<HTMLDivElement>(null)
  const [edges, setEdges] = useState({ overflow: false, left: false, right: false })

  const measure = useCallback(() => {
    const root = strip.current, view = viewport.current, content = items.current
    if (!root || !view || !content || !root.clientWidth) return
    const next = {
      // Compare with the whole strip, so arrows disappear when tabs fit without them.
      overflow: content.scrollWidth > root.clientWidth + 1,
      left: view.scrollLeft > 1,
      right: view.scrollWidth - view.clientWidth - view.scrollLeft > 1,
    }
    setEdges(current => current.overflow === next.overflow && current.left === next.left && current.right === next.right ? current : next)
  }, [])

  const reveal = useCallback((tab?: HTMLElement | null) => {
    const view = viewport.current
    if (!view || !tab || !view.clientWidth) return
    const bounds = view.getBoundingClientRect(), target = tab.getBoundingClientRect()
    const left = bounds.left + 2, right = bounds.left + view.clientWidth - 2
    const delta = target.left < left || target.width > right - left ? target.left - left
      : target.right > right ? target.right - right : 0
    if (delta) view.scrollBy({ left: delta, behavior: 'instant' })
  }, [])

  const revealActive = useCallback(() => {
    reveal(items.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.parentElement)
  }, [reveal])

  useLayoutEffect(() => {
    if (!visible) return
    const root = strip.current, view = viewport.current, content = items.current
    if (!root || !view || !content) return
    const resize = () => { revealActive(); measure() }
    const observer = new ResizeObserver(resize)
    observer.observe(root); observer.observe(view); observer.observe(content)
    // React's wheel listener is passive. A native listener lets a mouse wheel move only the tabs.
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || view.scrollWidth <= view.clientWidth) return
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? view.clientWidth : 1
      if (!delta) return
      event.preventDefault()
      view.scrollBy({ left: delta * unit, behavior: 'instant' })
    }
    view.addEventListener('wheel', wheel, { passive: false })
    resize()
    return () => { observer.disconnect(); view.removeEventListener('wheel', wheel) }
  }, [visible, measure, revealActive])

  useLayoutEffect(() => {
    if (visible) { revealActive(); measure() }
  }, [activeId, visible, revealActive, measure])

  const scroll = (direction: number) => {
    const view = viewport.current
    if (view) view.scrollBy({ left: direction * Math.max(80, view.clientWidth * .8), behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' })
  }

  const moveByKey = (event: ReactKeyboardEvent) => {
    const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0
    const tab = (event.target as HTMLElement).closest<HTMLElement>('[role="tab"]')?.closest<HTMLElement>('[data-session-tab]')
    if (!onMove || !step || !tab || !(event.ctrlKey || event.metaKey) || !event.shiftKey || event.altKey) return
    event.preventDefault(); event.stopPropagation()
    const id = tab.dataset.sessionTab!, ids = [...items.current!.querySelectorAll<HTMLElement>('[data-session-tab]')].map(item => item.dataset.sessionTab!)
    const from = ids.indexOf(id), to = from + step
    if (to < 0 || to >= ids.length) return
    onMove(id, moveTarget(ids, from, to))
    // Moving the element drops its focus.
    requestAnimationFrame(() => tab.querySelector<HTMLElement>('[role="tab"]')?.focus())
  }

  return <div ref={strip} className={'session-tab-strip ' + className}>
    {edges.overflow && <button type="button" className="session-tab-scroll" aria-label={t('terminal.tabs.scrollLeft')} title={t('terminal.tabs.scrollLeft')} aria-controls={id} disabled={!edges.left} onClick={() => scroll(-1)}><ChevronLeft size={16} aria-hidden="true" /></button>}
    <div ref={viewport} id={id} className="session-tab-viewport" role="tablist" aria-label={label} onScroll={measure}
      onFocusCapture={event => {
        const tab = (event.target as HTMLElement).closest('[data-session-tab]')
        if (tab instanceof HTMLElement) reveal(tab)
      }}>
      <div ref={items} className="session-tab-items" onKeyDownCapture={moveByKey}
        onPointerDown={event => { if (onMove) dragTab(event.nativeEvent, items.current!, viewport.current!, onMove) }}>{children}</div>
    </div>
    {edges.overflow && <button type="button" className="session-tab-scroll" aria-label={t('terminal.tabs.scrollRight')} title={t('terminal.tabs.scrollRight')} aria-controls={id} disabled={!edges.right} onClick={() => scroll(1)}><ChevronRight size={16} aria-hidden="true" /></button>}
  </div>
}
