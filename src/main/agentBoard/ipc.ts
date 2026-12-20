import { app, ipcMain, Notification, shell, type BrowserWindow } from 'electron'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { AgentBoardAPI, AgentCard, BoardEvent } from '../../shared/agentBoard'
import { IpcChannels } from '../ipc/channels'
import { ClaudeHookServer, writeClaudeHooks } from './claudeHooks.ts'
import { AgentBoard, type BoardRegistry, type BoardRuns } from './service.ts'

export interface AgentBoardWiring {
  registry: BoardRegistry
  /** Command runs: the commander's card of each run. */
  runs?: BoardRuns
  home: string
  workspaces: () => Promise<Array<{ id: string; path: string; name: string }>>
  chinese: () => boolean
  /** The app-owned Claude Code config folder of the Work tabs. */
  claudeConfigDir: string
  /** Stops a card's agent: its run, task, commander agent or terminal turn. */
  stop?: (card: AgentCard) => Promise<void>
}

/** Starts the agent board and its Claude Code hook endpoint, and answers the window's board requests. */
export function registerAgentBoardHandlers(window: BrowserWindow, wiring: AgentBoardWiring) {
  const send = (event: BoardEvent) => { if (!window.isDestroyed()) window.webContents.send(IpcChannels.AGENT_BOARD.event, event) }
  const shown: Notification[] = []
  const board = new AgentBoard({
    registry: wiring.registry, ...(wiring.runs ? { runs: wiring.runs } : {}), workspaces: wiring.workspaces, chinese: wiring.chinese,
    file: path.join(wiring.home, 'data', 'terminal', 'agent-board.json'),
    emit: snapshot => send({ type: 'snapshot', snapshot }),
    ...(wiring.stop ? { stop: wiring.stop } : {}),
    focused: () => !window.isDestroyed() && window.isFocused() && window.isVisible(),
    beep: () => shell.beep(),
    notify: (card, text, sound) => {
      if (!Notification.isSupported()) return
      const notification = new Notification({ title: text.title.slice(0, 120), body: text.body.slice(0, 400), silent: !sound })
      notification.on('click', () => {
        if (window.isDestroyed()) return
        if (window.isMinimized()) window.restore()
        window.show(); window.focus()
        send({ type: 'open', id: card.id })
      })
      notification.on('close', () => { const index = shown.indexOf(notification); if (index >= 0) shown.splice(index, 1) })
      // Electron drops a notification the program no longer references before it is clicked.
      shown.push(notification); if (shown.length > 20) shown.shift()
      notification.show()
    },
  })
  const hooks = new ClaudeHookServer(({ terminal, payload }) => board.hook(terminal, payload))
  const ready = (async () => {
    await board.start()
    try {
      await hooks.start()
      // Old entries point at the previous run's port; Work tabs rewrite them again when they open.
      if (existsSync(wiring.claudeConfigDir)) await writeClaudeHooks(wiring.claudeConfigDir, hooks.url())
    } catch (error) { console.error('[Agent board] Claude Code hooks are off:', error instanceof Error ? error.message : String(error)) }
  })().catch(error => console.error('[Agent board] Start:', error instanceof Error ? error.message : String(error)))

  const operations: Omit<AgentBoardAPI, 'onEvent'> = {
    snapshot: async () => { await ready; return board.snapshot() },
    markDone: async id => { if (typeof id !== 'string') throw new Error('Invalid terminal'); await ready; return board.markDone(id) },
    reopen: async id => { if (typeof id !== 'string') throw new Error('Invalid terminal'); await ready; return board.reopen(id) },
    setSettings: async settings => { await ready; return board.setSettings(settings) },
    stop: async id => { if (typeof id !== 'string') throw new Error('Invalid terminal'); await ready; return board.stop(id) },
  }
  const channels = Object.entries(IpcChannels.AGENT_BOARD).filter(([name]) => name !== 'event')
  for (const [name, channel] of channels) {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Untrusted agent board request')
      if (app.isQuitting) throw new Error('软件正在退出。 / The application is quitting.')
      try { return await (operations[name as keyof typeof operations] as (...input: unknown[]) => unknown)(...args) }
      catch (error) { const text = error instanceof Error ? error.message : 'Agent board operation failed'; console.error('[Agent board] ' + name + ': ' + text); throw new Error(text) }
    })
  }
  return {
    /** Claude Code Work tabs point their hooks here. */
    hookUrl: () => hooks.url(),
    dispose: async () => {
      board.dispose()
      for (const [, channel] of channels) ipcMain.removeHandler(channel)
      for (const notification of shown.splice(0)) notification.close()
      await hooks.close()
    },
  }
}
