import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { loadMain } from './load-main.mjs'

/** The real tray and store, with storage that was never opened (as after a storage error at startup). */
async function createTray(platform) {
  const menus = []
  class Tray extends EventEmitter {
    constructor() { super(); Tray.last = this }
    setToolTip() {}
    setContextMenu(menu) { menus.push(menu) }
    popUpContextMenu(menu) { menus.push(menu) }
    destroy() {}
  }
  const icon = { isEmpty: () => false, resize: () => icon }
  const { createTrayManager } = await loadMain('src/main/tray/TrayManager.ts', {
    electron: { app: { getLocale: () => 'zh-CN' }, Tray, Menu: { buildFromTemplate: items => items }, nativeImage: { createFromPath: () => icon }, ipcMain: { on() {} },
      Notification: class {}, BrowserWindow: class {}, safeStorage: {}, screen: {} },
    '../proxy/server': { proxyServer: { subscribeStatus: () => () => {}, isRunning: () => false, start: async () => true, stop: async () => true } },
  }, { as: { platform } })
  createTrayManager({}, async () => {})
  return { tray: Tray.last, menus }
}

for (const platform of ['linux', 'win32']) test(`${platform}: the tray menu works while storage is unavailable`, async () => {
  const { tray, menus } = await createTray(platform)
  if (platform === 'win32') tray.emit('right-click')
  const menu = menus.at(-1)
  assert.deepEqual([menu[0].label, menu.at(-1).label], ['状态: 已停止', '退出 DailyWorkMate'], 'the system language is used')
  // Starting the service needs the settings; the failure is logged instead of ending the application.
  assert.doesNotThrow(() => menu[1].click())
  await new Promise(resolve => setImmediate(resolve))
})
