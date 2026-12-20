import { create } from 'zustand'
import type { ActivityState } from '@/lib/terminalActivity'

/** The AI Chat page's background state, written by the (always mounted) AI Chat page and shown in the sidebar. */
export const useChatActivity = create<{ state: ActivityState; setState: (state: ActivityState) => void }>(set => ({
  state: 'idle',
  setState: state => set({ state }),
}))
