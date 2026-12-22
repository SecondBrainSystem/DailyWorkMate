import { app, ipcMain, safeStorage, type BrowserWindow } from 'electron'
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { RemoteWorkspace, WorkspaceGrant, WorkspaceGroup } from '../../shared/companion'
import { validateCommanderSetup, type CommanderAPI } from '../../shared/commander'
import type { ModelConnection } from '../../shared/modelConnection'
import type { AgentAccount, OrchestrationAPI } from '../../shared/orchestration'
import { sshLabel, type SshHost } from '../../shared/ssh'
import { internalInferenceBridge } from '../inference/bridge'
import { resolveModelConnection } from '../inference/modelConnection'
import { IpcChannels } from '../ipc/channels'
import { proxyStatusManager } from '../proxy/status'
import { storeManager } from '../store/store'
import { BuiltinRunner, readBuiltinSession } from './builtinRunner'
import { DirectAgents, type DirectScope } from './directAgent'
import type { DirectAgentAPI, DirectAgentInput } from '../../shared/directAgent'
import { ClaudeRunner } from './claudeRunner'
import { CodexRunner, type CodexConnection } from './codexRunner'
import { GLOBAL_CODEX_MODEL, globalModelConnection } from './globalModel'
import { CommanderHub } from './commanderHub'
import { Orchestrator, type ResolvedWorkspace } from './orchestrator'
import type { AgentTerminals } from './agentTerminals'
import { TerminalRunner } from './terminalRunner'
import { AgentToolServer } from './toolServer'
import { workspaceTools, type SshRun, type ToolProject } from './workspaceTools'
import { resolveScope, type GroupServerFolder, type RemoteWorkScope } from '../companion/claudeCode'
import type { TerminalInput } from '../../shared/companion'
import type { CliEnvironmentAPI } from '../../shared/cliEnvironments'
import { CliEnvironmentStore, type CliEnvironmentApply } from './cliEnvironments'

export interface OrchestrationOptions {
  home: string
  workspaces: () => Promise<{ workspaces: WorkspaceGrant[]; remoteWorkspaces: RemoteWorkspace[]; groups?: WorkspaceGroup[] }>
  hosts: () => Promise<SshHost[]>
  ssh: SshRun
  /** With it, Claude Code and Codex tasks on local folders run in visible terminals instead of headless processes. */
  terminals?: AgentTerminals
  /** An AI account was saved or deleted. */
  onAccounts?: () => Promise<void>
}

