import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { statisticsFile } from '../../src/main/store/statisticsFile.ts'
import type { PersistentStatistics } from '../../src/main/store/types.ts'

const statistics = { totalRequests: 3, successRequests: 3, failedRequests: 0, totalLatency: 9, lastUpdated: 1, modelUsage: { m: 3 }, providerUsage: {}, accountUsage: {}, dailyStats: {} } as PersistentStatistics

test('statistics are saved as plain JSON and read back; a missing file means nothing was saved', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'statistics-file-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const storage = statisticsFile(join(root, 'statistics.json'))
  assert.equal(storage.load(), undefined)
  storage.save(statistics)
  storage.save({ ...statistics, totalRequests: 4 })
  assert.equal(storage.load()?.totalRequests, 4)
  assert.deepEqual(readdirSync(root), ['statistics.json'], 'no temporary files are left behind')
  assert.equal(JSON.parse(readFileSync(join(root, 'statistics.json'), 'utf-8')).modelUsage.m, 3)
})

test('an unreadable statistics file is kept aside instead of being overwritten', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'statistics-file-corrupt-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'statistics.json')
  writeFileSync(file, '{"totalRequests": 3,')
  t.mock.method(console, 'error', () => {})
  assert.equal(statisticsFile(file).load(), undefined)
  assert.equal(existsSync(file), false)
  const backup = readdirSync(root).find(name => name.startsWith('statistics.json.corrupted.'))
  assert.ok(backup)
  assert.equal(readFileSync(join(root, backup), 'utf-8'), '{"totalRequests": 3,')
})

const locked = (code: string) => Object.assign(new Error(`${code}: resource busy or locked`), { code })

test('a briefly locked statistics file is read after a short retry', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'statistics-file-retry-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'statistics.json')
  writeFileSync(file, JSON.stringify(statistics))
  let reads = 0
  const storage = statisticsFile(file, path => { reads += 1; if (reads < 3) throw locked('EBUSY'); return readFileSync(path, 'utf-8') })
  assert.equal(storage.load()?.totalRequests, 3)
  assert.equal(reads, 3)
})

test('a read error is thrown, not treated as corruption: the file stays where it is', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'statistics-file-locked-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'statistics.json')
  writeFileSync(file, JSON.stringify(statistics))
  for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
    let reads = 0
    const started = Date.now()
    assert.throws(() => statisticsFile(file, () => { reads += 1; throw locked(code) }).load(), { code })
    assert.equal(reads, 3, `${code} is retried twice`)
    assert.ok(Date.now() - started < 1000, 'retries block only briefly')
  }
  let reads = 0
  assert.throws(() => statisticsFile(file, () => { reads += 1; throw locked('EISDIR') }).load(), { code: 'EISDIR' })
  assert.equal(reads, 1, 'errors that a lock cannot cause are not retried')
  assert.deepEqual(readdirSync(root), ['statistics.json'])
  assert.equal(readFileSync(file, 'utf-8'), JSON.stringify(statistics))
})
