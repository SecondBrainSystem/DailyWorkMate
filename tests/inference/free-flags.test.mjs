// WP19: free flags on a model listing are worked out from one index of the routing state per listing.
// 20 providers x 1000 models: each provider's accounts and models are read once, each models.dev lookup
// is made once, and the whole listing stays well within a time limit.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const output = path.resolve('tmp/qa/free-flags-test.mjs')
const userData = mkdtempSync(path.join(tmpdir(), 'free-flags-'))
const PROVIDERS = 20
const MODELS = 1000
const ids = Array.from({ length: MODELS }, (_, index) => `model-${index}`)
let api

before(async () => {
  // models.dev says model-999 is free on openai; model-0..9 are on each provider's own free list.
  const models = Object.fromEntries(ids.map(id => [id, { limit: { context: 1000, output: 100 }, free: id === 'model-999' }]))
  mkdirSync(path.join(userData, 'catalog'), { recursive: true })
  writeFileSync(path.join(userData, 'catalog', 'models-dev.json'), JSON.stringify({ version: 1, updatedAt: Date.now() - 1000, catalog: { openai: { models } } }))
  mkdirSync(path.dirname(output), { recursive: true })
  await build({
    stdin: { contents: `export { withFreeFlags } from './src/main/inference/modelListing.ts'; export { state } from './src/main/store/store'; export { modelsDevCatalog } from './src/main/catalog/modelsDev.ts'`, resolveDir: process.cwd() },
    outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external',
    plugins: [{ name: 'isolate-free-flags', setup(builder) {
      builder.onResolve({ filter: /(?:^electron$|\/store\/store(?:\.ts)?$)/ }, args => ({ path: args.path === 'electron' ? 'electron' : 'store', namespace: 'qa' }))
      builder.onLoad({ filter: /.*/, namespace: 'qa' }, args => ({ resolveDir: process.cwd(), contents: args.path === 'electron'
        ? `export const app = { isPackaged: false, getVersion: () => 'QA', getPath: () => ${JSON.stringify(userData)} }; export const net = {}; export const shell = {}; export const BrowserWindow = { getAllWindows: () => [] }`
        : `export const state = { providers: [], accounts: [], mappings: {}, calls: { providers: 0, models: 0, accounts: 0 } };
          export const storeManager = {
            getConfig: () => ({ modelMappings: state.mappings }),
            getProviders: () => { state.calls.providers++; return state.providers },
            getEffectiveModels: id => { state.calls.models++; return (state.providers.find(p => p.id === id)?.supportedModels || []).map(name => ({ displayName: name, actualModelId: name })) },
            getAccountsByProviderId: id => { state.calls.accounts++; return state.accounts.filter(a => a.providerId === id) },
          };` }))
    } }],
  })
  api = await import(pathToFileURL(output).href)
  test.mock.method(api.modelsDevCatalog, 'refresh', async () => ({ updatedAt: Date.now(), stale: false }))
})
after(() => { rmSync(output, { force: true }); rmSync(userData, { recursive: true, force: true }) })

test('20 providers x 1000 models: one index per listing, one lookup per provider model, correct flags', async () => {
  api.state.providers = Array.from({ length: PROVIDERS }, (_, index) => ({
    id: `p${index}`, name: `P${index}`, enabled: true, upstreamKind: 'api', apiPreset: 'openai', apiEndpoint: `https://p${index}.example/v1`,
    supportedModels: [...ids, 'vendor/x:free'], apiFreeModels: ids.slice(0, 10),
  }))
  api.state.accounts = api.state.providers.map(provider => ({ id: provider.id, providerId: provider.id, status: 'active' }))
  api.state.mappings = {
    'alias-free': { actualModel: 'model-0', preferredProviderId: 'p3' },
    'wild-*': { actualModel: 'model-500' },
  }
  api.state.calls = { providers: 0, models: 0, accounts: 0 }
  const lookup = test.mock.method(api.modelsDevCatalog, 'lookup')
  const listed = [...ids, 'vendor/x:free', 'alias-free', 'wild-one', 'unserved'].map(id => ({ id, object: 'model' }))

  const started = performance.now()
  const marked = await api.withFreeFlags(listed)
  const elapsed = performance.now() - started

  assert.deepEqual(api.state.calls, { providers: 1, models: PROVIDERS, accounts: PROVIDERS }, 'routing state is read once per provider')
  // Every (provider, model) pair at most once: 20 x 1001 listed names, plus the mapped ones already seen.
  assert.ok(lookup.mock.callCount() <= PROVIDERS * (MODELS + 1), `lookups: ${lookup.mock.callCount()}`)
  // The call counts above pin the complexity; this only catches a quadratic regression. It runs in about
  // 0.3 s alone but several seconds while the whole suite shares the CPU, so the bound is loose.
  assert.ok(elapsed < 20_000, `listing took ${Math.round(elapsed)} ms`)
  const free = marked.filter(model => model.free).map(model => model.id).sort()
  assert.deepEqual(free, [...ids.slice(0, 10), 'alias-free', 'model-999', 'vendor/x:free'].sort())
  assert.equal(marked.length, listed.length)
  assert.equal(listed[0].free, undefined, 'the listed objects are not modified')
  lookup.mock.restore()
})

test('a mapping limited to one provider, and a model free on one provider but not another', async () => {
  api.state.providers = [
    { id: 'free', enabled: true, upstreamKind: 'api', apiPreset: 'openai', apiEndpoint: 'https://a.example/v1', supportedModels: ['shared', 'only-free'], apiFreeModels: ['shared', 'only-free'] },
    { id: 'paid', enabled: true, upstreamKind: 'api', apiPreset: 'openai', apiEndpoint: 'https://b.example/v1', supportedModels: ['shared'] },
    { id: 'off', enabled: false, upstreamKind: 'api', apiPreset: 'openai', apiEndpoint: 'https://c.example/v1', supportedModels: ['only-free'] },
  ]
  api.state.accounts = api.state.providers.map(provider => ({ id: provider.id, providerId: provider.id, status: 'active' }))
  api.state.mappings = { pinned: { actualModel: 'shared', preferredProviderId: 'free' } }
  const marked = await api.withFreeFlags(['shared', 'only-free', 'pinned'].map(id => ({ id })))
  assert.deepEqual(Object.fromEntries(marked.map(model => [model.id, model.free === true])), { shared: false, 'only-free': true, pinned: true })
})
