import test from 'node:test'
import assert from 'node:assert/strict'
import { trayWindowPosition } from '../../src/main/tray/position.ts'

const size = { width: 340, height: 460 }
const primary = { bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 875 } }

test('the macOS popup opens on the monitor whose menu bar was clicked', () => {
  const right = { bounds: { x: 1440, y: -180, width: 1920, height: 1080 }, workArea: { x: 1440, y: -155, width: 1920, height: 1055 } }
  assert.deepEqual(trayWindowPosition({ x: 2400, y: -180, width: 24, height: 24 }, size, right, 'darwin'), { x: 2242, y: -152 })
  const left = { bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 25, width: 1920, height: 1055 } }
  assert.deepEqual(trayWindowPosition({ x: -30, y: 0, width: 24, height: 24 }, size, left, 'darwin'), { x: -350, y: 28 })
})

test('on the primary display the popup keeps its place under the icon and inside both edges', () => {
  assert.deepEqual(trayWindowPosition({ x: 900, y: 0, width: 24, height: 24 }, size, primary, 'darwin'), { x: 742, y: 28 })
  assert.equal(trayWindowPosition({ x: 1420, y: 0, width: 24, height: 24 }, size, primary, 'darwin').x, 1090)
  assert.equal(trayWindowPosition({ x: 0, y: 0, width: 24, height: 24 }, size, primary, 'darwin').x, 10)
})

test('a task bar at the bottom of a lower monitor opens the popup above it', () => {
  const below = { bounds: { x: 0, y: 900, width: 1440, height: 900 }, workArea: { x: 0, y: 900, width: 1440, height: 860 } }
  assert.deepEqual(trayWindowPosition({ x: 1000, y: 1764, width: 24, height: 24 }, size, below, 'win32'), { x: 842, y: 1290 })
})
