/**
 * Shows streamed reply text a few times a second instead of on every chunk or animation frame.
 *
 * Every update re-renders the chat page and parses the growing answer again. Measured with a reply arriving at
 * 30 chunks a second, applying each one cost 25–30% of a CPU core in the renderer and 12–18% in the GPU process for
 * as long as the model wrote; a reader cannot tell 12 updates a second from 60. The first chunk is shown at once,
 * `flush()` applies what is pending right away (end of the reply, an error, Stop) and `cancel()` drops it.
 */
export const STREAM_TEXT_INTERVAL = 80
/** While the text is not on screen: another view or page, or a hidden window. */
export const STREAM_TEXT_INTERVAL_HIDDEN = 500

export interface TextThrottle {
  /** The whole text so far; replaces what was pushed before. */
  push(text: string): void
  flush(): void
  cancel(): void
}
export interface ThrottleClock { now(): number; setTimeout(run: () => void, ms: number): unknown; clearTimeout(handle: unknown): void }
const systemClock: ThrottleClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export function createTextThrottle(apply: (text: string) => void, interval: () => number = () => STREAM_TEXT_INTERVAL, clock: ThrottleClock = systemClock): TextThrottle {
  let pending: string | undefined
  let timer: unknown
  let scheduled = false
  let applied = -Infinity
  const stop = () => { if (scheduled) { clock.clearTimeout(timer); scheduled = false } }
  const flush = () => {
    stop()
    if (pending === undefined) return
    const text = pending
    pending = undefined
    applied = clock.now()
    apply(text)
  }
  return {
    push(text) {
      pending = text
      if (scheduled) return
      scheduled = true
      timer = clock.setTimeout(() => { scheduled = false; flush() }, Math.max(0, interval() - (clock.now() - applied)))
    },
    flush,
    cancel() { stop(); pending = undefined },
  }
}

/** The interval for text shown in a view that may be off screen. */
export const streamTextInterval = (shown: boolean): number =>
  shown && !(typeof document !== 'undefined' && document.hidden) ? STREAM_TEXT_INTERVAL : STREAM_TEXT_INTERVAL_HIDDEN
