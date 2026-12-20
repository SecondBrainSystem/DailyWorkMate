import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { loadMain, useEnvironment, withProcess } from './load-main.mjs'

const settle = () => new Promise(resolve => setTimeout(resolve, 20))

/** index.ts with its services replaced; `answers` are the user's replies to the quit confirmation. */
async function startApplication(answers, { tray = () => ({ destroy() {} }) } = {}) {
  const calls = { relaunch: [], exits: 0, pages: 0 }
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true, commandLine: { appendSwitch() {} }, requestSingleInstanceLock: () => true, isReady: () => true, getLocale: () => 'en', getVersion: () => '1.0.0',
    relaunch: options => { calls.relaunch.push(options) }, exit: () => { calls.exits++ },
    quit: () => { const event = { prevented: false, preventDefault() { this.prevented = true } }; app.emit('before-quit', event); if (!event.prevented) calls.exits++ },
  })
  const listeners = ['uncaughtException', 'unhandledRejection'].map(name => [name, process.listeners(name)])
  await loadMain('src/main/index.ts', {
    electron: { app, nativeTheme: {}, dialog: {}, BrowserWindow: class {} },
    './branding': {},
    './window/manager': { createWindow: () => ({ setBackgroundColor() {} }), getMainWindow: () => null, loadFile: async () => { calls.pages++ }, confirmDiscardUnsavedChanges: async () => answers.shift() },
    './tray/TrayManager': { createTrayManager: tray },
    './window/appMenu': { installApplicationMenu() {} },
    './ipc/handlers': { registerIpcHandlers: async () => {} },
    './updater': { UpdaterManager: { getInstance: () => ({ destroy() {} }) } },
    './store/store': { storeManager: { getConfig: () => ({ theme: 'system' }), prefersChinese: () => false, flushPendingWrites() {} } },
    './companion/ipc': { shutdownCompanion: async () => {}, companionPsmuxDirectories: async () => [] },
    './terminal/psmux': { defaultPsmuxDirectories: () => [], discoverPsmux: async () => [], closePsmux: async () => {} },
    './inference/bridge': { internalInferenceBridge: { stop: async () => {} } },
    './proxy/sessionManager': { sessionManager: { destroy() {} } },
  })
  // The handlers index.ts installs for the whole process would hide failures of this test run.
  for (const [name, before] of listeners) for (const listener of process.listeners(name)) if (!before.includes(listener)) process.off(name, listener)
  return { app, calls }
}

test('a restart the user cancels does not reopen the application after a later normal quit', async t => {
  useEnvironment(t, { PORTABLE_EXECUTABLE_FILE: undefined, APPIMAGE: undefined })
  const { app, calls } = await startApplication([false, true])
  app.relaunchOnQuit = true
  app.quit(); await settle()
  assert.deepEqual(calls, { relaunch: [], exits: 0, pages: 0 }, 'cancelled: nothing is scheduled')
  app.quit(); await settle()
  assert.deepEqual(calls, { relaunch: [], exits: 1, pages: 0 })
})

test('a confirmed restart starts the application again; portable builds and AppImages start their own file', async t => {
  useEnvironment(t, { PORTABLE_EXECUTABLE_FILE: undefined, APPIMAGE: undefined, APPDIR: undefined })
  const restart = async (system = {}) => {
    const { app, calls } = await startApplication([true])
    app.relaunchOnQuit = true
    await withProcess(system, async () => { app.quit(); await settle() })
    assert.equal(calls.exits, 1)
    return calls.relaunch
  }
  assert.deepEqual(await restart(), [undefined], 'an installed application keeps Electron\'s default command line')
  useEnvironment(t, { PORTABLE_EXECUTABLE_FILE: 'E:\\Apps\\DailyWorkMate-portable.exe' })
  assert.deepEqual(await restart({ platform: 'win32' }), [{ execPath: 'E:\\Apps\\DailyWorkMate-portable.exe', args: process.argv.slice(1) }])
  useEnvironment(t, { PORTABLE_EXECUTABLE_FILE: undefined, APPIMAGE: '/home/me/DailyWorkMate.AppImage', APPDIR: '/tmp/.mount_Daily1' })
  assert.deepEqual(await restart({ platform: 'linux', execPath: '/tmp/.mount_Daily1/dailyworkmate' }), [{ execPath: '/home/me/DailyWorkMate.AppImage', args: process.argv.slice(1) }])
})

test('a desktop without a usable tray still loads the window', async () => {
  const { app, calls } = await startApplication([], { tray: () => { throw new Error('no tray') } })
  app.emit('ready'); await settle()
  assert.equal(calls.pages, 1)
})
