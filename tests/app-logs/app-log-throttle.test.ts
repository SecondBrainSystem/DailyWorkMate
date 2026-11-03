import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AppLogManager } from '../../src/main/appLogs/manager.ts'

const log = (id: string) => ({ id, timestamp: Date.now(), level: 'info' as const, message: `message-${id}` })

test('steady logging still reaches disk: app log writes are throttled, not postponed by every new entry', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'app-log-throttle-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const manager = new AppLogManager({ storageDir: root, maxEntries: 100 })
  await manager.initialize()
  const file = join(root, 'app-logs.ndjson')
  // One entry every second: a debounce of 2s would never fire.
  for (let index = 0; index < 3; index++) {
    manager.addLog(log(String(index)))
    t.mock.timers.tick(1000)
  }
  assert.ok(existsSync(file), 'written within the throttle window despite continuous logging')
  assert.match(readFileSync(file, 'utf-8'), /message-1/)
  const written = readFileSync(file, 'utf-8')
  manager.addLog(log('9'))
  manager.flushSync()
  assert.ok(readFileSync(file, 'utf-8').startsWith(written), 'new entries are appended')
  assert.match(readFileSync(file, 'utf-8'), /message-9/)
})

test('a failed app log write is reported and retried instead of escaping the timer', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'app-log-failure-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const errors = t.mock.method(console, 'error', () => {})
  const manager = new AppLogManager({ storageDir: root, maxEntries: 100 })
  await manager.initialize()
  const file = join(root, 'app-logs.ndjson')
  mkdirSync(file) // A directory where the file belongs makes every write fail.
  manager.addLog(log('1'))
  assert.doesNotThrow(() => t.mock.timers.tick(2000))
  assert.equal(errors.mock.callCount(), 1)
  rmSync(file, { recursive: true })
  manager.flushSync()
  assert.match(readFileSync(file, 'utf-8'), /message-1/, 'the pending entry is written on the next attempt')
})
