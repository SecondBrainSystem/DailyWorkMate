import test, { before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { localDateKey } from '../../src/shared/localDate.ts'

const output = path.resolve('tmp/qa/usage-buffer.mjs')
let module, disk, writes, store, statsFile, statsStorage, blocked
// statistics.json: records each save like the data.json writes.
const attachStatistics = value => { statsFile = value && structuredClone(value); module.storeManager.attachStatistics(statsStorage) }
before(async () => {
  await mkdir(path.dirname(output), { recursive: true })
  await build({
    stdin: { contents: "export { storeManager } from './src/main/store/store.ts'; export { cachedStore } from './src/main/store/cachedStore.ts'; export { ConfigManager } from './src/main/store/config.ts'; export { DEFAULT_CONFIG } from './src/main/store/types.ts'; export { safeStorageCalls } from 'electron'", resolveDir: process.cwd() },
    outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external',
    plugins: [{ name: 'isolate-electron', setup(builder) {
      builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'qa' }))
      builder.onLoad({ filter: /.*/, namespace: 'qa' }, () => ({ contents: `
        export const safeStorageCalls = { decrypt: 0 }
        export const app = { getLocale: () => 'en-US', setLoginItemSettings: () => {}, getLoginItemSettings: () => ({}) }
        export const safeStorage = { isEncryptionAvailable: () => true,
          encryptString: value => Buffer.from('enc:' + value),
          decryptString: buffer => { safeStorageCalls.decrypt += 1; return buffer.toString().slice(4) } }
        export class BrowserWindow { static getAllWindows() { return [] } }` }))
    } }],
  })
  module = await import(pathToFileURL(output))
})
after(() => rm(output, { force: true }))

const encrypted = value => Buffer.from('enc:' + value).toString('base64')
beforeEach(() => {
  writes = []
  blocked = false
  disk = {
    config: { ...module.DEFAULT_CONFIG },
    providers: [{ id: 'p', name: 'P', type: 'custom', enabled: true, apiEndpoint: 'http://x', headers: {}, supportedModels: ['m'], createdAt: 1, updatedAt: 1 }],
    accounts: [{ id: 'a', providerId: 'p', name: 'A', status: 'error', credentials: { token: encrypted('tok') }, createdAt: Date.now(), updatedAt: 1, requestCount: 2 }],
    statistics: { totalRequests: 0, successRequests: 0, failedRequests: 0, totalLatency: 0, modelUsage: {}, modelTokenUsage: {}, providerUsage: {}, accountUsage: {}, dailyStats: {}, lastUpdated: 0 },
  }
  // A persistent store that records every full rewrite, like the encrypted electron-store file.
  const persistent = {
    get store() { return structuredClone(disk) },
    set store(value) { if (blocked) throw new Error('EPERM: data.json is in use'); writes.push(Object.keys(value)); disk = structuredClone(value) },
    set(key, value) { writes.push([key]); disk = { ...disk, [key]: structuredClone(value) } },
    delete(key) { const { [key]: _removed, ...rest } = disk; disk = rest },
    clear() { disk = {} },
  }
  store = module.cachedStore(persistent)
  module.storeManager.flushUsage()
  module.storeManager.store = store
  module.storeManager.isInitialized = true
  module.storeManager.pendingAccountUsage = new Map()
  module.storeManager.decryptedValues = new Map()
  // Memoized by store version, which starts again with every new store here.
  module.storeManager.configMemo = undefined
  statsStorage = { load: () => statsFile && structuredClone(statsFile), save: value => { writes.push(['statistics.json']); statsFile = structuredClone(value) } }
  attachStatistics(undefined)
  writes = []
})

test('per-request counters stay in memory, are visible to readers, and reach disk in one flush', () => {
  for (let index = 0; index < 20; index++) {
    module.storeManager.recordAccountUsage('a', { reactivate: true })
    module.storeManager.recordRequestInStats(true, 10, 'm', 'p', 'a')
    module.storeManager.recordTokenUsage('m', 5)
  }
  assert.deepEqual(writes, [], 'no synchronous store write per request')
  const account = module.storeManager.getAccountById('a')
  assert.equal(account.requestCount, 22)
  assert.equal(account.todayUsed, 20)
  assert.equal(account.status, 'active')
  assert.equal(module.storeManager.getStatistics().totalRequests, 20)
  assert.equal(module.storeManager.getStatistics().totalTokens, 100)

  module.storeManager.flushPendingWrites()
  assert.deepEqual(writes.map(write => write[0] === 'statistics.json' ? write[0] : 'data.json'), ['data.json', 'statistics.json'], 'one write for accounts and one for statistics')
  assert.equal(disk.accounts[0].requestCount, 22)
  assert.equal(disk.accounts[0].status, 'active')
  assert.equal(statsFile.totalRequests, 20)
  assert.equal(statsFile.totalTokens, 100)
  assert.equal(module.storeManager.getAccountById('a').requestCount, 22, 'flushed counters are not applied twice')
})

