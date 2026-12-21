import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadMain, useEnvironment } from '../startup/load-main.mjs'

const workArea = { x: 0, y: 0, width: 1920, height: 1040 }

/** Open the main window with a saved state, as the application does at startup. */
async function open(t, saved) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'dailyworkmate-restore-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  useEnvironment(t, { DAILYWORKMATE_DATA_DIR: directory })
  const file = path.join(directory, 'window.json')
  if (saved) writeFileSync(file, JSON.stringify(saved))
  const calls = []
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super()
      this.options = options; this.bounds = { x: options.x ?? 100, y: options.y ?? 100, width: options.width, height: options.height }; this.maximized = false
      this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, isDestroyed: () => false, isFocused: () => true, isDevToolsFocused: () => false, focus() {} })
    }
    setBounds(bounds) { calls.push('setBounds'); this.bounds = bounds }
    maximize() { calls.push('maximize'); this.maximized = true; this.emit('maximize') }
    show() { calls.push('show') }
    focus() {}
    hide() {}
    isDestroyed() { return false }
    isVisible() { return true }
    isFocused() { return true }
    isEnabled() { return true }
    isMinimized() { return false }
    isFullScreen() { return false }
    isMaximized() { return this.maximized }
    getNormalBounds() { return this.bounds }
  }
  const { createWindow } = await loadMain('src/main/window/manager.ts', {
    electron: { BrowserWindow, app: { isPackaged: false, getAppPath: () => '.', getLocale: () => 'en', quit() {} }, shell: {}, nativeTheme: new EventEmitter(), dialog: {}, Menu: {},
      screen: { getDisplayMatching: () => ({ workArea }) } },
    '../store/store': { storeManager: { getConfig: () => ({ minimizeToTray: true }), prefersChinese: () => false } },
  })
  const window = createWindow({ width: 1200, height: 800, minWidth: 800, minHeight: 600 })
  window.emit('ready-to-show')
  return { window, calls, saved: () => JSON.parse(readFileSync(file, 'utf8')) }
}

test('the first start uses the default size and lets the system place the window', async t => {
  const { window, calls } = await open(t)
  const { width, height, minWidth, minHeight } = window.options
  assert.deepEqual({ width, height, minWidth, minHeight }, { width: 1200, height: 800, minWidth: 800, minHeight: 600 })
  assert.equal('x' in window.options || 'y' in window.options, false)
  assert.deepEqual(calls, ['show'])
})

test('the next start restores place and maximized state, and hiding to the tray saves them', async t => {
  const first = { x: 300, y: 150, width: 1400, height: 820, maximized: true }
  const { window, calls, saved } = await open(t, first)
  assert.deepEqual(window.bounds, { x: 300, y: 150, width: 1400, height: 820 })
  assert.deepEqual(calls, ['setBounds', 'maximize', 'show'], 'maximized before it becomes visible')
  window.maximized = false; window.bounds = { x: 40, y: 60, width: 900, height: 650 }
  window.emit('unmaximize'); window.emit('close', { preventDefault() {} })
  assert.deepEqual(saved(), { x: 40, y: 60, width: 900, height: 650, maximized: false })
})

test('a window saved on a monitor that is gone opens on a present one', async t => {
  const { window } = await open(t, { x: 4000, y: -700, width: 1200, height: 800, maximized: false })
  assert.ok(window.options.x + window.options.width <= workArea.width + 8 && window.options.x >= 0, JSON.stringify(window.bounds))
  assert.equal(window.options.y, 0)
})
