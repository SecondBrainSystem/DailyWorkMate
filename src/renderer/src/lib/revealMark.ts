const timers = new WeakMap<Element, ReturnType<typeof setTimeout>>()
/** As long as the `reveal-mark` animation in companion.css. */
const SHOWN_FOR = 1500

/**
 * Marks for a moment what the agent board opened (`data-revealed`). When that tab was in front already nothing else on
 * screen changes, and "Open" would look as if it had done nothing.
 */
export function markRevealed(element: HTMLElement | null | undefined) {
  if (!element) return
  clearTimeout(timers.get(element))
  element.removeAttribute('data-revealed')
  // Reading the layout lets the animation start again on a second click.
  void element.offsetWidth
  element.setAttribute('data-revealed', '')
  timers.set(element, setTimeout(() => element.removeAttribute('data-revealed'), SHOWN_FOR))
}