test('usage counted while data.json cannot be written is kept, saved later, and never ends the application', async t => {
  store.set('config', { ...module.DEFAULT_CONFIG, apiKeys: [{ id: 'k', name: 'k', key: 'secret', enabled: true, createdAt: 1, usageCount: 5 }] })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  blocked = true
  module.storeManager.recordApiKeyUsage('k')
  module.storeManager.recordAccountUsage('a')
  module.storeManager.recordRequestInStats(true, 10, 'm', 'p', 'a')
  assert.doesNotThrow(() => t.mock.timers.tick(2000), 'an exception from a timer would close the application')
  assert.throws(() => module.storeManager.flushPendingWrites(), /data\.json is in use/)
  assert.equal(statsFile.totalRequests, 1, 'other files are still saved when the application exits')
  assert.equal(module.storeManager.getConfig().apiKeys[0].usageCount, 6)
  assert.equal(module.storeManager.getAccountById('a').requestCount, 3)
  assert.throws(() => module.storeManager.updateConfig({ theme: 'dark' }), /data\.json is in use/)

  blocked = false
  module.storeManager.recordApiKeyUsage('k')
  module.storeManager.flushPendingWrites()
  assert.equal(disk.config.apiKeys[0].usageCount, 7)
  assert.equal(disk.accounts[0].requestCount, 3)
})

test('a blocked write at the change of day does not fail the request being counted', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 5, 1, 23, 59, 59) })
  module.storeManager.recordAccountUsage('a')
  blocked = true
  t.mock.timers.setTime(new Date(2026, 5, 2, 0, 0, 1).getTime())
  assert.doesNotThrow(() => module.storeManager.recordAccountUsage('a'))
  blocked = false
  module.storeManager.flushUsage()
  assert.equal(disk.accounts[0].requestCount, 4)
})

test('an explicit account update materializes buffered usage first instead of losing or doubling it', () => {
  module.storeManager.recordAccountUsage('a')
  const current = module.storeManager.getAccountById('a')
  module.storeManager.updateAccount('a', { requestCount: current.requestCount + 1 })
  module.storeManager.flushUsage()
  assert.equal(disk.accounts[0].requestCount, 4)
})

test('client model names cannot grow statistics without bound', () => {
  for (let index = 0; index < 260; index++) module.storeManager.recordRequestInStats(true, 1, `model-${index}`)
  const stats = module.storeManager.getStatistics()
  assert.equal(Object.keys(stats.modelUsage).length, 201)
  assert.equal(stats.modelUsage.other, 60)
})

test('aggregate cleanup retains two full 90-day periods regardless of log retention', () => {
  const dateAgo = offset => { const date = new Date(); date.setDate(date.getDate() - offset); return localDateKey(date) }
  const dailyStats = Object.fromEntries(Array.from({ length: 201 }, (_, offset) => [dateAgo(offset), { date: dateAgo(offset), totalTokens: 100 }]))
  store.set('config', { ...module.DEFAULT_CONFIG, logRetentionDays: 1 })
  attachStatistics({ ...module.storeManager.getStatistics(), dailyStatsAvailableFrom: dateAgo(200), totalTokens: 20100, dailyStats })
  module.storeManager.cleanOldDailyStats()
  const stats = module.storeManager.getStatistics()
  assert.equal(Object.keys(stats.dailyStats).length, 180)
  assert.equal(stats.dailyStats[dateAgo(179)].totalTokens, 100)
  assert.equal(stats.dailyStats[dateAgo(180)], undefined)
  assert.equal(stats.dailyStatsAvailableFrom, dateAgo(179))
  assert.equal(stats.totalTokens, 20100, 'cleanup must not rewrite lifetime totals')
  assert.equal(statsFile.dailyStatsAvailableFrom, dateAgo(179))
})

