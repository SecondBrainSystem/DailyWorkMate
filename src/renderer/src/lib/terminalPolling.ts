import type { TerminalSnapshot } from '@shared/companion'

/**
 * Delay before the next poll of a Work terminal. Each poll crosses to the main process, so only a terminal that is
 * shown and producing output is read fast: after a second without output the pace drops (typing restores it, see
 * `wake`), and a terminal that is not on screen (another Work tab, or the Work view itself not shown) is read just
 * often enough to keep its activity indicator current.
 */
export function workPollDelay(shown: boolean, quiet: number): number {
  if (!shown) return 600
  return quiet < 12 ? 80 : quiet < 36 ? 250 : 500
}

export interface WorkTerminalPolling {
  /** Stop polling. */
  (): void
  /** Poll now and at the fast pace again: the user typed, or the terminal was shown. */
  wake(): void
}

/** Reattach output polling to the same live terminal after a temporary bridge failure. */
export function pollWorkTerminal(options: {
  initial: TerminalSnapshot
  poll: (id: string, cursor: number) => Promise<TerminalSnapshot>
  accept: (snapshot: TerminalSnapshot) => Promise<void>
  onError: (error: unknown, terminalEnded: boolean) => void
  /** Delay between successful polls, given the number of polls in a row without output. Defaults to 80 ms. */
  interval?: (quiet: number) => number
}): WorkTerminalPolling {
  let current = options.initial
  let cancelled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let polling = false
  // `again`: asked to poll while a poll was in flight, whose answer may already be stale.
  let again = false
  let quiet = 0
  const poll = async () => {
    if (cancelled || (!current.running && !current.starting)) return
    polling = true; again = false
    let delay: number | undefined
    try {
      const next = await options.poll(current.id, current.cursor)
      if (cancelled) return
      await options.accept(next)
      current = next
      quiet = next.data ? 0 : quiet + 1
      delay = options.interval?.(quiet) ?? 80
    } catch (error) {
      if (cancelled) return
      // Electron prefixes IPC errors, but both native engines retain this explicit message.
      const terminalEnded = /Terminal is no longer active/.test(error instanceof Error ? error.message : String(error))
      options.onError(error, terminalEnded)
      if (terminalEnded) return
      delay = 1500
    } finally { polling = false }
    if (cancelled || (!current.running && !current.starting)) return
    timer = setTimeout(() => void poll(), again ? 0 : delay)
  }
  void poll()
  const stop = () => { cancelled = true; clearTimeout(timer) }
  const wake = () => {
    if (cancelled) return
    quiet = 0
    if (polling) { again = true; return }
    clearTimeout(timer); void poll()
  }
  return Object.assign(stop, { wake })
}
