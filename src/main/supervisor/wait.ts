import type { TerminalInfo } from '../../shared/terminalBrain'

export interface WaitDeps {
  info: (id: string) => Promise<TerminalInfo | undefined>
  sleep: (ms: number) => Promise<void>
  now: () => number
  signal?: AbortSignal
  /** Polling interval; events would only shorten the delay before the next check. */
  interval?: number
  /** Programs that report no state count as finished after this much silence (VS Code's output monitor uses 2 s). */
  quietMs?: number
}
export interface WaitOutcome { id: string; ready: boolean; reason: 'finished' | 'needs-user' | 'quiet' | 'idle' | 'exited' | 'closed' | 'timeout'; info?: TerminalInfo }

/**
 * Wait until terminals have a result: their program stopped working (finished, failed, or asks the user), a command
 * that started after the call ended at the next prompt, the process exited, or a program that reports nothing went
 * quiet after new output. A terminal that already holds a result or waits for the user is ready at once.
 */
export async function waitForTerminals(ids: string[], until: 'any' | 'all', timeoutMs: number, deps: WaitDeps): Promise<{ results: WaitOutcome[]; timedOut: boolean }> {
  const start = deps.now()
  const interval = deps.interval ?? 500, quiet = deps.quietMs ?? 2000
  const sawWorking = new Set<string>()
  const outcomes = new Map<string, WaitOutcome>()
  const judge = (id: string, info: TerminalInfo | undefined, first: boolean): WaitOutcome | undefined => {
    if (!info) return { id, ready: true, reason: 'closed' }
    if (info.status === 'exited' || info.status === 'error') return { id, ready: true, reason: 'exited', info }
    if (info.activity === 'working') { sawWorking.add(id); return undefined }
    if (info.activity === 'waiting') return { id, ready: true, reason: 'needs-user', info }
    if (sawWorking.has(id) || (first && (info.activity === 'done' || info.activity === 'error'))) return { id, ready: true, reason: 'finished', info }
    // A shell sitting at its prompt runs nothing; a command that ended since the call has its result.
    if (info.program === 'shell' && info.atPrompt && (first || (info.lastCommand?.endedAt ?? 0) >= start)) return { id, ready: true, reason: first ? 'idle' : 'finished', info }
    if (!first && info.lastOutputAt > start && deps.now() - info.lastOutputAt >= quiet) return { id, ready: true, reason: 'quiet', info }
    return undefined
  }
  for (let first = true; ; first = false) {
    if (deps.signal?.aborted) throw new DOMException('Wait cancelled', 'AbortError')
    for (const id of ids) {
      if (outcomes.has(id)) continue
      const outcome = judge(id, await deps.info(id), first)
      if (outcome) outcomes.set(id, outcome)
    }
    const done = until === 'any' ? outcomes.size > 0 : outcomes.size === ids.length
    const timedOut = !done && deps.now() - start >= timeoutMs
    if (done || timedOut) {
      const results = await Promise.all(ids.map(async id => outcomes.get(id) ?? { id, ready: false, reason: 'timeout' as const, info: await deps.info(id) }))
      return { results, timedOut }
    }
    await deps.sleep(Math.min(interval, Math.max(0, timeoutMs - (deps.now() - start))))
  }
}