test('legacy coverage is recorded once, preserved across flushes, and reset when history is cleared', () => {
  const today = localDateKey()
  const before = module.storeManager.getStatistics()
  assert.equal(before.dailyStatsAvailableFrom, today)
  module.storeManager.cleanOldDailyStats()
  assert.equal(statsFile.dailyStatsAvailableFrom, today)
  const older = new Date(); older.setDate(older.getDate() - 5)
  attachStatistics({ ...before, dailyStatsAvailableFrom: localDateKey(older) })
  module.storeManager.recordTokenUsage('m', 15)
  module.storeManager.flushUsage()
  assert.equal(statsFile.dailyStatsAvailableFrom, localDateKey(older))
  module.storeManager.clearAll()
  assert.equal(module.storeManager.getStatistics().dailyStatsAvailableFrom, today)
  assert.deepEqual(module.storeManager.getStatistics().dailyStats, {})
  assert.equal(statsFile.dailyStatsAvailableFrom, today, 'clearing reaches statistics.json at once')
  assert.deepEqual(statsFile.dailyStats, {})
})

test('statistics leave the encrypted data.json once: the new file is saved before the old copy is dropped', () => {
  const day = localDateKey()
  const fileStore = () => module.cachedStore({ get store() { return structuredClone(disk) }, set store(value) { writes.push(Object.keys(value)); disk = structuredClone(value) }, set() {}, delete() {}, clear() {} })
  disk.statistics = { ...disk.statistics, totalRequests: 7, lastUpdated: 123, dailyStatsAvailableFrom: day, dailyStats: { [day]: { date: day, totalRequests: 7 } } }
  module.storeManager.store = store = fileStore()
  writes = []
  attachStatistics(undefined)
  assert.equal(statsFile.totalRequests, 7, 'history moved to statistics.json')
  assert.equal(disk.statistics.totalRequests, 0, 'the encrypted file keeps only a placeholder')
  assert.equal(disk.statistics.lastUpdated, 0)
  assert.deepEqual(writes.map(write => write[0] === 'statistics.json' ? write[0] : 'data.json'), ['statistics.json', 'data.json'], 'the new file is written before data.json drops its copy')
  writes = []
  attachStatistics(statsFile)
  assert.deepEqual(writes, [], 'later starts write neither file')
  assert.equal(module.storeManager.getStatistics().totalRequests, 7)
  // An interrupted move leaves both copies: statistics.json wins and the stale copy is dropped.
  disk.statistics = { ...disk.statistics, totalRequests: 3, lastUpdated: 456 }
  module.storeManager.store = store = fileStore()
  attachStatistics(statsFile)
  assert.equal(module.storeManager.getStatistics().totalRequests, 7)
  assert.equal(disk.statistics.totalRequests, 0)
})

test('an unreadable statistics.json does not fail startup: this run counts in memory and writes neither file', (t) => {
  disk.statistics = { ...disk.statistics, totalRequests: 7, lastUpdated: 123 }
  module.storeManager.store = store = module.cachedStore({ get store() { return structuredClone(disk) }, set store(value) { writes.push(Object.keys(value)); disk = structuredClone(value) }, set(key, value) { writes.push([key]); disk = { ...disk, [key]: structuredClone(value) } }, delete() {}, clear() {} })
  writes = []
  t.mock.method(console, 'error', () => {})
  const load = statsStorage.load
  statsStorage.load = () => { throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }) }
  t.after(() => { statsStorage.load = load })
  assert.doesNotThrow(() => module.storeManager.attachStatistics(statsStorage))
  assert.equal(module.storeManager.getStatistics().totalRequests, 7, 'the data.json copy is used')
  assert.match(module.storeManager.statisticsLoadWarning, /统计文件暂时无法读取.*\/ The usage statistics file cannot be read/)
  module.storeManager.recordRequestInStats(true, 1, 'm')
  assert.equal(module.storeManager.getStatistics().totalRequests, 8, 'counting continues in memory')
  module.storeManager.flushUsage()
  module.storeManager.cleanOldDailyStats()
  assert.deepEqual(writes, [], 'neither statistics.json nor the data.json placeholder is written')
  assert.equal(disk.statistics.totalRequests, 7)
  // Without data.json's copy the defaults are used.
  disk.statistics = undefined
  module.storeManager.store = store = module.cachedStore({ get store() { return structuredClone(disk) }, set store(value) { writes.push(Object.keys(value)); disk = structuredClone(value) }, set() {}, delete() {}, clear() {} })
  module.storeManager.attachStatistics(statsStorage)
  assert.equal(module.storeManager.getStatistics().totalRequests, 0)
  assert.deepEqual(writes, [])
  // A later readable load attaches the real file again and clears the warning.
  statsStorage.load = load
  attachStatistics({ ...module.storeManager.getStatistics(), totalRequests: 42 })
  assert.equal(module.storeManager.getStatistics().totalRequests, 42)
  assert.equal(module.storeManager.statisticsLoadWarning, undefined)
})

