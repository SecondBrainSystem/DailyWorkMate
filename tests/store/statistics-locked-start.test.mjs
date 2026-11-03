import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

// The whole store starts against a temporary directory; statistics.json is "locked" (EBUSY on read),
// as a virus scanner or sync tool on Windows can do. Electron and electron-store are replaced by
// plain-JSON fakes so initialize() runs end to end.
const output = path.resolve('tmp/qa/statistics-locked-start.mjs')
let module
before(async () => {
  await mkdir(path.dirname(output), { recursive: true })
  await build({
    stdin: { contents: "export { storeManager } from './src/main/store/store.ts'", resolveDir: process.cwd() },
    outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external',
    plugins: [{ name: 'isolate-electron', setup(builder) {
      builder.onResolve({ filter: /^electron(-store)?$/ }, args => ({ path: args.path, namespace: 'qa' }))
      builder.onLoad({ filter: /^electron$/, namespace: 'qa' }, () => ({ contents: `
        export const app = { getLocale: () => 'en-US', setLoginItemSettings: () => {}, getLoginItemSettings: () => ({}), getPath: () => '' }
        export const safeStorage = { isEncryptionAvailable: () => true,
          encryptString: value => Buffer.from('enc:' + value), decryptString: buffer => buffer.toString().slice(4) }
        export class BrowserWindow { static getAllWindows() { return [] } }` }))
      builder.onLoad({ filter: /^electron-store$/, namespace: 'qa' }, () => ({ contents: `
        import { existsSync, readFileSync, writeFileSync } from 'node:fs'
        import { join } from 'node:path'
        export default class Store {
          constructor(options) {
            this.file = join(options.cwd, options.name + '.json')
            const saved = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : {}
            this.data = { ...options.defaults, ...saved }
            this.store = this.data
          }
          get store() { return JSON.parse(JSON.stringify(this.data)) }
          set store(value) { this.data = JSON.parse(JSON.stringify(value)); writeFileSync(this.file, JSON.stringify(this.data)) }
          set(key, value) { this.store = { ...this.data, [key]: value } }
          delete(key) { const { [key]: _removed, ...rest } = this.data; this.store = rest }
          clear() { this.store = {} }
        }`, resolveDir: process.cwd() }))
    } }],
  })
  module = await import(pathToFileURL(output))
})
after(() => rm(output, { force: true }))

