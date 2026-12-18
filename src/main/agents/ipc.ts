import { app, ipcMain, type BrowserWindow } from 'electron'
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { RemoteWorkspace, WorkspaceGrant } from '../../shared/companion'
import type { OrchestrationAPI } from '../../shared/orchestration'
import { sshLabel, type SshHost } from '../../shared/ssh'
import { internalInferenceBridge } from '../inference/bridge'
import { resolveModelConnection } from '../inference/modelConnection'
import { IpcChannels } from '../ipc/channels'
import { BuiltinRunner } from './builtinRunner'
import { ClaudeRunner } from './claudeRunner'
import { CodexRunner } from './codexRunner'
import { Orchestrator, type ResolvedWorkspace } from './orchestrator'
import { AgentToolServer } from './toolServer'
import type { SshRun } from './workspaceTools'

export interface OrchestrationOptions {
  home: string
  workspaces: () => Promise<{ workspaces: WorkspaceGrant[]; remoteWorkspaces: RemoteWorkspace[] }>
  hosts: () => Promise<SshHost[]>
  ssh: SshRun
}

export function registerOrchestrationHandlers(window: BrowserWindow, options: OrchestrationOptions) {
  const server = new AgentToolServer(), { home } = options
  const waiting = new Map<string, ReturnType<typeof setTimeout>>()
  const onChange = (id: string) => {
    // A streaming agent changes its run many times a second; the page reads it again a few times.
    if (!waiting.has(id)) waiting.set(id, setTimeout(() => { waiting.delete(id); if (!window.isDestroyed()) window.webContents.send(IpcChannels.ORCHESTRATION.event, id) }, 250))
  }
  const workspace = async (id: string): Promise<ResolvedWorkspace> => {
    const { workspaces, remoteWorkspaces } = await options.workspaces()
    const local = workspaces.find(item => item.id === id)
    if (local) {
      const folder = await realpath(local.path).catch(() => '')
      if (!folder || path.relative(folder, local.path) !== '' || !(await stat(folder)).isDirectory()) throw new Error(`文件夹已移动或被替换，请重新授权：${local.name} / This folder was moved or replaced; authorize it again: ${local.name}`)
      return { id, name: local.name, path: local.path, writable: local.writable }
    }
    const remote = remoteWorkspaces.find(item => item.id === id), host = remote && (await options.hosts()).find(item => item.id === remote.hostId)
    if (!remote) throw new Error('这个工作区已取消授权。 / This workspace is no longer authorized.')
    if (!host) throw new Error(`服务器已删除：${remote.name} / The server of this workspace was deleted: ${remote.name}`)
    return { id, name: remote.name, path: remote.path, writable: remote.writable, remote: { hostId: host.id, hostName: host.name || sshLabel(host) } }
  }
  const orchestrator = new Orchestrator({ home, workspace, ssh: options.ssh, onChange, runners: {
    claude: new ClaudeRunner({ home, server, connect: model => resolveModelConnection(model, 'claude') }),
    codex: new CodexRunner({ home, server, connect: () => internalInferenceBridge.connection() }),
    builtin: new BuiltinRunner({ home, connect: async model => {
      const connection = await resolveModelConnection(model, 'opencode')
      return connection.protocol === 'openai' ? connection : { ...await internalInferenceBridge.connection(), model }
    } }),
  } })
  const operations: Omit<OrchestrationAPI, 'onChange'> = {
    programs: () => orchestrator.programs(), list: () => orchestrator.list(), get: id => orchestrator.get(id), create: input => orchestrator.create(input),
    send: (id, text) => orchestrator.send(id, text), approve: id => orchestrator.approve(id), reject: (id, reason) => orchestrator.reject(id, reason), stop: id => orchestrator.stop(id), remove: id => orchestrator.remove(id),
    editTask: (id, task, edit) => orchestrator.editTask(id, task, edit), retryTask: (id, task) => orchestrator.retryTask(id, task), cancelTask: (id, task) => orchestrator.cancelTask(id, task), messageTask: (id, task, text) => orchestrator.messageTask(id, task, text),
    taskPatch: (id, task) => orchestrator.taskPatch(id, task), applyTask: (id, task) => orchestrator.applyTask(id, task), discardTask: (id, task) => orchestrator.discardTask(id, task),
  }
  for (const [name, operation] of Object.entries(operations)) {
    const channel = IpcChannels.ORCHESTRATION[name as keyof typeof operations]
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Untrusted agent request')
      if (app.isQuitting) throw new Error('软件正在退出。 / The application is quitting.')
      try { return await (operation as (...input: unknown[]) => unknown)(...args) }
      catch (error) { const text = error instanceof Error ? error.message : 'Agent operation failed'; console.error('[Agents] ' + name + ': ' + text); throw new Error(text) }
    })
  }
  return {
    busy: () => orchestrator.busy(),
    reset: () => orchestrator.reset(),
    close: async () => { for (const timer of waiting.values()) clearTimeout(timer); await orchestrator.close(); await server.close() },
  }
}
