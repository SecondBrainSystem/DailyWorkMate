import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { needingYou, nextNeedingYou, type AgentCard, type AgentStatus, type BoardSettings, type BoardSnapshot } from '@shared/agentBoard'
import type { ActivityState } from '@/lib/terminalActivity'

/** Ctrl+Shift+letter (⌘⇧ on a Mac) reaches no shell program; Ctrl+J alone is a line feed and Claude Code's newline. */
export const BOARD_SHORTCUT = 'Control+Shift+J'
export const isBoardShortcut = (event: KeyboardEvent) => event.code === 'KeyJ' && event.shiftKey && !event.altKey && event.ctrlKey !== event.metaKey && !event.isComposing

/** The mark a tab shows for an agent's status. */
export function boardActivity(status: AgentStatus | undefined): ActivityState {
  return status === 'waiting' ? 'waiting' : status === 'error' ? 'error' : status === 'running' ? 'working' : status === 'review' ? 'done' : 'idle'
}

/**
 * The board's latest picture. Main pushes a new one whenever a status changes; a click on a desktop notification
 * asks the window to open that agent (`onOpen`).
 */
export function useAgentBoard(enabled: boolean, onOpen: (card: AgentCard) => void, onError: (message: string) => void) {
  const api = typeof window !== 'undefined' ? window.electronAPI?.agentBoard : undefined
  const [board, setBoard] = useState<BoardSnapshot | null>(null)
  const callbacks = useRef({ onOpen, onError }); callbacks.current = { onOpen, onError }
  useEffect(() => {
    if (!api || !enabled) return
    let alive = true, pushed = false
    const stop = api.onEvent(event => {
      if (!alive) return
      if (event.type === 'snapshot') { pushed = true; setBoard(event.snapshot); return }
      // Read the board again: the notification may be older than the snapshot this window holds.
      void api.snapshot().then(next => {
        if (!alive) return
        setBoard(next)
        const card = next.cards.find(item => item.id === event.id)
        if (card) callbacks.current.onOpen(card)
      }).catch(error => callbacks.current.onError(String(error)))
    })
    // A snapshot pushed while this request was under way is newer; keep it.
    void api.snapshot().then(next => { if (alive && !pushed) setBoard(next) }).catch(error => callbacks.current.onError(String(error)))
    return () => { alive = false; stop() }
  }, [api, enabled])
  const run = useCallback((operation: () => Promise<BoardSnapshot>) => {
    void operation().then(setBoard).catch(error => callbacks.current.onError(error instanceof Error ? error.message : String(error)))
  }, [])
  const cards = board?.cards ?? []
  const needs = useMemo(() => needingYou(cards), [cards])
  return {
    available: !!api,
    cards,
    settings: board?.settings,
    needs,
    next: (fromId?: string) => nextNeedingYou(cards, fromId),
    markDone: (id: string) => { if (api) run(() => api.markDone(id)) },
    reopen: (id: string) => { if (api) run(() => api.reopen(id)) },
    stop: (id: string) => { if (api) run(() => api.stop(id)) },
    setSettings: (settings: BoardSettings) => { if (api) run(() => api.setSettings(settings)) },
  }
}
export type AgentBoardModel = ReturnType<typeof useAgentBoard>