test('a locked statistics.json does not stop the store from starting and is never overwritten', async (t) => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'statistics-locked-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const statsPath = path.join(root, 'statistics.json')
  const dataPath = path.join(root, 'data.json')
  const real = '{"totalRequests":42,"successRequests":42,"failedRequests":0,"totalLatency":1,"lastUpdated":5,"modelUsage":{},"providerUsage":{},"accountUsage":{},"dailyStats":{}}'
  fs.writeFileSync(statsPath, real)
  const legacy = { totalRequests: 7, successRequests: 7, failedRequests: 0, totalLatency: 0, lastUpdated: 99, modelUsage: {}, providerUsage: {}, accountUsage: {}, dailyStats: {} }
  fs.writeFileSync(dataPath, JSON.stringify({ statistics: legacy }))
  const old = new Date(Date.now() - 60_000)
  fs.utimesSync(statsPath, old, old)
  const mtimeBefore = fs.statSync(statsPath).mtimeMs

  const originalRead = fs.readFileSync
  let lockedReads = 0
  t.mock.method(fs, 'readFileSync', function (file, ...rest) {
    if (String(file) === statsPath) {
      lockedReads += 1
      throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${file}'`), { code: 'EBUSY' })
    }
    return originalRead.call(this, file, ...rest)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const consoleErrors = []
  t.mock.method(console, 'error', (...args) => { consoleErrors.push(args.map(String).join(' ')) })

  const manager = module.storeManager
  manager.getStoragePath = () => root
  const started = Date.now()
  await manager.initialize()
  assert.ok(Date.now() - started < 5000)
  assert.equal(manager.getInitializationError(), null)
  assert.equal(lockedReads, 3, 'the read is retried briefly before giving up')

  assert.equal(manager.getStatistics().totalRequests, 7, 'statistics fall back to the copy in data.json')
  assert.ok(consoleErrors.some(line => line.includes('[Store] Usage statistics could not be read')))
  const warnings = manager.getLogs({ level: 'warn' })
  const warning = warnings.find(entry => entry.message.includes('统计文件暂时无法读取'))
  assert.ok(warning, 'a warning is written to the app log')
  assert.match(warning.message, /will not be saved during this run/)

  // Counting continues in memory and is visible, but nothing reaches statistics.json or data.json's copy.
  manager.recordRequestInStats(true, 10, 'm')
  assert.equal(manager.getStatistics().totalRequests, 8)
  manager.flushPendingWrites()
  manager.cleanOldDailyStats()
  assert.equal(originalRead(statsPath, 'utf8'), real, 'statistics.json content is unchanged')
  assert.equal(fs.statSync(statsPath).mtimeMs, mtimeBefore, 'statistics.json is not rewritten')
  assert.deepEqual(fs.readdirSync(root).filter(name => name.startsWith('statistics.json')), ['statistics.json'], 'the file is not renamed or moved')
  assert.deepEqual(JSON.parse(originalRead(dataPath, 'utf8')).statistics, legacy, 'the data.json statistics are left as they were')
})

test('a statistics.json that cannot be written at startup does not stop the store from starting', async (t) => {
  // A fresh store instance: the one above is already initialized.
  const fresh = await import(`${pathToFileURL(output).href}?unwritable`)
  const root = fs.mkdtempSync(path.join(tmpdir(), 'statistics-unwritable-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const statsPath = path.join(root, 'statistics.json')
  const dataPath = path.join(root, 'data.json')
  const legacy = { totalRequests: 7, successRequests: 7, failedRequests: 0, totalLatency: 0, lastUpdated: 99, modelUsage: {}, providerUsage: {}, accountUsage: {}, dailyStats: {} }
  fs.writeFileSync(dataPath, JSON.stringify({ statistics: legacy }))

  const originalWrite = fs.writeFileSync
  let refusedWrites = 0
  t.mock.method(fs, 'writeFileSync', function (file, ...rest) {
    if (String(file).startsWith(statsPath)) {
      refusedWrites += 1
      throw Object.assign(new Error(`EPERM: operation not permitted, open '${file}'`), { code: 'EPERM' })
    }
    return originalWrite.call(this, file, ...rest)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const consoleErrors = []
  t.mock.method(console, 'error', (...args) => { consoleErrors.push(args.map(String).join(' ')) })

  const manager = fresh.storeManager
  manager.getStoragePath = () => root
  await manager.initialize()
  assert.equal(manager.getInitializationError(), null)
  assert.equal(refusedWrites, 1, 'statistics.json was tried once')
  assert.ok(consoleErrors.some(line => line.includes('could not be saved at startup')))
  const warning = manager.getLogs({ level: 'warn' }).find(entry => entry.message.includes('统计文件暂时无法写入'))
  assert.ok(warning, 'a warning is written to the app log')
  assert.match(warning.message, /cannot be written right now.*EPERM/)

  assert.equal(manager.getStatistics().totalRequests, 7, 'statistics start from the copy in data.json')
  manager.recordRequestInStats(true, 10, 'm')
  assert.equal(manager.getStatistics().totalRequests, 8, 'counting continues in memory')
  manager.flushPendingWrites()
  manager.cleanOldDailyStats()
  assert.equal(refusedWrites, 1, 'this run does not try statistics.json again')
  assert.equal(fs.existsSync(statsPath), false)
  assert.deepEqual(JSON.parse(fs.readFileSync(dataPath, 'utf8')).statistics, legacy, 'data.json keeps its statistics copy')
})
