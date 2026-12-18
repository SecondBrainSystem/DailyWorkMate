import { create } from 'zustand'
import type { SshConnectionInfo, SshHostView, SshPrompt, SshStatus } from '@shared/ssh'

interface SshState {
  /** False in older shells of the app without the SSH bridge: remote features are hidden. */
  available: boolean
  loaded: boolean
  hosts: SshHostView[]
  status: SshStatus
  prompts: SshPrompt[]
  canStoreSecrets: boolean
  error: string
  start: () => void
  refresh: () => Promise<void>
}
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
let started = false

/** Saved servers, their connections and open sign-in questions, shared by the terminal, files and workspaces. */
export const useSshStore = create<SshState>((set, get) => ({
  available: typeof window !== 'undefined' && !!window.electronAPI?.ssh,
  loaded: false, hosts: [], status: { connections: [], transfers: [] }, prompts: [], canStoreSecrets: false, error: '',
  start: () => {
    const api = window.electronAPI?.ssh
    if (!api || started) return
    started = true
    api.onEvent(event => {
      if (event.type === 'status') set({ status: event.status })
      else if (event.type === 'hosts') set({ hosts: event.hosts })
      else if (event.type === 'prompt') set(state => ({ prompts: [...state.prompts.filter(item => item.id !== event.prompt.id), event.prompt] }))
      else set(state => ({ prompts: state.prompts.filter(item => item.id !== event.id) }))
    })
    void get().refresh()
  },
  refresh: async () => {
    const api = window.electronAPI?.ssh
    if (!api) return
    try {
      const [hosts, status, prompts, canStoreSecrets] = await Promise.all([api.hosts(), api.status(), api.prompts(), api.canStoreSecrets()])
      set({ hosts, status, prompts, canStoreSecrets, loaded: true, error: '' })
    } catch (error) { set({ error: message(error), loaded: true }) }
  },
}))
export const connectionOf = (status: SshStatus, hostId: string | undefined): SshConnectionInfo | undefined => status.connections.find(item => item.hostId === hostId)
