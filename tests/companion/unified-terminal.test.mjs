import test, { before } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
let validateTerminalCreate, validateTerminalPreferences
before(async () => {
  await mkdir('tmp/qa', { recursive: true })
  const file = path.resolve('tmp/qa/unified-terminal-boundaries.mjs')
  await build({ entryPoints: ['src/shared/terminal.ts'], outfile: file, bundle: true, platform: 'node', format: 'esm' })
  ;({ validateTerminalCreate, validateTerminalPreferences } = await import(pathToFileURL(file).href))
})
const input = { id: '12345678-1234-1234-1234-123456789abc', kind: 'cmd', directory: 'C:\\Projects', cols: 100, rows: 30 }
test('terminal IPC rejects invalid IDs, commands, dimensions, NUL paths and non-boolean preferences', () => {
  for (const value of [{ ...input, id: '../123' }, { ...input, kind: 'cmd.exe & delete' }, { ...input, cols: NaN }, { ...input, rows: 999 }, { ...input, directory: 'a\0b' }]) assert.throws(() => validateTerminalCreate(value))
  assert.throws(() => validateTerminalPreferences({ restoreOnStartup: true, keepRunningOnExit: 'true' }))
  assert.throws(() => validateTerminalCreate({ ...input, kind: 'opencode' }), /authorized folder/)
})
test('terminal requests contain only supported fields and cannot inject executable, environment or native server credentials', () => {
  assert.deepEqual(validateTerminalCreate({ ...input, file: 'bad.exe', args: ['bad'], env: { SECRET: 'bad' }, password: 'secret', opencode: { model: 'bad' } }), input)
  const native = validateTerminalCreate({ ...input, kind: 'opencode', opencode: { workspaceId: 'authorized', model: 'model', accessScope: 'folder', apiKey: 'secret', relativePath: 'subfolder' } })
  assert.equal(native.opencode.accessScope, 'folder')
  assert.ok(!JSON.stringify(native).includes('secret'))
  assert.throws(() => validateTerminalCreate({ ...input, kind: 'opencode', opencode: { workspaceId: 'authorized', model: 'model', accessScope: 'outside' } }))
})

test('legacy background retention is disabled while preserving the startup restore choice', () => {
  // Files from before the screen option keep it on.
  assert.deepEqual(validateTerminalPreferences({ restoreOnStartup: true, keepRunningOnExit: true }), { restoreOnStartup: true, keepRunningOnExit: false, restoreScreen: true })
  assert.deepEqual(validateTerminalPreferences({ restoreOnStartup: false, keepRunningOnExit: true }), { restoreOnStartup: false, keepRunningOnExit: false, restoreScreen: true })
  assert.deepEqual(validateTerminalPreferences({ restoreOnStartup: true, keepRunningOnExit: false, restoreScreen: false }), { restoreOnStartup: true, keepRunningOnExit: false, restoreScreen: false })
  assert.throws(() => validateTerminalPreferences({ restoreOnStartup: true, keepRunningOnExit: false, restoreScreen: 'no' }))
  assert.deepEqual(validateTerminalPreferences({ restoreOnStartup: true, keepRunningOnExit: false, resumeTasks: true }), { restoreOnStartup: true, keepRunningOnExit: false, restoreScreen: true, resumeTasks: true })
  assert.throws(() => validateTerminalPreferences({ restoreOnStartup: true, keepRunningOnExit: false, resumeTasks: 'yes' }))
})

test('reopening names a closed terminal by ID and nothing else', () => {
  assert.equal(validateTerminalCreate({ ...input, reopen: '87654321-4321-4321-4321-cba987654321' }).reopen, '87654321-4321-4321-4321-cba987654321')
  assert.throws(() => validateTerminalCreate({ ...input, reopen: '../sessions.json' }), /Invalid terminal ID/)
  assert.equal('reopen' in validateTerminalCreate(input), false)
})

test('a split request names an existing pane ID and a direction, nothing else', () => {
  const beside = '22222222-1111-1111-1111-111111111111'
  assert.deepEqual(validateTerminalCreate({ ...input, split: { beside, direction: 'column', file: 'bad.exe' } }), { ...input, split: { beside, direction: 'column' } })
  for (const split of [null, { beside, direction: 'diagonal' }, { beside: '../x', direction: 'row' }]) assert.throws(() => validateTerminalCreate({ ...input, split }))
})