export function registerOrchestrationHandlers(window: BrowserWindow, options: OrchestrationOptions) {
  const server = new AgentToolServer(), { home } = options
  // Launch environments: variables such as CODEX_HOME for Claude Code and Codex on their own sign-in. Values may hold keys.
  const environments = new CliEnvironmentStore(path.join(home, 'data', 'agents', 'cli-environments.json'), {
    // Linux without a keyring "encrypts" with a key everyone knows: kept as a file only the user can read instead.
    available: () => safeStorage.isEncryptionAvailable() && !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text'),
    encrypt: text => safeStorage.encryptString(text).toString('base64'),
    decrypt: value => safeStorage.decryptString(Buffer.from(value, 'base64')),
  })
  const environment: CliEnvironmentApply = (base, kind, id) => environments.apply(base, kind, id)
  const waiting = new Map<string, ReturnType<typeof setTimeout>>()
  const watchers = new Set<(id: string) => void>()
  const onChange = (id: string) => {
    for (const watcher of watchers) { try { watcher(id) } catch (error) { console.error('[Agents] Change listener:', error instanceof Error ? error.message : String(error)) } }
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
  // "Global local model": the program talks to the local API service like any other client, and the global routing answers.
  const global = () => globalModelConnection({ running: proxyStatusManager.getRunningStatus().isRunning, config: storeManager.getConfig() })
  const connectClaude = async (model: string, account: AgentAccount): Promise<ModelConnection> => {
    if (account !== 'global') return resolveModelConnection(model, 'claude')
    const { baseURL, apiKey } = global()
    return { baseURL, apiKey, model: '', protocol: 'anthropic', direct: false }
  }
  const connectCodex = async (account: AgentAccount): Promise<CodexConnection> => {
    if (account !== 'global') return internalInferenceBridge.connection()
    const { baseURL, apiKey } = global()
    return { baseURL, apiKey, model: GLOBAL_CODEX_MODEL }
  }
  const runners = {
    claude: new ClaudeRunner({ home, server, connect: connectClaude, environment }),
    codex: new CodexRunner({ home, server, connect: connectCodex, environment }),
    builtin: new BuiltinRunner({ home, connect: async (model, account) => {
      // The local API service like any client: the global routing replaces the model.
      if (account === 'global') { const { baseURL, apiKey, forced } = global(); return { baseURL, apiKey, model: forced } }
      const connection = await resolveModelConnection(model, 'opencode')
      return connection.protocol === 'openai' ? connection : { ...await internalInferenceBridge.connection(), model }
    } }),
  }
  // A program that cannot be shown in a terminal here works headless, as before.
  const terminalRunners = options.terminals ? (['claude', 'codex'] as const).map(kind => new TerminalRunner(kind, { home, terminals: options.terminals!, fallback: runners[kind],
    connectClaude, connectCodex, environment })) : []
  const orchestrator = new Orchestrator({ home, workspace, ssh: options.ssh, onChange, runners,
    workers: Object.fromEntries(terminalRunners.map(runner => [runner.kind, runner])),
    onRemove: async id => { for (const runner of terminalRunners) await runner.closeRun(id) },
    onTaskClosed: async (run, task) => { for (const runner of terminalRunners) await runner.closeTask(run, task) } })
  // Commander tabs: Claude Code in a Work tab starting agents of its own (see commanderHub).
  const commanderTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const commander = new CommanderHub({ home, server, runners, programs: () => orchestrator.programs(), ssh: options.ssh,
    globalModel: () => { const routing = storeManager.getConfig().ollamaRouting; return routing?.forceModel && typeof routing.model === 'string' ? routing.model.trim() : '' },
    terminals: Object.fromEntries(terminalRunners.map(runner => [runner.kind, runner])),
    onChange: session => {
      if (commanderTimers.has(session)) return
      commanderTimers.set(session, setTimeout(() => { commanderTimers.delete(session); if (!window.isDestroyed()) window.webContents.send(IpcChannels.COMMANDER.event, session) }, 250))
    } })
  const sessionId = (value: unknown) => { if (typeof value !== 'string' || !value || value.length > 80) throw new Error('Invalid Work session'); return value }
  const commanderOperations: Omit<CommanderAPI, 'onChange'> = {
    state: async session => commander.state(sessionId(session)),
    stop: async (session, worker) => { if (typeof worker !== 'string' || worker.length > 40) throw new Error('Invalid agent'); await commander.stop(sessionId(session), worker) },
    remove: async (session, worker) => { if (typeof worker !== 'string' || worker.length > 40) throw new Error('Invalid agent'); await commander.remove(sessionId(session), worker) },
    clear: async session => commander.clear(sessionId(session)),
    setup: async (session, setup) => commander.configure(sessionId(session), validateCommanderSetup(setup)),
  }
  for (const [name, operation] of Object.entries(commanderOperations)) {
    const channel = IpcChannels.COMMANDER[name as keyof typeof commanderOperations]
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Untrusted agent request')
      try { return await (operation as (...input: unknown[]) => unknown)(...args) }
      catch (error) { const text = error instanceof Error ? error.message : 'Commander operation failed'; console.error('[Commander] ' + name + ': ' + text); throw new Error(text) }
    })
  }
  /** A Work tab on a folder of an SSH server (undefined: a folder on this computer). */
  const describeRemote = async (input: Pick<TerminalInput, 'workspaceId' | 'groupId' | 'accessScope' | 'relativePath'>): Promise<RemoteWorkScope | undefined> => {
    const { remoteWorkspaces } = await options.workspaces()
    if (!remoteWorkspaces.some(item => item.id === input.workspaceId)) return undefined
    if (input.groupId && input.accessScope !== 'folder') throw new Error('服务器上的文件夹请单独打开，不要整组打开。 / Open a folder on a server on its own, not as a group.')
    const found = await workspace(input.workspaceId)
    if (!found.remote) return undefined
    const parts = input.accessScope === 'folder' ? String(input.relativePath || '').split(/[\\/]+/).filter(Boolean) : []
    if (parts.some(part => part === '..' || part === '.')) throw new Error('Invalid folder scope')
    const sub = parts.join('/')
    return { workspaceId: found.id, name: found.name + (sub ? ' / ' + sub : ''), hostId: found.remote.hostId, hostName: found.remote.hostName, path: sub ? found.path.replace(/\/+$/, '') + '/' + sub : found.path,
      writable: found.writable, commands: found.writable && !sub }
  }
  /** The folders of a group on SSH servers, for a Work tab on the group (a folder on its own has none). */
  const groupServers = async (input: Pick<TerminalInput, 'workspaceId' | 'groupId' | 'accessScope'>): Promise<GroupServerFolder[]> => {
    if (!input.groupId || (input.accessScope ?? 'group') !== 'group') return []
    const { groups, remoteWorkspaces } = await options.workspaces()
    const group = (groups || []).find(item => item.id === input.groupId)
    if (!group) return []
    const used = new Set<string>(), found: GroupServerFolder[] = []
    for (const id of group.workspaceIds.filter(value => remoteWorkspaces.some(item => item.id === value))) {
      // A server that was deleted leaves its folder out; the others stay usable.
      const folder = await workspace(id).catch(error => { console.warn('[Agents] Group server folder left out:', error instanceof Error ? error.message : String(error)); return undefined })
      if (!folder?.remote) continue
      found.push({ key: projectKey(folder.name, used), workspaceId: id, name: folder.name, hostId: folder.remote.hostId, hostName: folder.remote.hostName, path: folder.path, writable: folder.writable, commands: folder.writable })
    }
    return found
  }
  // The built-in agent in a Work tab of its own: each folder of the scope is one project of its tools.
  const directScope = async (input: DirectAgentInput): Promise<DirectScope> => {
    const remote = await describeRemote(input)
    if (remote) return { folders: [{ label: remote.hostName + ':' + remote.path, writable: remote.writable }], commands: remote.commands,
      projects: [{ key: projectKey(remote.name, new Set()), path: remote.path, writable: remote.writable, remote: { hostId: remote.hostId, hostName: remote.hostName } }] }
    const { scope } = await resolveScope({ home, get: options.workspaces }, input)
    const used = new Set<string>()
    const grants = [{ name: path.basename(scope.directory), path: scope.directory, writable: scope.grants.find(grant => grant.path === scope.directory)?.writable ?? scope.writable },
      ...scope.grants.filter(grant => grant.path !== scope.directory)]
    const projects: ToolProject[] = grants.map(grant => ({ key: projectKey(grant.name || path.basename(grant.path), used), path: grant.path, writable: grant.writable }))
    // The group's folders on servers are projects too (the tools reach them over SSH).
    for (const folder of await groupServers(input)) projects.push({ key: projectKey(folder.name, used), path: folder.path, writable: folder.writable, remote: { hostId: folder.hostId, hostName: folder.hostName } })
    return { folders: projects.map(project => ({ label: project.remote ? project.remote.hostName + ':' + project.path : project.path, writable: project.writable })), projects, commands: scope.commands }
  }
  const directTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const direct = new DirectAgents({ runner: runners.builtin, resolve: directScope, read: id => readBuiltinSession(home, id), ssh: options.ssh,
    onChange: session => {
      if (directTimers.has(session)) return
      directTimers.set(session, setTimeout(() => { directTimers.delete(session); if (!window.isDestroyed()) window.webContents.send(IpcChannels.DIRECT_AGENT.event, session) }, 150))
    } })
  const directOperations: Omit<DirectAgentAPI, 'onChange'> = {
    state: async session => direct.state(sessionId(session)),
    send: input => direct.send(input),
    stop: async session => direct.stop(sessionId(session)),
    answer: async (session, id, allow) => { if (typeof id !== 'string' || id.length > 40) throw new Error('Invalid command'); await direct.answer(sessionId(session), id, allow === true) },
    history: id => direct.history(id),
    close: async session => direct.close(sessionId(session)),
  }
  for (const [name, operation] of Object.entries(directOperations)) {
    const channel = IpcChannels.DIRECT_AGENT[name as keyof typeof directOperations]
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Untrusted agent request')
      if (app.isQuitting) throw new Error('软件正在退出。 / The application is quitting.')
      try { return await (operation as (...input: unknown[]) => unknown)(...args) }
      catch (error) { const text = error instanceof Error ? error.message : 'Agent operation failed'; console.error('[Agents] direct ' + name + ': ' + text); throw new Error(text) }
    })
  }
  // The account is saved either way; a terminal host that could not be told gets it with the Terminal view's next refresh.
  const changed = async () => { try { await options.onAccounts?.() } catch (error) { console.error('[Agents] Terminals were not told about the AI accounts:', error instanceof Error ? error.message : String(error)) } }
  const environmentOperations: CliEnvironmentAPI = {
    list: () => environments.list(), overview: () => environments.overview(),
    save: async input => { const saved = await environments.save(input); await changed(); return saved },
    remove: async id => { await environments.remove(id); await changed() },
    preview: async (kind, variables) => environments.preview(kind, variables),
  }
  for (const [name, operation] of Object.entries(environmentOperations)) {
    const channel = IpcChannels.CLI_ENVIRONMENTS[name as keyof typeof environmentOperations]
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Untrusted agent request')
      // Values are never logged: they may hold keys.
      try { return await (operation as (...input: unknown[]) => unknown)(...args) }
      catch (error) { const text = error instanceof Error ? error.message : 'Launch environment operation failed'; console.error('[Agents] launch environment ' + name + ': ' + text); throw new Error(text) }
    })
  }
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
    /** For the agent board: runs, and a call whenever one changes (often while an agent streams). */
    runs: { list: () => orchestrator.list(), get: (id: string) => orchestrator.get(id), onChange: (listener: (id: string) => void) => { watchers.add(listener); return () => { watchers.delete(listener) } } },
    /** For commander tabs (Claude Code Work terminals) and the delivery of reports into them. */
    commander,
    /** A program's connection on a model of this app or the global routing, for the commander's own terminal too. */
    connectClaude, connectCodex,
    /** The user's launch environments, for Work tabs on a program's own sign-in. */
    environment,
    /** For the terminal host, which starts shells with them. */
    accounts: () => environments.list(),
    /** A Work tab on a folder of an SSH server (undefined: a folder on this computer), and its tools. */
    describeRemote,
    openRemoteTools: (scope: RemoteWorkScope) => server.open(workspaceTools([{ key: 'project', path: scope.path, writable: scope.writable, remote: { hostId: scope.hostId, hostName: scope.hostName } }], options.ssh)
      .filter(tool => scope.commands || tool.name !== 'run_command')),
    groupServers,
    /** Reading only: a program on this computer approves these tools without asking. */
    openServerTools: (folders: GroupServerFolder[]) => server.open(workspaceTools(folders.map(folder => ({ key: folder.key, path: folder.path, writable: false, remote: { hostId: folder.hostId, hostName: folder.hostName } })), options.ssh)
      .filter(tool => SERVER_READ_TOOLS.includes(tool.name))),
    /** For the agent board's stop button. */
    stopRun: (id: string) => orchestrator.stop(id), cancelTask: (run: string, task: string) => orchestrator.cancelTask(run, task),
    busy: () => orchestrator.busy(),
    reset: async () => { await commander.clearAll(); await orchestrator.reset(); environments.forget() },
    close: async () => { for (const timer of [...waiting.values(), ...commanderTimers.values(), ...directTimers.values()]) clearTimeout(timer); await direct.dispose(); await commander.close(); await orchestrator.close(); await server.close() },
  }
}

/** A short, unique name for a folder in the built-in agent's tools. */
const SERVER_READ_TOOLS = ['list_files', 'find_files', 'search_text', 'read_file']
function projectKey(name: string, used: Set<string>): string {
  const base = name.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'project'
  let key = base
  for (let n = 2; used.has(key); n++) key = base + '-' + n
  used.add(key)
  return key
}
