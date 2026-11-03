// E4: at startup, API providers saved before preset regions existed are migrated with WP6a's
// migrateApiProvider; the provider list is written back only when something changed.
import test, { before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const output = path.resolve('tmp/qa/api-provider-migration.mjs')
let module, disk, writes

before(async () => {
  await mkdir(path.dirname(output), { recursive: true })
  await build({
    stdin: { contents: "export { storeManager } from './src/main/store/store.ts'; export { cachedStore } from './src/main/store/cachedStore.ts'; export { DEFAULT_CONFIG } from './src/main/store/types.ts'", resolveDir: process.cwd() },
    outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external',
    plugins: [{ name: 'isolate-electron', setup(builder) {
      builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'qa' }))
      builder.onLoad({ filter: /.*/, namespace: 'qa' }, () => ({ contents: `
        export const app = { getLocale: () => 'en-US', setLoginItemSettings: () => {}, getLoginItemSettings: () => ({}) }
        export const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: buffer => buffer.toString() }
        export class BrowserWindow { static getAllWindows() { return [] } }` }))
    } }],
  })
  module = await import(pathToFileURL(output))
})
after(() => rm(output, { force: true }))

const api = (id, preset, apiEndpoint, extra = {}) => ({
  id, name: id, type: 'custom', authType: 'token', apiEndpoint, chatPath: '/chat/completions', headers: {}, enabled: true,
  createdAt: 1, updatedAt: 1, upstreamKind: 'api', apiPreset: preset, apiProtocol: 'openai', supportedModels: ['m'], ...extra,
})
const legacyDeepSeek = api('api-deepseek', 'deepseek', 'https://api.deepseek.com')
const customAddress = api('api-openai', 'openai', 'https://relay.example/v1')
const done = api('api-zhipu', 'zhipu', 'https://open.bigmodel.cn/api/paas/v4', { apiRegion: 'cn', apiAnthropicEndpoint: 'https://open.bigmodel.cn/api/anthropic' })
// The user cleared this provider's Responses address; migration must not bring it back.
const cleared = api('api-xai', 'xai', 'https://api.x.ai/v1', { apiRegion: 'global', apiAnthropicEndpoint: 'https://api.x.ai' })
const webAccount = { id: 'custom-web', name: 'Web', type: 'custom', authType: 'token', apiEndpoint: 'https://web.example', headers: {}, enabled: true, createdAt: 1, updatedAt: 1 }

/** Point the store manager at an in-memory data.json that records every rewrite. */
function useDisk(providers) {
  writes = 0
  disk = { config: { ...module.DEFAULT_CONFIG }, providers: structuredClone(providers), accounts: [], userModelOverrides: {} }
  const persistent = {
    get store() { return structuredClone(disk) },
    set store(value) { writes += 1; disk = structuredClone(value) },
    set(key, value) { writes += 1; disk = { ...disk, [key]: structuredClone(value) } },
    delete(key) { const { [key]: _removed, ...rest } = disk; disk = rest },
    clear() { disk = {} },
  }
  module.storeManager.store = module.cachedStore(persistent)
}
const startUp = () => module.storeManager.initializeDefaultProviders()

beforeEach(() => useDisk([]))

test('a provider saved before regions gets its region and addresses; others are left exactly as they were', async () => {
  useDisk([legacyDeepSeek, customAddress, done, cleared, webAccount])
  await startUp()
  assert.equal(writes, 1)
  const [deepseek, ...rest] = disk.providers
  assert.deepEqual(deepseek, { ...legacyDeepSeek, apiRegion: 'global', apiAnthropicEndpoint: 'https://api.deepseek.com/anthropic', apiResponsesEndpoint: 'https://api.deepseek.com/v1' })
  assert.deepEqual(rest, [customAddress, done, cleared, webAccount])
  assert.equal(legacyDeepSeek.apiRegion, undefined, 'the input object is not mutated')
})

test('nothing to migrate: the provider list is not written back', async () => {
  useDisk([customAddress, done, cleared, webAccount])
  await startUp()
  assert.equal(writes, 0)
  assert.deepEqual(disk.providers, [customAddress, done, cleared, webAccount])
  // A second start after a migration writes nothing either.
  useDisk([legacyDeepSeek])
  await startUp()
  await startUp()
  assert.equal(writes, 1)
})

test('a stored builtin whose definition is gone still becomes custom (and is written)', async () => {
  const orphan = { ...webAccount, id: 'retired-builtin', type: 'builtin' }
  useDisk([orphan])
  await startUp()
  assert.equal(writes, 1)
  assert.equal(disk.providers[0].type, 'custom')
})
