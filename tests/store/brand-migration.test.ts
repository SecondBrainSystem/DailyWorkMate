import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Conf from 'conf'
import { legacyEnvironment, migrateDirectory } from '../../src/main/brandMigration.ts'
import { migrateLocalStorage } from '../../src/renderer/src/lib/brandMigration.ts'

test('rebranding preserves encrypted credentials and original files without overwriting new data', () => {
  const root = mkdtempSync(join(tmpdir(), 'dailyworkmate-migration-test-'))
  try {
    const source = join(root, 'old'), target = join(root, 'new')
    const options = { projectName: 'migration-test', configName: 'data', encryptionKey: 'chat2api-fixed-encryption-key-v1' }
    const original = new Conf({ ...options, cwd: source })
    original.set('accounts', [{ id: 'test-account', credentials: 'test-value' }])
    mkdirSync(join(source, 'logs')); writeFileSync(join(source, 'logs/example.txt'), 'old log')
    const before = readFileSync(join(source, 'data.json'))
    assert.equal(migrateDirectory(source, target), true)
    assert.deepEqual(new Conf({ ...options, cwd: target }).get('accounts'), original.get('accounts'))
    assert.deepEqual(readFileSync(join(source, 'data.json')), before)
    writeFileSync(join(target, 'logs/example.txt'), 'new log')
    assert.equal(migrateDirectory(source, target), false)
    assert.equal(readFileSync(join(target, 'logs/example.txt'), 'utf8'), 'new log')
    assert.equal(migrateDirectory(join(root, 'missing'), join(root, 'absent')), false)
    assert.equal(existsSync(join(root, 'absent')), false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('the empty profile folder Electron creates by itself does not prevent the migration', t => {
  const root = mkdtempSync(join(tmpdir(), 'dailyworkmate-migration-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'old'), target = join(root, 'new')
  mkdirSync(join(source, 'IndexedDB'), { recursive: true }); mkdirSync(target)
  writeFileSync(join(source, 'IndexedDB/history'), 'old conversations'); writeFileSync(join(source, 'SingletonLock'), 'old process')
  assert.equal(migrateDirectory(source, target), true)
  assert.equal(readFileSync(join(target, 'IndexedDB/history'), 'utf8'), 'old conversations')
  assert.equal(existsSync(join(target, 'SingletonLock')), false, 'the running instance is not data')
  assert.deepEqual(readdirSync(root).sort(), ['new', 'old'])
  // A profile that has been used is never replaced.
  writeFileSync(join(target, 'IndexedDB/history'), 'new conversations')
  assert.equal(migrateDirectory(source, target), false)
  assert.equal(readFileSync(join(target, 'IndexedDB/history'), 'utf8'), 'new conversations')
})

test('a failed copy leaves neither a partial copy nor a changed original', t => {
  const root = mkdtempSync(join(tmpdir(), 'dailyworkmate-migration-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'data'), 'original')
  // A folder cannot be copied into itself.
  const target = join(root, 'inside', 'new')
  assert.throws(() => migrateDirectory(root, target))
  assert.deepEqual(readdirSync(join(root, 'inside')), [])
  assert.equal(readFileSync(join(root, 'data'), 'utf8'), 'original')
})

test('legacy environment aliases respect explicit DailyWorkMate overrides', () => {
  const original = { CHAT2API_COMPANION_HOME: 'old', CHAT2API_CLAUDE_PATH: 'claude', DAILYWORKMATE_COMPANION_HOME: 'new' }
  assert.deepEqual(legacyEnvironment(original), { ...original, DAILYWORKMATE_CLAUDE_PATH: 'claude' })
  assert.equal(Object.hasOwn(original, 'DAILYWORKMATE_CLAUDE_PATH'), false)
})

test('renderer migration retains original settings and never overwrites new settings', () => {
  const entries = new Map([['chat2api-settings', 'old'], ['dailyworkmate-settings', 'new'], ['chat2api.companion.view', 'terminal'], ['unrelated', 'value']])
  const storage = { get length() { return entries.size }, key: (index: number) => [...entries.keys()][index] ?? null,
    getItem: (key: string) => entries.get(key) ?? null, setItem: (key: string, value: string) => entries.set(key, value) } as unknown as Storage
  migrateLocalStorage(storage)
  assert.equal(entries.get('dailyworkmate-settings'), 'new')
  assert.equal(entries.get('dailyworkmate.companion.view'), 'terminal')
  assert.equal(entries.get('chat2api.companion.view'), 'terminal')
  assert.equal(entries.get('unrelated'), 'value')
})
