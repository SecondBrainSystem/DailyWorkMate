import { app, ipcMain, Notification, type BrowserWindow } from 'electron'
import path from 'node:path'
import { IpcChannels } from '../ipc/channels'
import type { SupervisorAPI } from '../../shared/terminalBrain'
import type { TerminalClient } from '../terminal/client'
import { TerminalRegistry, type WorkSource } from './registry'
import { TerminalSupervisor } from './supervisor'
import { BrainAudit } from './audit'
import { TerminalMcpBridge } from './mcpBridge'

/**
 * Wires the terminal supervisor to the assistant window. Shell tabs come from the terminal host client (never started
 * just to be listed); Work tabs from their services. Returns the host-event sink and a disposer.
 */
export function registerSupervisorHandlers(window: BrowserWindow, options: { manager: TerminalClient; work: WorkSource[]; home: string }) {
  const { manager } = options
  const registry = new TerminalRegistry({
    connected: () => manager.connected(), supportsEvents: () => manager.supportsEvents(),
    state: () => manager.command('state'), inspect: (id, read) => manager.inspect(id, read),
    write: (id, data, command) => manager.writeFromSupervisor(id, data, command), dropMarkers: prefix => manager.dropMarkers(prefix),
  }, options.work)
  const supervisor = new TerminalSupervisor({ registry, audit: new BrainAudit(path.join(options.home, 'data', 'terminal', 'brain-audit.ndjson')) })
  // The same tools for chat turns that run inside the OpenCode program (OpenCode free models).
  const bridge = new TerminalMcpBridge(supervisor)
  void bridge.start().catch(error => console.error('[Terminal supervisor] Terminal tools service did not start:', error instanceof Error ? error.message : String(error)))
  const stopEvents = supervisor.onEvent(event => { if (!window.isDestroyed()) window.webContents.send(IpcChannels.SUPERVISOR.event, event) })
  const operations: Omit<SupervisorAPI, 'onEvent'> = {
    list: () => supervisor.list(),
    grant: async input => supervisor.grant(input),
    revoke: grantId => supervisor.revoke(grantId),
    call: (grantId, name, args, toolCallId) => supervisor.call(grantId, name, args, toolCallId),
    cancel: toolCallId => supervisor.cancel(toolCallId),
    approve: (approvalId, decision) => supervisor.approve(approvalId, decision),
    pending: async () => supervisor.pending(),
    notify: async (title, body) => {
      if (typeof title !== 'string' || typeof body !== 'string') throw new Error('Invalid notification')
      if (window.isFocused() || !Notification.isSupported()) return
      const notification = new Notification({ title: title.slice(0, 120), body: body.slice(0, 400), silent: false })
      notification.on('click', () => { if (!window.isDestroyed()) { window.show(); window.focus() } })
      notification.show()
    },
  }
  const channels = Object.entries(IpcChannels.SUPERVISOR).filter(([name]) => name !== 'event')
  for (const [operation, channel] of channels) {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Untrusted terminal supervisor request')
      if (app.isQuitting) throw new Error('软件正在退出。 / The application is quitting.')
      try { return await (operations[operation as keyof typeof operations] as (...input: unknown[]) => unknown)(...args) }
      catch (error) {
        const message = error instanceof Error ? error.message : 'Terminal supervisor operation failed'
        if (!(error instanceof DOMException && error.name === 'AbortError')) console.error('[Terminal supervisor] ' + operation + ': ' + message)
        throw new Error(message)
      }
    })
  }
  return {
    hostEvent: (event: Parameters<TerminalRegistry['hostEvent']>[0]) => registry.hostEvent(event),
    /** Every terminal and Work tab, for the agent board. */
    registry,
    /** Address and token for OpenCode chat servers; undefined until the service runs. */
    terminalTools: () => { const url = bridge.url(); return url ? { url, token: bridge.token } : undefined },
    /** The chat turn now running inside OpenCode may use the tools under this grant; '' ends that. */
    activateTurn: (grantId: string) => {
      if (!grantId) { bridge.deactivate(); return }
      if (!supervisor.hasGrant(grantId)) throw new Error('终端访问已失效，请重新开启。 / Terminal access for this conversation ended; turn it on again.')
      bridge.activate(grantId)
    },
    dispose: () => { stopEvents(); bridge.deactivate(); void bridge.close(); supervisor.dispose(); registry.dispose(); for (const [, channel] of channels) ipcMain.removeHandler(channel) },
  }
}
