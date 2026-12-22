/** Horizontal place of a tab in its row. */
export interface TabSpan { left: number; width: number }

/** Where the tab `from` lands when it was dragged by `offset`: past every tab whose middle its leading edge crossed. */
export function dropIndex(tabs: readonly TabSpan[], from: number, offset: number): number {
  const left = tabs[from].left + offset, right = left + tabs[from].width
  const middle = (index: number) => tabs[index].left + tabs[index].width / 2
  let to = from
  while (offset > 0 && to + 1 < tabs.length && right > middle(to + 1)) to++
  while (offset < 0 && to > 0 && left < middle(to - 1)) to--
  return to
}
/** The tab that `from` ends up in front of when it moves to index `to`; undefined at the end. */
export const moveTarget = (ids: readonly string[], from: number, to: number): string | undefined => ids[to > from ? to + 1 : to]

/** Movement before a press becomes a drag, so a click with a shaky hand still selects the tab. */
const THRESHOLD = 5
const EDGE = 28
const SCROLL_STEP = 7

/**
 * Follows a press on a tab in `row` (children named by `data-session-tab`) and reorders by dragging. The tabs only move
 * visually until the pointer is released; Esc or a cancelled pointer puts them back. A press that never moves stays an
 * ordinary click. Touch keeps scrolling the row.
 */
export function dragTab(press: PointerEvent, row: HTMLElement, viewport: HTMLElement, onMove: (id: string, before?: string) => void) {
  const target = press.target as HTMLElement
  const tab = target.closest('[role="tab"]')?.closest<HTMLElement>('[data-session-tab]')
  if (!tab || press.button !== 0 || press.pointerType === 'touch' || target.closest('input')) return
  const tabs = [...row.querySelectorAll<HTMLElement>('[data-session-tab]')], from = tabs.indexOf(tab)
  if (tabs.length < 2) return
  const startX = press.clientX, startScroll = viewport.scrollLeft
  // The press moves focus to the tab button; the terminal (and its IME) gets it back after a drag.
  const focused = document.activeElement
  const origin = row.getBoundingClientRect().left
  const spans = tabs.map(item => { const box = item.getBoundingClientRect(); return { left: box.left - origin, width: box.width } })
  const step = spans[from].width + (spans.length > 1 ? spans[1].left - spans[0].left - spans[0].width : 0)
  const last = spans[spans.length - 1]
  let dragging = false, x = startX, to = from, frame = 0
  const show = () => {
    const moved = x - startX + viewport.scrollLeft - startScroll
    const offset = Math.max(spans[0].left - spans[from].left, Math.min(last.left + last.width - spans[from].left - spans[from].width, moved))
    to = dropIndex(spans, from, offset)
    tabs.forEach((item, index) => {
      const shift = index === from ? offset : index > from && index <= to ? -step : index < from && index >= to ? step : 0
      item.style.transform = shift ? `translateX(${shift}px)` : ''
    })
  }
  // Near an edge of a row that does not fit, the row scrolls along.
  const scroll = () => {
    frame = requestAnimationFrame(scroll)
    const box = viewport.getBoundingClientRect(), before = viewport.scrollLeft
    if (x < box.left + EDGE) viewport.scrollLeft -= SCROLL_STEP; else if (x > box.right - EDGE) viewport.scrollLeft += SCROLL_STEP
    if (viewport.scrollLeft !== before) show()
  }
  const move = (event: PointerEvent) => {
    if (event.pointerId !== press.pointerId) return
    x = event.clientX
    if (!dragging) {
      if (Math.abs(x - startX) < THRESHOLD) return
      dragging = true
      try { row.setPointerCapture(press.pointerId) } catch { /* released meanwhile */ }
      row.classList.add('is-sorting'); tab.classList.add('is-dragged')
      frame = requestAnimationFrame(scroll)
    }
    show()
  }
  const finish = (commit: boolean) => {
    window.removeEventListener('pointermove', move, true); window.removeEventListener('pointerup', up, true)
    window.removeEventListener('pointercancel', cancel, true); window.removeEventListener('keydown', key, true)
    if (!dragging) return
    dragging = false
    cancelAnimationFrame(frame)
    row.classList.remove('is-sorting'); tab.classList.remove('is-dragged')
    for (const item of tabs) item.style.transform = ''
    // The release also makes a click, which would select a tab.
    const swallow = (event: MouseEvent) => { event.preventDefault(); event.stopPropagation() }
    window.addEventListener('click', swallow, true)
    setTimeout(() => window.removeEventListener('click', swallow, true), 0)
    const ids = tabs.map(item => item.dataset.sessionTab!)
    if (commit && to !== from) onMove(ids[from], moveTarget(ids, from, to))
    if (focused instanceof HTMLElement && focused !== document.body) requestAnimationFrame(() => { if (focused.isConnected) focused.focus({ preventScroll: true }) })
  }
  const up = (event: PointerEvent) => { if (event.pointerId === press.pointerId) finish(true) }
  const cancel = (event: PointerEvent) => { if (event.pointerId === press.pointerId) finish(false) }
  const key = (event: KeyboardEvent) => { if (event.key !== 'Escape' || !dragging) return; event.preventDefault(); event.stopPropagation(); finish(false) }
  window.addEventListener('pointermove', move, true); window.addEventListener('pointerup', up, true)
  window.addEventListener('pointercancel', cancel, true); window.addEventListener('keydown', key, true)
}
