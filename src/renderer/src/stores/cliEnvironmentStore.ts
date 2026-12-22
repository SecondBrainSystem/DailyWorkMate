import { create } from 'zustand'
import type { CliAccountFound, CliAccountOverview, CliEnvironment, CliEnvironmentInput } from '@shared/cliEnvironments'

interface CliEnvironmentState {
  /** null until loaded. */
  list: CliEnvironment[] | null
  /** Which accounts are signed in, and sign-in folders of this computer that are not in the list; null until asked for. */
  overview: CliAccountOverview | null
  error: string
  load: () => Promise<void>
  /** Read again: a sign-in happens in a terminal, outside this list. */
  inspect: () => Promise<void>
  save: (input: CliEnvironmentInput) => Promise<CliEnvironment>
  /** Adds a sign-in folder found on this computer. */
  adopt: (found: CliAccountFound) => Promise<CliEnvironment>
  remove: (id: string) => Promise<void>
}
let loading: Promise<void> | undefined
const text = (error: unknown) => error instanceof Error ? error.message : String(error)

/** The user's AI accounts (launch environments), shared by the terminals and every place that picks an agent. */
export const useCliEnvironments = create<CliEnvironmentState>((set, get) => ({
  list: null, overview: null, error: '',
  load: () => {
    const api = window.electronAPI?.cliEnvironments
    // Older main processes have none: nothing to choose.
    if (!api) { set({ list: [] }); return Promise.resolve() }
    loading ??= api.list().then(list => set({ list, error: '' }), error => set({ list: get().list ?? [], error: text(error) }))
      .finally(() => { loading = undefined })
    return loading
  },
  inspect: async () => {
    const api = window.electronAPI?.cliEnvironments
    if (!api?.overview) return
    try { set({ overview: await api.overview() }) } catch (error) { set({ error: text(error) }) }
  },
  save: async input => {
    const saved = await window.electronAPI.cliEnvironments.save(input)
    set(state => { const list = state.list ?? []; return { list: list.some(item => item.id === saved.id) ? list.map(item => item.id === saved.id ? saved : item) : [...list, saved] } })
    void get().inspect()
    return saved
  },
  adopt: found => get().save({ kind: found.kind, name: found.name, variables: found.variables }),
  remove: async id => {
    await window.electronAPI.cliEnvironments.remove(id)
    set(state => ({ list: (state.list ?? []).filter(item => item.id !== id) }))
    void get().inspect()
  },
}))
