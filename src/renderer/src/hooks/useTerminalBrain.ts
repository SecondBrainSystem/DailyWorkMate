import { useCallback, useEffect, useRef, useState } from 'react'
import type { BrainApprovalDecision, BrainApprovalRequest, TerminalAccessSettings, TerminalInfo } from '@shared/terminalBrain'

export interface WatchEvent { terminal: TerminalInfo; previous: TerminalInfo['activity']; at: number }

/** A watched terminal produced a result worth reporting: it finished, failed or now waits for the user. */
export function isReportable(previous: TerminalInfo['activity'], next: TerminalInfo['activity']) {
  if (next === 'waiting') return previous !== 'waiting'
  return previous === 'working' && (next === 'done' || next === 'error')
}

/**
 * Terminal access for one assistant conversation: the shared terminals and their live state, approval requests,
 * and a grant in the main process that the chat's tool calls use. The grant follows the conversation's settings.
 */
export function useTerminalBrain(access: TerminalAccessSettings, conversationId: string, onWatch?: (event: WatchEvent) => void) {
  const api = window.electronAPI?.supervisor
  const [terminals, setTerminals] = useState<TerminalInfo[]>([])
  const [approvals, setApprovals] = useState<BrainApprovalRequest[]>([])
  const grant = useRef<{ key: string; id: Promise<string> } | null>(null)
  const watch = useRef(onWatch); watch.current = onWatch
  const settings = useRef(access); settings.current = access
  const enabled = access.enabled && !!api && !!conversationId
  const key = JSON.stringify([conversationId, access.scope, access.mode])

  const refresh = useCallback(async () => {
    if (!api) return
    try { setTerminals(await api.list()) }
    catch (error) { console.error('[Terminal brain] List terminals:', error) }
  }, [api])

  useEffect(() => {
    if (!api) return
    const stop = api.onEvent(event => {
      if (event.type === 'terminals') setTerminals(event.terminals)
      else if (event.type === 'activity') {
        setTerminals(current => current.map(item => item.id === event.terminal.id ? event.terminal : item))
        const current = settings.current
        if (current.enabled && current.watch.includes(event.terminal.id) && isReportable(event.previous, event.terminal.activity))
          watch.current?.({ terminal: event.terminal, previous: event.previous, at: event.at })
      } else if (event.type === 'approval') setApprovals(current => [...current.filter(item => item.id !== event.request.id), event.request])
      else if (event.type === 'approval-closed') setApprovals(current => current.filter(item => item.id !== event.id))
    })
    void api.pending().then(setApprovals, error => console.error('[Terminal brain] Pending approvals:', error))
    return stop
  }, [api])

  // Keep the list fresh while access is on; events cover changes in between.
  useEffect(() => {
    if (!enabled) return
    void refresh()
    const timer = setInterval(() => void refresh(), 5000)
    return () => clearInterval(timer)
  }, [enabled, refresh])

  // A changed selection or permission ends the previous grant (its pending approvals are cancelled).
  useEffect(() => {
    const previous = grant.current
    if (previous && (!enabled || previous.key !== key)) {
      grant.current = null
      void previous.id.then(id => api?.revoke(id)).catch(error => console.error('[Terminal brain] Revoke access:', error))
    }
  }, [api, enabled, key])
  useEffect(() => () => {
    const previous = grant.current
    grant.current = null
    if (previous) void previous.id.then(id => api?.revoke(id)).catch(() => undefined)
  }, [api])

  /** The grant for the current settings, created on first use. */
  const grantId = useCallback(async () => {
    if (!api || !settings.current.enabled) throw new Error('Terminal access is off')
    const current = settings.current
    const wanted = JSON.stringify([conversationId, current.scope, current.mode])
    if (!grant.current || grant.current.key !== wanted) {
      const id = api.grant({ conversationId, scope: current.scope, mode: current.mode })
      grant.current = { key: wanted, id }
      id.catch(() => { if (grant.current?.id === id) grant.current = null })
    }
    return grant.current.id
  }, [api, conversationId])

  const approve = useCallback(async (id: string, decision: BrainApprovalDecision) => {
    if (!api) return
    await api.approve(id, decision)
    setApprovals(current => current.filter(item => item.id !== id))
  }, [api])

  const shared = access.scope === 'all' ? terminals : terminals.filter(terminal => access.scope.includes(terminal.id))
  return { available: !!api, terminals, shared, approvals, refresh, grantId, approve }
}
export type TerminalBrain = ReturnType<typeof useTerminalBrain>
