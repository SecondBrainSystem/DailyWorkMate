import { create } from 'zustand'
import type { CliEnvironment, CliEnvironmentInput } from '@shared/cliEnvironments'

interface CliEnvironmentState {
  /** null until loaded. */
  list: CliEnvironment[] | null
  error: string
  load: () => Promise<void>
  save: (input: CliEnvironmentInput) => Promise<CliEnvironment>
  remove: (id: string) => Promise<void>
}
let loading: Promise<void> | undefined

/** The user's launch environments for Claude Code and Codex, shared by every place that picks an agent. */
export const useCliEnvironments = create<CliEnvironmentState>((set, get) => ({
  list: null, error: '',
  load: () => {
    const api = window.electronAPI?.cliEnvironments
    // Older main processes have none: nothing to choose.
    if (!api) { set({ list: [] }); return Promise.resolve() }
    loading ??= api.list().then(list => set({ list, error: '' }), error => set({ list: get().list ?? [], error: error instanceof Error ? error.message : String(error) }))
      .finally(() => { loading = undefined })
    return loading
  },
  save: async input => {
    const saved = await window.electronAPI.cliEnvironments.save(input)
    set(state => { const list = state.list ?? []; return { list: list.some(item => item.id === saved.id) ? list.map(item => item.id === saved.id ? saved : item) : [...list, saved] } })
    return saved
  },
  remove: async id => {
    await window.electronAPI.cliEnvironments.remove(id)
    set(state => ({ list: (state.list ?? []).filter(item => item.id !== id) }))
  },
}))
