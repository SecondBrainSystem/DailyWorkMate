import { useEffect } from 'react'
import { create } from 'zustand'
import type { AccountRest } from '@shared/types'

/** How often the running cooldowns are read again while a window that shows them is visible. */
export const ACCOUNT_HEALTH_POLL_MS = 10_000

interface AccountHealthState {
  /** Running cooldowns from the main process (accounts:health); expired ones are dropped by the selectors. */
  rests: AccountRest[]
  loadedAt: number | null
  error: string | null
  refresh: () => Promise<void>
  /** Lift every cooldown of the account; throws with the main process's message when it cannot. */
  clear: (accountId: string) => Promise<void>
}

export const useAccountHealthStore = create<AccountHealthState>((set, get) => ({
  rests: [],
  loadedAt: null,
  error: null,
  refresh: async () => {
    const api = window.electronAPI?.accounts
    if (!api?.health) return
    try {
      const rests = await api.health()
      set({ rests: Array.isArray(rests) ? rests : [], loadedAt: Date.now(), error: null })
    } catch (error) {
      console.error('[AccountHealth] Could not read cooldowns:', error)
      set({ error: error instanceof Error ? error.message : String(error) })
    }
  },
  clear: async (accountId) => {
    await window.electronAPI.accounts.clearHealth(accountId)
    set({ rests: get().rests.filter(rest => rest.accountId !== accountId) })
    await get().refresh()
  },
}))

let subscribers = 0
let timer: ReturnType<typeof setInterval> | undefined
const refreshVisible = () => { if (!document.hidden) void useAccountHealthStore.getState().refresh() }

function startPolling(): void {
  refreshVisible()
  timer = setInterval(refreshVisible, ACCOUNT_HEALTH_POLL_MS)
  document.addEventListener('visibilitychange', refreshVisible)
  window.addEventListener('focus', refreshVisible)
}

function stopPolling(): void {
  if (timer) clearInterval(timer)
  timer = undefined
  document.removeEventListener('visibilitychange', refreshVisible)
  window.removeEventListener('focus', refreshVisible)
}

/**
 * Keep the cooldowns fresh while the calling component is mounted: every 10 seconds while the
 * window is visible, and at once when it becomes visible again. Shared by every caller.
 */
export function useAccountHealthPolling(): void {
  useEffect(() => {
    subscribers += 1
    if (subscribers === 1) startPolling()
    else refreshVisible()
    return () => {
      subscribers -= 1
      if (subscribers === 0) stopPolling()
    }
  }, [])
}

const running = (rests: readonly AccountRest[], now: number) => rests.filter(rest => rest.until > now)

/**
 * Rests of one account that are still running: hard ones first, a rest of the whole account before rests of single
 * models (it is the one that blocks everything, and lists show only the first badges), then the longest.
 */
export function accountRests(rests: readonly AccountRest[], accountId: string, now = Date.now()): AccountRest[] {
  return running(rests, now)
    .filter(rest => rest.accountId === accountId)
    .sort((a, b) => Number(b.hard) - Number(a.hard) || Number(!b.model) - Number(!a.model) || b.until - a.until)
}

/** The hard rest that keeps the account from serving `model` (or any model, without one). */
export function blockingRest(rests: readonly AccountRest[], accountId: string, model?: string, now = Date.now()): AccountRest | undefined {
  const wanted = model?.toLowerCase()
  return accountRests(rests, accountId, now).find(rest => rest.hard && (!rest.model || (wanted !== undefined && rest.model === wanted)))
}

/** Accounts kept out of selection by a hard rest (of the account or of one of its models). */
export function coolingAccountIds(rests: readonly AccountRest[], now = Date.now()): Set<string> {
  return new Set(running(rests, now).filter(rest => rest.hard).map(rest => rest.accountId))
}

/** Number of accounts cooling down hard; for a badge. */
export const selectCoolingAccountCount = (state: Pick<AccountHealthState, 'rests'>): number => coolingAccountIds(state.rests).size