test('recording a request neither copies unchanged history nor exposes the shared value', () => {
  const yesterday = new Date(); yesterday.setDate(yesterday.getDate() - 1)
  const key = localDateKey(yesterday)
  attachStatistics({ ...module.storeManager.getStatistics(), dailyStats: { [key]: { date: key, totalRequests: 1, modelUsage: { m: 1 } } } })
  const history = module.storeManager.statistics.dailyStats[key]
  assert.equal(module.storeManager.recordRequestInStats(true, 5, 'm', 'p', 'a'), undefined)
  assert.equal(module.storeManager.recordTokenUsage('m', 9), undefined)
  assert.equal(module.storeManager.statistics.dailyStats[key], history, 'earlier days are shared, not copied')
  const copy = module.storeManager.getStatistics()
  copy.dailyStats[key].totalRequests = 99
  copy.totalRequests = 99
  assert.equal(module.storeManager.getStatistics().dailyStats[key].totalRequests, 1, 'callers get their own copy')
  assert.equal(module.storeManager.getStatistics().totalRequests, 1)
})

test('a failed statistics save keeps the counters for the next flush without failing the caller', (t) => {
  const consoleErrors = []
  t.mock.method(console, 'error', (...args) => { consoleErrors.push(args.map(String).join(' ')) })
  const warnings = []
  t.mock.method(module.storeManager, 'addLog', (level, message) => { warnings.push([level, message]) })
  module.storeManager.recordRequestInStats(true, 1, 'm')
  module.storeManager.recordAccountUsage('a')
  const save = statsStorage.save
  statsStorage.save = () => { throw new Error('disk full') }
  // An account update flushes buffered usage first: a statistics write failure must not fail it.
  assert.doesNotThrow(() => module.storeManager.updateAccount('a', { name: 'renamed' }))
  assert.equal(disk.accounts[0].name, 'renamed')
  assert.doesNotThrow(() => module.storeManager.flushUsage())
  assert.equal(module.storeManager.getStatistics().totalRequests, 1, 'the counters stay in memory')
  assert.ok(consoleErrors.filter(line => line.includes('Failed to save usage statistics')).length >= 2, 'every failure reaches the console')
  assert.equal(warnings.length, 1, 'the app log is told once')
  assert.equal(warnings[0][0], 'warn')
  assert.match(warnings[0][1], /用量统计保存失败.*\/ Usage statistics could not be saved.*disk full/)
  statsStorage.save = save
  module.storeManager.flushUsage()
  assert.equal(statsFile.totalRequests, 1)
})

test('a statistics.json that cannot be written at startup does not fail startup: this run counts in memory', (t) => {
  disk.statistics = { ...disk.statistics, totalRequests: 7, lastUpdated: 123 }
  module.storeManager.store = store = module.cachedStore({ get store() { return structuredClone(disk) }, set store(value) { writes.push(Object.keys(value)); disk = structuredClone(value) }, set(key, value) { writes.push([key]); disk = { ...disk, [key]: structuredClone(value) } }, delete() {}, clear() {} })
  writes = []
  const consoleErrors = []
  t.mock.method(console, 'error', (...args) => { consoleErrors.push(args.map(String).join(' ')) })
  let saves = 0
  const failing = { load: () => undefined, save: () => { saves += 1; throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }) } }
  assert.doesNotThrow(() => module.storeManager.attachStatistics(failing))
  assert.equal(saves, 1)
  assert.ok(consoleErrors.some(line => line.includes('could not be saved at startup')))
  assert.match(module.storeManager.statisticsLoadWarning, /统计文件暂时无法写入.*\/ The usage statistics file cannot be written.*EPERM/)
  assert.equal(module.storeManager.getStatistics().totalRequests, 7, 'the data.json copy is used')
  assert.deepEqual(writes, [], 'data.json keeps its statistics copy: nothing was moved')
  module.storeManager.recordRequestInStats(true, 1, 'm')
  assert.equal(module.storeManager.getStatistics().totalRequests, 8, 'counting continues in memory')
  module.storeManager.flushUsage()
  module.storeManager.cleanOldDailyStats()
  assert.equal(saves, 1, 'this run does not write statistics.json again')
  assert.deepEqual(writes, [])
  assert.equal(disk.statistics.totalRequests, 7)
})

