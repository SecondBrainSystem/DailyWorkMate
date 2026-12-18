import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readWindowState, trackWindowState, visibleBounds } from '../../src/main/window/state.ts'

const minimum = { width: 800, height: 600 }
const primary = { x: 0, y: 0, width: 1920, height: 1040 }
const border = process.platform === 'win32' ? 8 : 0

function temporaryFile(t: { after: (cleanup: () => void) => void }) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'dailyworkmate-window-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return path.join(directory, 'profile', 'window.json')
}
function fixture() {
  const state = { bounds: { x: 10, y: 20, width: 1000, height: 700 }, maximized: false, minimized: false, fullScreen: false, destroyed: false }
  const window = Object.assign(new EventEmitter(), {
    getNormalBounds: () => state.bounds, isMaximized: () => state.maximized, isMinimized: () => state.minimized,
    isFullScreen: () => state.fullScreen, isDestroyed: () => state.destroyed,
  })
  return { window, state }
}
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

test('a window that still fits its display keeps its exact place, also on a second monitor', () => {
  const bounds = { x: 100, y: 50, width: 1300, height: 900 }
  assert.deepEqual(visibleBounds(bounds, minimum, primary), bounds)
  const left = { x: -1800, y: 120, width: 1200, height: 800 }
  assert.deepEqual(visibleBounds(left, minimum, { x: -1920, y: 0, width: 1920, height: 1080 }), left)
})

test('bounds of a removed monitor or a lower resolution move completely onto a present display', () => {
  // getDisplayMatching returns the nearest display once the saved one is gone.
  for (const saved of [{ x: 3000, y: 200, width: 1200, height: 800 }, { x: -2500, y: -900, width: 1200, height: 800 }, { x: 900, y: 900, width: 1900, height: 1000 }]) {
    const result = visibleBounds(saved, minimum, primary)
    assert.ok(result.x >= primary.x - border && result.x + result.width <= primary.width + border, JSON.stringify(result))
    assert.ok(result.y >= primary.y && result.y + result.height <= primary.height + border, JSON.stringify(result))
    assert.deepEqual([result.width, result.height], [saved.width, saved.height])
  }
  const small = { x: 0, y: 0, width: 1280, height: 672 }
  const shrunk = visibleBounds({ x: 0, y: 0, width: 1900, height: 1000 }, minimum, small)
  assert.ok(shrunk.width <= small.width + 2 * border && shrunk.height <= small.height + border, JSON.stringify(shrunk))
  assert.deepEqual(visibleBounds({ x: 0, y: 0, width: 5, height: -5 }, minimum, primary), { x: 0, y: 0, ...minimum })
})

test('changes are written once after they settle and read back', async t => {
  const file = temporaryFile(t)
  const { window, state } = fixture()
  trackWindowState(window, file, 20)
  for (let step = 1; step <= 10; step++) { state.bounds = { ...state.bounds, x: step }; window.emit('move') }
  assert.equal(existsSync(file), false, 'dragging does not write for every step')
  await wait(80)
  assert.deepEqual(readWindowState(file), { x: 10, y: 20, width: 1000, height: 700, maximized: false })
  state.maximized = true; window.emit('maximize'); window.emit('close')
  assert.deepEqual(readWindowState(file), { x: 10, y: 20, width: 1000, height: 700, maximized: true }, 'closing saves at once')
})

test('full screen, minimized and destroyed windows never replace the saved place', async t => {
  const file = temporaryFile(t)
  const { window, state } = fixture()
  trackWindowState(window, file, 5)
  window.emit('close')
  assert.equal(existsSync(file), false, 'an untouched window is not written')
  window.emit('resize'); window.emit('close')
  const saved = readFileSync(file, 'utf8')
  state.bounds = { x: 0, y: 0, width: 1920, height: 1080 }
  state.fullScreen = true; window.emit('resize'); await wait(30)
  state.fullScreen = false; state.minimized = true; window.emit('resize'); await wait(30)
  state.minimized = false; state.destroyed = true; window.emit('move'); await wait(30)
  assert.equal(readFileSync(file, 'utf8'), saved)
})

test('missing, damaged and out-of-range files fall back to the default window', t => {
  const file = temporaryFile(t)
  assert.equal(readWindowState(file), undefined)
  const { window } = fixture()
  trackWindowState(window, file, 5); window.emit('move'); window.emit('close')
  for (const content of ['{', 'null', '[]', '{"x":1}', '{"x":1,"y":1,"width":1e300,"height":700,"maximized":false}', '{"x":1.5,"y":1,"width":900,"height":700,"maximized":false}', '{"x":1,"y":1,"width":900,"height":700,"maximized":"yes"}']) {
    writeFileSync(file, content)
    assert.equal(readWindowState(file), undefined, content)
  }
})
