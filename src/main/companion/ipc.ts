import { app, dialog, ipcMain, shell, type BrowserWindow } from 'electron'
import path from 'node:path'
import { readdir } from 'node:fs/promises'
import { IpcChannels } from '../ipc/channels'
import { withWindowInputFocus } from '../window/inputFocus'
import { CompanionStorage } from './storage'
import { OpenCodeService, runtimeExecutable } from './opencode'
import { OpenCodeTerminalService } from './terminal'
import { ClaudeCodeAgent, ClaudeCodeTerminalService } from './claudeCode'
import { closeAllTerminalProcesses, terminalSpawner } from './terminalProcess'
import { shouldCloseWorkTerminalsForNavigation } from './terminalLifecycle'
import { TerminalClient } from '../terminal/client'
import type { TerminalHostEvent } from '../terminal/host'
import { registerSupervisorHandlers } from '../supervisor/ipc'
import { submitText, type SubmitTarget } from '../supervisor/submit'
import { promptState } from '../agents/commanderHub'
import { createRemoteFolders, createSshStore, registerSshHandlers } from '../ssh/ipc'
import { registerOrchestrationHandlers } from '../agents/ipc'
import { AgentTerminals } from '../agents/agentTerminals'
import { codexTerminalProgram } from '../agents/terminalRunner'
import { registerAgentBoardHandlers } from '../agentBoard/ipc'
import type { SshRun } from '../agents/workspaceTools'
import { listRemoteWorkspace, readRemoteWorkspace } from './remoteWorkspaces'
import { managedRuntimeExecutable } from './runtimeUpdates'
import { startReapingStaleProcesses } from './processRegistry'
import { OpenCodeRuntimeUpdates } from './runtimeUpdates'
import { configureOpenCodeFreeModelCache, getOpenCodeFreeModels } from './opencodeModels'
import { SpeechService } from './speech'
import { registerRecognitionHandlers } from './recognitionIpc'
import { LocalRecognitionService } from './localRecognition'
import { DEFAULT_RECOGNITION_WORDS, parseRecognitionWords } from '../../shared/recognition'
import { storeManager } from '../store/store'
import { resolveModelConnection } from '../inference/modelConnection'
import { configureBunRuntime } from '../inference/bunFetch'
import { listWorkspaceFiles, readWorkspaceFile, resolveWorkspacePath } from './workspaces'
import { readTodo, setTodoTask, editTodoTask, copyTodoToday, createDailyTodoFolder } from './dailyTodo'
import { openLocalDirectory } from './folders'
import type { CompanionAPI, CompanionSettings, CompanionMessage, AgentInput, CompanionGetOptions } from '../../shared/companion'
import { agentEngine, boundedText, validateSettings, type AgentEngine } from '../../shared/companion'
import { terminalId, validateTerminalCreate, type TerminalState } from '../../shared/terminal'

