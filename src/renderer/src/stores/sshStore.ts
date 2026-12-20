import { create } from 'zustand'
import { rankRemoteFolders, remoteFolderLabel, type RemoteFolderIndex, type SshConnectionInfo, type SshHostView, type SshPrompt, type SshStatus } from '@shared/ssh'

interface SshState {
  /** False in older shells of the app without the SSH bridge: remote features are hidden. */
  available: boolean
  loaded: boolean
  hosts: SshHostView[]
  /** Folders the terminals used on each server, and pinned ones. */
  folders: RemoteFolderIndex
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
  loaded: false, hosts: [], folders: {}, status: { connections: [], transfers: [] }, prompts: [], canStoreSecrets: false, error: '',
  start: () => {
    const api = window.electronAPI?.ssh
    if (!api || started) return
    started = true
    api.onEvent(event => {
      if (event.type === 'status') set({ status: event.status })
      else if (event.type === 'hosts') set({ hosts: event.hosts })
      else if (event.type === 'folders') set({ folders: event.folders })
      else if (event.type === 'prompt') set(state => ({ prompts: [...state.prompts.filter(item => item.id !== event.prompt.id), event.prompt] }))
      else set(state => ({ prompts: state.prompts.filter(item => item.id !== event.id) }))
    })
    void get().refresh()
  },
  refresh: async () => {
    const api = window.electronAPI?.ssh
    if (!api) return
    try {
      // An older main process has no folder list: the rest still works.
      const [hosts, status, prompts, canStoreSecrets, folders] = await Promise.all([api.hosts(), api.status(), api.prompts(), api.canStoreSecrets(), api.folders ? api.folders().catch(() => ({})) : {}])
      set({ hosts, status, prompts, canStoreSecrets, folders, loaded: true, error: '' })
    } catch (error) { set({ error: message(error), loaded: true }) }
  },
}))
/** A server's folders, pinned first, then the most used lately; `label` shows the home folder as `~`. */
export const foldersOf = (index: RemoteFolderIndex, hostId: string) => {
  const set = index[hostId]
  return set ? rankRemoteFolders(set.folders).map(folder => ({ ...folder, label: remoteFolderLabel(folder.path, set.home) })) : []
}
export const connectionOf = (status: SshStatus, hostId: string | undefined): SshConnectionInfo | undefined => status.connections.find(item => item.hostId === hostId)
