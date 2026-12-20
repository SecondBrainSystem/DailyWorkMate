import test from 'node:test'
import assert from 'node:assert/strict'
import { IpcChannels } from '../../src/main/ipc/channels.ts'
import { loadMain, partial } from './load-main.mjs'

let config = { theme: 'dark' }, validation
const handlers = new Map(), calls = { relaunch: 0, quit: 0 }
const app = { once() {}, on() {}, relaunch() { calls.relaunch++ }, quit() { calls.quit++ } }
const nativeTheme = { themeSource: 'system' }
const { registerIpcHandlers } = await loadMain('src/main/ipc/handlers.ts', {
  electron: { app, nativeTheme, shell: {}, session: {}, BrowserWindow: { getAllWindows: () => [] },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {}, removeHandler: channel => handlers.delete(channel) } },
  '../store/store': { storeManager: partial({ initialize: async () => {}, getConfig: () => config }) },
  '../store/config': { ConfigManager: { update: updates => config = { ...config, ...updates } } },
  '../store/accounts': { AccountManager: { validate: async () => validation } },
}, { isolate: true, keep: ['./channels', '../../shared/routingGroups'] })
await registerIpcHandlers(null)
const invoke = (channel, ...args) => handlers.get(channel)({}, ...args)

test('title bars and dialogs follow the saved theme at startup and after a change', async () => {
  assert.equal(nativeTheme.themeSource, 'dark')
  await invoke(IpcChannels.CONFIG_UPDATE, { theme: 'light' })
  assert.equal(nativeTheme.themeSource, 'light')
  await invoke(IpcChannels.CONFIG_UPDATE, { theme: 'sepia' })
  assert.equal(nativeTheme.themeSource, 'system', 'Electron throws for an unknown theme')
})

test('"Restart now" asks for a restart after the quit instead of scheduling it before the confirmation', async () => {
  await invoke(IpcChannels.APP_RELAUNCH)
  assert.deepEqual({ ...calls, relaunchOnQuit: app.relaunchOnQuit }, { relaunch: 0, quit: 1, relaunchOnQuit: true })
})

test('an account check that could not run is reported as such, not as invalid credentials', async () => {
  validation = { valid: false, inconclusive: true, error: 'timeout of 15000ms exceeded', validatedAt: 1 }
  await assert.rejects(invoke(IpcChannels.ACCOUNTS_VALIDATE, 'a'), /status is unchanged: timeout of 15000ms/)
  validation = { valid: false, error: 'Token expired or invalid', validatedAt: 1 }
  assert.equal(await invoke(IpcChannels.ACCOUNTS_VALIDATE, 'a'), false)
})