let terminalManager: TerminalClient | undefined
let resetCompanionData: (() => Promise<void>) | undefined
export async function clearCompanionData() { await resetCompanionData?.() }
let closeCompanion: (() => Promise<void>) | undefined
export async function shutdownCompanion() { await closeCompanion?.() }
let companionHome: string | undefined
export async function companionPsmuxDirectories() {
  if (!companionHome) return []
  const directories = [path.join(companionHome, 'data', 'opencode-v2', 'home', '.psmux')]
  const profiles = path.join(companionHome, 'data', 'terminal', 'opencode')
  try {
    for (const directory of await readdir(profiles, { withFileTypes: true })) {
      if (directory.isDirectory() && /^[a-f0-9-]{32,36}$/.test(directory.name)) directories.push(path.join(profiles, directory.name, 'data', 'opencode-v2', 'home', '.psmux'))
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  return directories
}

export function registerCompanionHandlers(window: BrowserWindow) {
  const storage = new CompanionStorage()
  companionHome = storage.home
  // Helpers left by a crashed run are stopped before any new one starts (launches wait for this).
  void startReapingStaleProcesses(storage.home)
  const bundledExecutable = app.isPackaged ? path.join(process.resourcesPath, 'companion-runtime', 'opencode.exe') : runtimeExecutable(storage.home)
  // The OpenCode runtime is a Bun executable: the OpenCode free lane sends its requests through it (bunFetch.ts).
  configureBunRuntime(() => managedRuntimeExecutable(storage.home) || bundledExecutable)
  // Set once the terminal supervisor exists (it needs the Work tab services created below).
  let terminalTools: () => { url: string; token: string } | undefined = () => undefined
  let activateTerminalTurn: (grantId: string) => void = () => {}
  const agent = new OpenCodeService(storage, () => storeManager.getConfig(), bundledExecutable, model => resolveModelConnection(model, 'opencode'), { terminalTools: () => terminalTools() })
  const claudeAgent = new ClaudeCodeAgent(storage, () => storeManager.getConfig(), undefined, model => resolveModelConnection(model, 'claude'))
  // Chat turns go to the engine that started them until it finishes.
  let activeEngine: AgentEngine = 'opencode'
  // Host events reach the terminal supervisor once it exists (it needs the Work tab services created below).
  let hostEvents: (event: TerminalHostEvent) => void = () => {}
  const sshStore = createSshStore(storage.home)
  const remoteFolders = createRemoteFolders(storage.home, event => { if (!window.isDestroyed()) window.webContents.send(IpcChannels.SSH.event, event) })
  terminalManager = new TerminalClient({ home: path.join(storage.home, 'data', 'terminal'), onEvent: event => {
    if (event.type === 'ssh') ssh.hostEvent(event.event)
    else if (event.type === 'directory') void ssh.terminalFolder(event.hostId, event.directory, event.previous)
    else hostEvents(event)
  },
    entry: path.join(app.getAppPath(), 'out', 'main', 'terminalHost.js'),
    helper: app.isPackaged ? path.join(process.resourcesPath, 'companion-terminal', 'companion-pty-host.cjs') : path.join(app.getAppPath(), 'scripts', 'companion-pty-host.cjs'),
    ptyModule: app.isPackaged ? path.join(process.resourcesPath, 'companion-terminal', 'node-pty') : path.join(app.getAppPath(), 'node_modules', 'node-pty'),
    context: async models => {
      const saved = await storage.get()
      const connections = await Promise.all(models.filter(model => !model.startsWith('opencode-free/')).map(async model => {
        try { return { model, connection: await resolveModelConnection(model, 'opencode') } }
        catch (error) {
          const message = error instanceof Error ? error.message : 'Unable to connect to the selected model'
          console.error('[Terminal] Model connection:', message)
          return { model, error: message }
        }
      }))
      return { workspaces: saved.workspaces, groups: saved.groups, persona: saved.settings.persona, sshHosts: await ssh.contextHosts(), accounts: await agents.accounts(), executable: managedRuntimeExecutable(storage.home) || bundledExecutable,
        modelConnections: Object.fromEntries(connections.flatMap(result => result.connection ? [[result.model, result.connection]] : [])),
        modelConnectionErrors: Object.fromEntries(connections.flatMap(result => result.error ? [[result.model, result.error]] : [])) }
    } })
  const manager = terminalManager
  const ssh = registerSshHandlers(window, manager, sshStore, remoteFolders)
  const sshRun: SshRun = (operation, args, timeout) => manager.ssh(operation, args, timeout)
  const ptySpawner = () => terminalSpawner(app.isPackaged ? path.join(process.resourcesPath, 'companion-terminal', 'companion-pty-host.cjs') : path.join(app.getAppPath(), 'scripts', 'companion-pty-host.cjs'),
    app.isPackaged ? path.join(process.resourcesPath, 'companion-terminal', 'node-pty') : 'node-pty')
  // Claude Code and Codex working on command-run tasks, each in a visible terminal of its own.
  const agentTerminals = new AgentTerminals(ptySpawner)
  const agents = registerOrchestrationHandlers(window, { home: storage.home, workspaces: () => storage.get(), hosts: () => sshStore.list(), ssh: sshRun, terminals: agentTerminals,
    onAccounts: () => manager.synchronizeIfConnected() })
  const baseTerminalOperations = manager.api(async () => {
    const selected = await withWindowInputFocus(window, () => dialog.showOpenDialog(window, { properties: ['openDirectory'] }))
    return selected.canceled ? null : selected.filePaths[0] || null
  })
  const terminalOperations = { ...baseTerminalOperations, create: async (input: import('../../shared/terminal').TerminalCreateInput) => {
    const checked = validateTerminalCreate(input)
    if (checked.kind === 'opencode') {
      if (installing) throw new Error('OpenCode is updating; try again shortly')
    }
    if (checked.kind === 'ssh') { void ssh.used(checked.profile); void ssh.terminalFolder(checked.profile, checked.directory) }
    return baseTerminalOperations.create(checked)
  } }
  for (const [operation, channel] of Object.entries(IpcChannels.TERMINAL)) {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Untrusted terminal request')
      if (app.isQuitting) throw new Error('软件正在退出。 / The application is quitting.')
      try { return await (terminalOperations[operation as keyof typeof terminalOperations] as (...input: unknown[]) => unknown)(...args) }
      catch (error) { const message = error instanceof Error ? error.message : 'Terminal operation failed'; console.error('[Terminal] ' + operation + ': ' + message); throw new Error(message) }
    })
  }
  void manager.neededAtStartup().then(needed => needed && !app.isQuitting ? manager.synchronize() : undefined).catch(error => console.error('[Terminal] Startup:', error.message))
  const terminal = new OpenCodeTerminalService(agent, storage.home, ptySpawner)
  const claudeTerminal = new ClaudeCodeTerminalService(storage, () => storeManager.getConfig(), ptySpawner, undefined, model => resolveModelConnection(model, 'claude'))
  const terminalFor = (id: string) => claudeTerminal.has(id) ? claudeTerminal : agentTerminals.has(id) ? agentTerminals : terminal
  const brain = registerSupervisorHandlers(window, { manager, home: storage.home, work: [
    { source: 'opencode', mirrors: terminal.mirrors, write: (id, data, source, command) => terminal.write(id, data, source, command) },
    { source: 'claude', mirrors: claudeTerminal.mirrors, write: (id, data, source, command) => claudeTerminal.write(id, data, source, command) },
    { source: 'claude', mirrors: agentTerminals.mirrors, write: (id, data, source, command) => agentTerminals.write(id, data, source, command) },
  ] })
  hostEvents = brain.hostEvent
  const board = registerAgentBoardHandlers(window, { registry: brain.registry, runs: agents.runs, home: storage.home, claudeConfigDir: claudeTerminal.configDir, chinese: () => storeManager.prefersChinese(),
    workspaces: async () => (await storage.get()).workspaces,
    // A run or a task stops; a commander's agent stops; any other agent's turn is interrupted, as Esc does in its terminal.
    stop: async card => {
      if (card.run) { await agents.stopRun(card.run); return }
      const commander = card.task?.run.startsWith('commander:') ? card.task.run.slice('commander:'.length) : undefined
      if (commander && card.task) await agents.commander.stop(commander, card.task.task)
      else if (card.task) await agents.cancelTask(card.task.run, card.task.task)
      else await brain.registry.write(card.id, '\x1b')
    } })
  claudeTerminal.hookUrl = board.hookUrl
  // Commander tabs: reports of the agents they started are typed in when the commander is idle and nobody is typing.
  claudeTerminal.commander = agents.commander
  // A commander may be Codex, and either program may use its own account or the global routing.
  claudeTerminal.programs = { locateCodex: () => codexTerminalProgram(), connectClaude: agents.connectClaude, connectCodex: agents.connectCodex,
    describeRemote: agents.describeRemote, openRemoteTools: agents.openRemoteTools, groupServers: agents.groupServers, openServerTools: agents.openServerTools, environment: agents.environment }
  const commanderTarget = (id: string): SubmitTarget => ({
    info: async () => { const info = await brain.registry.get(id); if (!info) throw new Error('The commander terminal was closed'); return info },
    screen: async () => (await brain.registry.inspect(id, { mode: 'screen', lines: 60 })).text,
    write: (data, command) => brain.registry.write(id, data, command),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), now: Date.now, platform: process.platform,
  })
  agents.commander.setDelivery({
    ready: async id => {
      const info = claudeTerminal.has(id) ? await brain.registry.get(id) : undefined
      if (!info || info.status !== 'running') return null
      if (info.activity === 'working' || info.activity === 'waiting' || info.waitingFor || Date.now() - info.lastUserInputAt < 5000) return false
      return promptState((await brain.registry.inspect(id, { mode: 'screen', lines: 60 })).text) === 'empty'
    },
    type: async (id, text) => (await submitText(commanderTarget(id), text, true)).started,
    screen: async (id, lines) => (await brain.registry.inspect(id, { mode: 'screen', lines })).text,
  })
  terminalTools = brain.terminalTools
  activateTerminalTurn = brain.activateTurn
  const refreshAccess = async () => { await terminal.refreshAccess(); await claudeTerminal.refreshAccess() }
  resetCompanionData = async () => { await agents.reset(); await agentTerminals.closeAll(); await terminal.close(); await claudeTerminal.close(); await claudeAgent.stop(); await agent.dispose(); const state = await manager.synchronize(); for (const session of state.sessions) await manager.command('close', { id: session.id }); await manager.command('preferences', { preferences: { ...state.preferences, restoreOnStartup: false, keepRunningOnExit: false } }); await manager.detach(); await storage.reset(); sshStore.forget(); remoteFolders.stop() }
  // The page that was following the work is gone: the Work tabs close, and so does a Claude Code chat turn, which
  // nothing else stops (it kept running, and editing files, with nobody watching; the OpenCode one ends with its tabs).
  const pageGone = () => {
    void terminal.close(); void claudeTerminal.close()
    void claudeAgent.stop().catch(error => console.error('[Companion] Stop Claude Code after the page went away:', error instanceof Error ? error.message : String(error)))
  }
  window.webContents.on('render-process-gone', pageGone)
  window.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (shouldCloseWorkTerminalsForNavigation(isInPlace, isMainFrame)) pageGone()
  })
  const updates = new OpenCodeRuntimeUpdates({ home: storage.home, bundledExecutable, isBusy: () => agent.isBusy() || manager.openCodeBusy(), beforeActivate: () => agent.dispose() })
  configureOpenCodeFreeModelCache(path.join(storage.home, 'data', 'opencode-models.json'))
  let installing = false
  const stopUpdates = updates.startPeriodicChecks()
  // Development builds keep the last 30 live utterances (WAV + text) to compare recognition models on real speech;
  // DAILYWORKMATE_RECOGNITION_SAMPLES=0 turns this off, an absolute folder turns it on for packaged builds too.
  const samplesSetting = process.env.DAILYWORKMATE_RECOGNITION_SAMPLES
  const samplesDirectory = samplesSetting === '0' ? undefined : samplesSetting && path.isAbsolute(samplesSetting) ? samplesSetting
    : app.isPackaged ? undefined : path.join(app.getAppPath(), 'tmp', 'qa', 'recognition-samples')
  const speech = new SpeechService(undefined, new LocalRecognitionService({ samplesDirectory }))
  const removeRecognitionHandlers = registerRecognitionHandlers(window, speech.recognition, () => !!app.isQuitting,
    async () => [...DEFAULT_RECOGNITION_WORDS, ...parseRecognitionWords((await storage.get()).settings.recognitionWords)])
  /** Avatar images (up to ~27 MB encoded) and legacy messages are sent only when asked for. */
  const snapshot = async (includeAssets = true) => {
    let avatarModelUrl = '', avatarModelError = ''
    try { if (includeAssets) avatarModelUrl = await storage.avatarModelUrl() }
    catch (error) { avatarModelError = error instanceof Error ? error.message : 'Cannot load the saved 3D avatar'; console.error('[Companion] 3D avatar:', avatarModelError) }
    let avatarUrl = ''
    try { if (includeAssets) avatarUrl = await storage.avatarUrl() }
    catch (error) { avatarModelError ||= error instanceof Error ? error.message : 'Cannot load the saved avatar'; console.error('[Companion] Avatar:', avatarModelError) }
    const saved = await storage.get()
    return { ...saved, messages: includeAssets ? saved.messages : [], home: storage.home, avatarUrl, avatarModelUrl, assetsIncluded: includeAssets, warnings: [...storage.warnings],
      ...(avatarModelError ? { avatarModelError } : {}), runtimeAvailable: agent.available(), claudeCode: claudeAgent.status(), accessibilitySupportEnabled: app.isAccessibilitySupportEnabled() }
  }
  const operations: CompanionAPI = {
    openTerminal: async input => {
      if (!input || typeof input !== 'object') throw new Error('Invalid terminal request')
      // A terminal program checks its own model: its own account and the global routing need none.
      if (agentEngine(input.engine) === 'claude') return claudeTerminal.open(input)
      boundedText(input.model, 'model', 300, true)
      if (installing) throw new Error('OpenCode is updating; try again shortly')
      return terminal.open(input)
    },
    pollTerminal: async (id, cursor) => terminalFor(id).poll(id, cursor),
    reconnectTerminal: async (id, cols, rows) => {
      // A task terminal keeps running without a view; a view attaches to it again.
      if (agentTerminals.has(id)) { if (agentTerminals.running(id)) agentTerminals.resize(id, cols, rows); return agentTerminals.poll(id, 0) }
      if (claudeTerminal.has(id)) {
        const current = claudeTerminal.poll(id, 0)
        if (current.starting) return current
        if (!current.running) throw new Error('Claude Code 已退出，无法接回原进程。请重新启动终端；先前任务不会自动继续。 / Claude Code has exited. Start the terminal again; the previous task cannot resume automatically.')
        claudeTerminal.resize(id, cols, rows)
        return claudeTerminal.poll(id, current.cursor)
      }
      return terminal.reconnect(id, cols, rows)
    },
    writeTerminal: async (id, data) => terminalFor(id).write(id, data),
    resizeTerminal: async (id, cols, rows) => terminalFor(id).resize(id, cols, rows),
    // A task terminal belongs to its run; a view that goes away does not end it.
    closeTerminal: async id => { if (agentTerminals.has(id)) return; await claudeTerminal.close(id); await terminal.close(id) },
    labelTerminal: async (id, label) => {
      if (typeof label !== 'string' || label.length > 200) throw new Error('Invalid Work tab name')
      terminalFor(id).label(id, label)
    },
    openCodeStatus: () => updates.status(),
    checkOpenCodeUpdate: () => updates.check(true),
    installOpenCodeUpdate: async () => {
      if (installing || agent.isBusy() || manager.openCodeBusy()) throw new Error('请等待当前工作任务结束后更新 OpenCode。 / Finish the current task before updating OpenCode.')
      installing = true
      try { return await updates.install() } finally { installing = false }
    },
    openCodeModels: (forceRefresh = false) => {
      if (typeof forceRefresh !== 'boolean') throw new Error('Invalid model refresh request')
      return getOpenCodeFreeModels(forceRefresh)
    },
    get: async (options?: CompanionGetOptions) => {
      if (options !== undefined && (!options || typeof options !== 'object' || (options.assets !== undefined && typeof options.assets !== 'boolean'))) throw new Error('Invalid companion request')
      return snapshot(options?.assets ?? true)
    },
    saveSettings: async (settings: CompanionSettings) => { await storage.saveSettings(settings); return snapshot(false) },
    saveMessages: (messages: CompanionMessage[]) => storage.saveMessages(messages),
    pickAvatar: async () => {
      const result = await withWindowInputFocus(window, () => dialog.showOpenDialog(window, { properties: ['openFile'], filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }] }))
      if (!result.canceled && result.filePaths[0]) await storage.setAvatar(result.filePaths[0])
      return snapshot()
    },
    pickAvatarModel: async () => {
      const result = await withWindowInputFocus(window, () => dialog.showOpenDialog(window, { properties: ['openFile'], filters: [{ name: '3D model (GLB)', extensions: ['glb'] }] }))
      if (!result.canceled && result.filePaths[0]) await storage.setAvatarModel(result.filePaths[0])
      return snapshot()
    },
    resetAvatar: async () => { await storage.resetAvatar(); return snapshot() },
    resetAvatarModel: async () => { await storage.resetAvatarModel(); return snapshot() },
    addWorkspace: async () => {
      const result = await withWindowInputFocus(window, () => dialog.showOpenDialog(window, { properties: ['openDirectory'] }))
      if (!result.canceled && result.filePaths[0]) { await storage.addWorkspace(result.filePaths[0]); await refreshAccess(); await manager.synchronizeIfConnected() }
      return snapshot(false)
    },
    addRemoteWorkspace: async input => {
      if (!input || typeof input !== 'object' || typeof input.writable !== 'boolean') throw new Error('Invalid remote workspace')
      const found = await sshRun<{ path: string; directory: boolean }>('describePath', [input.hostId, boundedText(input.path, 'remote path', 4096, true)])
      if (!found.directory) throw new Error('请选择服务器上的文件夹。 / Choose a folder on the server.')
      await storage.addRemoteWorkspace(input, found.path)
      return snapshot(false)
    },
    inspectFolders: paths => storage.inspectFolders(paths),
    importWorkspaces: async input => { await storage.importWorkspaces(input); await refreshAccess(); await manager.synchronizeIfConnected(); return snapshot(false) },
    openWorkspace: async (id, relativePath = '') => openLocalDirectory(await resolveWorkspacePath(await storage.grant(id), relativePath), directory => shell.openPath(directory)),
    openTerminalDirectory: async id => {
      const checked = terminalId(id)
      const state: TerminalState = await manager.command('state')
      const session = state.sessions.find(item => item.id === checked)
      if (!session) throw new Error('终端已关闭。 / This terminal is closed.')
      await openLocalDirectory(session.directory, directory => shell.openPath(directory))
    },
    // Only Work tabs whose folder permissions changed reconnect; the rest keep running.
    updateWorkspace: async (id: string, writable: boolean | null) => { await storage.updateWorkspace(id, writable); await refreshAccess(); await manager.synchronizeIfConnected(); return snapshot(false) },
    saveWorkspaceGroup: async input => { await storage.saveWorkspaceGroup(input); await refreshAccess(); await manager.synchronizeIfConnected(); return snapshot(false) },
    deleteWorkspaceGroup: async id => { await storage.deleteWorkspaceGroup(id); await refreshAccess(); await manager.synchronizeIfConnected(); return snapshot(false) },
    listFiles: async (id: string, relativePath: string) => {
      const remote = await storage.remoteWorkspace(id)
      return remote ? listRemoteWorkspace(remote, relativePath, sshRun) : listWorkspaceFiles(await storage.grant(id), relativePath)
    },
    readFile: async (id: string, relativePath: string) => {
      const remote = await storage.remoteWorkspace(id)
      return remote ? readRemoteWorkspace(remote, relativePath, sshRun) : readWorkspaceFile(await storage.grant(id), relativePath)
    },
    readTodo: async (id, relativePath) => readTodo(await storage.grant(id), relativePath),
    setTodoTask: async (id, relativePath, change) => setTodoTask(await storage.grant(id), relativePath, change),
    editTodoTask: async (id, relativePath, change) => editTodoTask(await storage.grant(id), relativePath, change),
    copyTodoToday: async (id, relativePath, mode) => copyTodoToday(await storage.grant(id), relativePath, new Date(), mode),
    // "pick": the user chooses where; "app": next to the assistant's own data. Cancelling the picker returns null.
    createDailyTodoFolder: async location => {
      if (location !== 'pick' && location !== 'app') throw new Error('Invalid Daily Todo location')
      let parent = storage.home
      if (location === 'pick') {
        const result = await withWindowInputFocus(window, () => dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] }))
        if (result.canceled || !result.filePaths[0]) return null
        parent = result.filePaths[0]
      }
      const folder = await createDailyTodoFolder(parent)
      await storage.authorizeCreatedFolder(folder, true)
      await refreshAccess(); await manager.synchronizeIfConnected()
      return { path: folder, snapshot: await snapshot(false) }
    },
    transcribe: async (audio: Uint8Array, mime: string) => speech.transcribe((await storage.get()).settings, audio, mime),
    synthesize: async (text: string, settings?: CompanionSettings) => speech.synthesize(settings ? validateSettings(settings) : (await storage.get()).settings, text),
    cancelSpeech: async () => speech.cancel(),
    localSpeechStatus: () => speech.localStatus(),
    warmupSpeech: async () => speech.warmup((await storage.get()).settings),
    startAgent: async (input: AgentInput) => {
      if (installing) throw new Error('OpenCode 正在更新，请稍后再试。 / OpenCode is updating; try again shortly.')
      if (!input || typeof input !== 'object') throw new Error('Invalid agent request')
      boundedText(input.model, 'model', 300, true)
      boundedText(input.prompt, 'task', 2_000_000, true)
      if (input.systemPrompt !== undefined) boundedText(input.systemPrompt, 'system prompt', 100000)
      const engine = agentEngine(input.engine)
      // One chat task at a time across engines; OpenCode's attached Work tabs do not count.
      if (agent.agentBusy() || claudeAgent.isBusy()) throw new Error('An agent task is already running or stopping')
      // Route stop requests to this engine while it is still starting, so startup can be cancelled.
      activeEngine = engine
      // Terminal tools reach OpenCode chat turns only, under the grant of the turn that is starting.
      if (input.terminalGrant !== undefined && engine === 'claude') throw new Error('Claude Code chat turns do not take terminal tools')
      activateTerminalTurn(input.terminalGrant || '')
      try {
        const started = await (engine === 'claude' ? claudeAgent.start(input) : agent.start(input))
        if (!started.running) activateTerminalTurn('')
        return started
      } catch (error) { activateTerminalTurn(''); throw error }
    },
    pollAgent: async () => {
      const status = await (activeEngine === 'claude' ? claudeAgent.poll() : agent.poll())
      if (!status.running) activateTerminalTurn('')
      return status
    },
    stopAgent: async () => { activateTerminalTurn(''); await (activeEngine === 'claude' ? claudeAgent.stop() : agent.stop()) },
    replyPermission: (id: string, allow: boolean) => activeEngine === 'claude' ? claudeAgent.reply(id, allow) : agent.reply(id, allow),
  }
  const channels = Object.entries(IpcChannels.COMPANION)
  for (const [operation, channel] of channels) {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Untrusted companion request')
      if (app.isQuitting) throw new Error('软件正在退出。 / The application is quitting.')
      try {
        return await (operations[operation as keyof CompanionAPI] as (...input: unknown[]) => unknown)(...args)
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Companion operation failed'
        console.error('[Companion] ' + operation + ': ' + message)
        throw new Error(message)
      }
    })
  }
  let cleaning: Promise<void> | undefined
  // Runs once the quit is committed (or the window is gone); every step runs even if another fails.
  const cleanup = () => cleaning ||= (async () => {
    const results = await Promise.allSettled([(async () => stopUpdates())(), (async () => { removeRecognitionHandlers(); speech.dispose() })(), (async () => brain.dispose())(), board.dispose(),
      remoteFolders.save(), terminal.close(), claudeTerminal.close(), claudeAgent.stop(), agents.close().then(() => Promise.all([manager.detach(), agentTerminals.closeAll()])), closeAllTerminalProcesses()])
    const failures = results.filter(result => result.status === 'rejected')
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Unable to stop all companion processes')
  })().catch(error => { cleaning = undefined; throw error })
  closeCompanion = cleanup
  window.on('closed', () => {
    void cleanup().catch(error => console.error('[Companion] Window closed:', error))
  })
}
