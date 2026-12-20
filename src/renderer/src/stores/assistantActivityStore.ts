import { create } from 'zustand'
import type { ActivityState } from '@/lib/terminalActivity'

/** The assistant chat's background state, written by the (always mounted) Assistant page and shown in the sidebar. */
export const useAssistantActivity = create<{ state: ActivityState; setState: (state: ActivityState) => void }>(set => ({
  state: 'idle',
  setState: state => set({ state }),
}))
