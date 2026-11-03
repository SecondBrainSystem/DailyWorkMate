/** Shared with the main process and terminal host, which mirror terminals headlessly. */
export * from '../../../shared/terminalActivity.ts'
import type { ActivityState } from '../../../shared/terminalActivity.ts'

const ACTIVITY_RANK: Record<ActivityState, number> = { waiting: 0, working: 1, error: 2, done: 3, idle: 4 }

/**
 * Display order of terminals, most in need of attention first: waiting for the user, working, failed, finished and
 * not yet looked at, idle; terminals whose process stopped come last. Equal ones keep their order (T1, T2 …).
 */
export function byActivity<T extends { activity: ActivityState; waitingFor?: unknown; status?: string }>(terminals: readonly T[]): T[] {
  const rank = (terminal: T) => (terminal.waitingFor ? 0 : ACTIVITY_RANK[terminal.activity] ?? 4)
    + (terminal.status === 'exited' || terminal.status === 'error' ? 10 : 0)
  return terminals.map((terminal, index) => ({ terminal, index, rank: rank(terminal) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index).map(item => item.terminal)
}