test('credentials are decrypted once per ciphertext and routing reads do not copy through each other', () => {
  const decryptsBefore = module.safeStorageCalls.decrypt
  const first = module.storeManager.getAccountsByProviderId('p', true)
  const second = module.storeManager.getAccountsByProviderId('p', true)
  assert.equal(first[0].credentials.token, 'tok')
  assert.equal(module.safeStorageCalls.decrypt - decryptsBefore, 1)
  first[0].credentials.token = 'changed'
  assert.equal(second[0].credentials.token, 'tok')
  assert.equal(module.storeManager.getAccountsByProviderId('p', true)[0].credentials.token, 'tok')
  const models = module.storeManager.getEffectiveModels('p')
  models[0].displayName = 'mutated'
  assert.equal(module.storeManager.getEffectiveModels('p')[0].displayName, 'm')
  assert.throws(() => { store.peek('providers')[0].name = 'x' }, TypeError, 'the shared cache is frozen')
})

test('turning key checks off while a LAN listener is configured is refused at both layers', () => {
  const lanKey = { id: 'k', name: 'k', key: 'secret', enabled: true, createdAt: 1, usageCount: 0 }
  store.set('config', { ...module.DEFAULT_CONFIG, proxyHost: '0.0.0.0', enableApiKey: true, apiKeys: [lanKey] })
  const refused = module.ConfigManager.validate({ enableApiKey: false })
  assert.equal(refused.valid, false)
  assert.match(refused.errors.join(' '), /0\.0\.0\.0/)
  assert.equal(module.ConfigManager.validate({ apiKeys: [] }).valid, false)
  assert.throws(() => module.storeManager.updateConfig({ apiKeys: [] }), /0\.0\.0\.0/)
  assert.equal(module.ConfigManager.validate({ proxyHost: '127.0.0.1', enableApiKey: false }).valid, true)
  // An already unprotected setup stays editable so it can be repaired.
  store.set('config', { ...module.DEFAULT_CONFIG, proxyHost: '0.0.0.0', enableApiKey: false, apiKeys: [] })
  assert.doesNotThrow(() => module.storeManager.updateConfig({ theme: 'dark' }))
})

test('imported settings with malformed nested sections are rejected before they can break routing', () => {
  for (const config of [
    { ollamaRouting: { forceModel: true, model: 42 } },
    { ollamaRouting: 'fixed' },
    { ollamaRouting: { forceModel: true, model: 'x', forceModelScope: 'everything' } },
    { ollamaRouting: { forceModel: true, model: 'x', forceModelScope: 1 } },
    { sessionConfig: { sessionTimeout: -1 } },
    { sessionConfig: { maxMessagesPerSession: 0 } },
    { contextManagement: { enabled: 'yes' } },
    { contextManagement: { strategies: { slidingWindow: { maxMessages: 'many' } } } },
    { contextManagement: { executionOrder: ['slidingWindow', 'everything'] } },
  ]) assert.equal(module.ConfigManager.validate(config).valid, false, JSON.stringify(config))
  for (const forceModelScope of ['any', 'ollama', undefined]) {
    assert.equal(module.ConfigManager.validate({ ollamaRouting: { forceModel: true, model: 'deepseek-chat', forceModelScope, autoSelectUrl: false, providerId: '' } }).valid, true, String(forceModelScope))
  }
  assert.equal(module.ConfigManager.validate({
    ollamaRouting: { forceModel: false, model: '', autoSelectUrl: true, providerId: '' },
    sessionConfig: { sessionTimeout: 30, maxMessagesPerSession: 50, deleteAfterTimeout: false, maxSessionsPerAccount: 3 },
    contextManagement: module.DEFAULT_CONFIG.contextManagement,
  }).valid, true)
})
