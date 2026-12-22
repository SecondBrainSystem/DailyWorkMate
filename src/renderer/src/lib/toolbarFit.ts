/**
 * How much text the toolbar shows. Its content differs by page, language, font size and proxy state, so the bar is
 * measured instead of guessed from its width: `data-compact` lists the steps in force (`"1 2"`), and index.css says
 * what each one gives up: the proxy address, the labels of the page's actions, those of the other section tabs, those
 * of the page switch and the proxy state, the remaining text, and at last some of the spacing.
 */
export const TOOLBAR_STEPS = 6

/** The first number of steps with which the content fits, from none on; all of them when nothing fits. */
export function stepsNeeded(fits: (steps: number) => boolean): number {
  let steps = 0
  while (!fits(steps) && steps < TOOLBAR_STEPS) steps++
  return steps
}

export const stepList = (steps: number) => Array.from({ length: steps }, (_, index) => index + 1).join(' ')

function fit(bar: HTMLElement) {
  const page = bar.querySelector<HTMLElement>('.toolbar-page'), end = bar.querySelector<HTMLElement>('.topbar-trailing')
  if (!page || !end || !bar.clientWidth) return
  const room = bar.getBoundingClientRect().right - parseFloat(getComputedStyle(bar).paddingRight)
  stepsNeeded(steps => {
    const list = stepList(steps)
    if (bar.dataset.compact !== list) bar.dataset.compact = list
    const title = page.querySelector<HTMLElement>('.page-header-title')
    return end.getBoundingClientRect().right <= room + 1 && page.scrollWidth <= page.clientWidth + 1
      && (!title || title.scrollWidth <= title.clientWidth + 1)
  })
}

/** Keeps `bar` fitted while it is shown; returns the clean-up. */
export function fitToolbar(bar: HTMLElement): () => void {
  let disposed = false, width = 0, frame = 0
  const update = () => { if (disposed) return; cancelAnimationFrame(frame); width = bar.clientWidth; fit(bar) }
  // The window's own resize event comes before the frame is laid out. The observer is for the rest (the sidebar opening
  // or closing) and waits for the next frame: changing the layout inside its callback is reported as an endless loop.
  const size = new ResizeObserver(() => { if (bar.clientWidth === width) return; cancelAnimationFrame(frame); frame = requestAnimationFrame(update) })
  const content = new MutationObserver(update), root = new MutationObserver(update)
  window.addEventListener('resize', update)
  size.observe(bar)
  content.observe(bar, { childList: true, characterData: true, subtree: true })
  // The font size setting changes every width in the bar but not the bar itself.
  root.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] })
  void document.fonts?.ready.then(update)
  update()
  return () => { disposed = true; cancelAnimationFrame(frame); window.removeEventListener('resize', update); size.disconnect(); content.disconnect(); root.disconnect() }
}
