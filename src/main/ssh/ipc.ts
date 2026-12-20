import { app, dialog, ipcMain, safeStorage, shell, type BrowserWindow, type OpenDialogOptions } from 'electron'
import os from 'node:os'
import path from 'node:path'
import type { SshAPI, SshEvent, SshTransfer } from '../../shared/ssh'
import { openLocalDirectory } from '../companion/folders'
import { IpcChannels } from '../ipc/channels'
import type { TerminalClient } from '../terminal/client'
import { withWindowInputFocus } from '../window/inputFocus'
import { RemoteFolderStore } from './folders'
import { SshService } from './service'
import { SshHostStore } from './store'

/** A file being copied or listed on a slow line may take long; signing in adds the user's own time. */
const FILE_TIMEOUT = 12 * 60 * 1000

export const createSshStore = (home: string) => new SshHostStore(path.join(home, 'data', 'ssh'), {
  // Linux without a keyring "encrypts" with a key everyone knows: treated as no storage at all.
  available: () => safeStorage.isEncryptionAvailable() && !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text'),
  encrypt: text => safeStorage.encryptString(text).toString('base64'),
  decrypt: value => safeStorage.decryptString(Buffer.from(value, 'base64')),
})

export const createRemoteFolders = (home: string, emit: (event: SshEvent) => void) => new RemoteFolderStore(path.join(home, 'data', 'ssh'), folders => emit({ type: 'folders', folders }))

export function registerSshHandlers(window: BrowserWindow, manager: TerminalClient, store: SshHostStore, folders?: RemoteFolderStore): SshService {
  const service = new SshService({ store, folders, run: (operation, args, timeout) => manager.ssh(operation, args, timeout), synchronize: () => manager.synchronizeIfConnected(), connected: () => manager.connected(),
    emit: (event: SshEvent) => { if (!window.isDestroyed()) window.webContents.send(IpcChannels.SSH.event, event) } })
  const pick = async (options: OpenDialogOptions) => { const result = await withWindowInputFocus(window, () => dialog.showOpenDialog(window, options)); return result.canceled ? [] : result.filePaths }
  const operations: Omit<SshAPI, 'onEvent'> = {
    hosts: () => service.hosts(),
    saveHost: input => service.saveHost(input),
    removeHost: id => service.removeHost(id),
    setSecret: (id, kind, value) => service.setSecret(id, kind, value),
    canStoreSecrets: async () => store.canStoreSecrets(),
    importCandidates: () => store.importCandidates(),
    importHosts: hosts => service.importHosts(hosts),
    status: () => service.status(),
    prompts: () => service.prompts(),
    reply: (id, reply) => service.reply(id, reply),
    connect: async id => { const info = await manager.ssh<Awaited<ReturnType<SshAPI['connect']>>>('connect', [id]); void service.used(id); return info },
    disconnect: id => manager.ssh('disconnect', [id]),
    list: (id, target) => manager.ssh('list', [id, target]),
    readText: (id, target) => manager.ssh('readText', [id, target]),
    writeText: (id, target, content, revision) => manager.ssh('writeText', [id, target, content, revision]),
    makeDirectory: (id, target) => manager.ssh('makeDirectory', [id, target]),
    renamePath: (id, from, to) => manager.ssh('renamePath', [id, from, to]),
    removePath: (id, target) => manager.ssh('removePath', [id, target], FILE_TIMEOUT),
    changeMode: (id, target, mode) => manager.ssh('changeMode', [id, target, mode]),
    upload: (id, paths, directory, overwrite) => manager.ssh('upload', [id, paths, directory, overwrite]),
    pickUpload: folders => pick({ properties: [folders ? 'openDirectory' : 'openFile', 'multiSelections'] }),
    download: async (id, paths) => {
      const [directory] = await pick({ properties: ['openDirectory', 'createDirectory'], defaultPath: app.getPath('downloads') })
      return directory ? manager.ssh<SshTransfer>('download', [id, paths, directory]) : null
    },
    cancelTransfer: id => manager.ssh('cancelTransfer', [id]),
    revealTransfer: async id => openLocalDirectory(await service.transferFolder(id), directory => shell.openPath(directory)),
    clearTransfers: () => manager.ssh('clearTransfers'),
    startForward: (id, forward) => manager.ssh('startForward', [id, forward]),
    stopForward: (id, forward) => manager.ssh('stopForward', [id, forward]),
    stats: id => manager.ssh('stats', [id]),
    pickKey: async () => (await pick({ properties: ['openFile', 'showHiddenFiles'], defaultPath: path.join(os.homedir(), '.ssh') }))[0] || null,
    folders: async () => folders ? folders.list() : {},
    pinFolder: async (id, target, pinned) => { await folders?.pin(id, target, pinned) },
    forgetFolder: async (id, target) => { await folders?.forget(id, target) },
  }
  for (const [name, operation] of Object.entries(operations)) {
    const channel = IpcChannels.SSH[name as keyof typeof operations]
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Untrusted SSH request')
      if (app.isQuitting) throw new Error('软件正在退出。 / The application is quitting.')
      try { return await (operation as (...input: unknown[]) => unknown)(...args) }
      catch (error) { const text = error instanceof Error ? error.message : 'SSH operation failed'; console.error('[SSH] ' + name + ': ' + text); throw new Error(text) }
    })
  }
  return service
}
