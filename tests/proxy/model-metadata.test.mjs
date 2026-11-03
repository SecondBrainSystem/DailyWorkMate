// WP19: models.dev metadata applied live. Real /v1/chat/completions, /v1/messages and /v1/models routes,
// dispatch, load balancer and forwarder against a mock upstream; the catalogue comes from a fresh disk
// cache in a temporary userData directory, so nothing reaches models.dev.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import Koa from 'koa'
import bodyParser from 'koa-bodyparser'

const output = path.resolve('tmp/qa/model-metadata.mjs')
const userData = mkdtempSync(path.join(tmpdir(), 'model-metadata-'))
let upstream, proxy, endpoint, module
const received = []
let refreshes = 0

// The compact cache shape modelsDev.ts writes: models.dev's layout with `free` in place of prices.
const CATALOG = {
  openai: { models: { 'gpt-capped': { limit: { context: 128000, output: 4000 } }, 'custom-model': { limit: { context: 8000, output: 100 } } } },
  anthropic: { models: {
    'claude-big': { limit: { context: 200000, output: 64000 } },
    'claude-small': { limit: { context: 200000, output: 4096 } },
  } },
  openrouter: { models: {
    'zero-cost': { limit: { context: 1000, output: 500 }, free: true },
    'shared-free': { free: true },
    'paid-model': { free: false },
  } },
}

before(async () => {
  mkdirSync(path.join(userData, 'catalog'), { recursive: true })
  writeFileSync(path.join(userData, 'catalog', 'models-dev.json'), JSON.stringify({ version: 1, updatedAt: Date.now() - 1000, catalog: CATALOG }))
  mkdirSync(path.dirname(output), { recursive: true })
  await build({
    stdin: { contents: `export { default as chat } from './src/main/proxy/routes/chat.ts'; export { default as claude } from './src/main/proxy/routes/claude.ts'; export { default as models } from './src/main/proxy/routes/models.ts'; export { setup } from './src/main/store/store'; export { KiloFreeModelCatalogue } from './src/main/inference/kiloModels.ts'; export { OpenCodeFreeModelCatalogue } from './src/main/companion/opencodeModels.ts'; export { modelsDevCatalog } from './src/main/catalog/modelsDev.ts'`, resolveDir: process.cwd() },
    outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external',
    plugins: [{ name: 'isolate-store', setup(builder) {
      builder.onResolve({ filter: /(?:^electron$|\/store\/store(?:\.ts)?$)/ }, args => ({ path: args.path === 'electron' ? 'electron' : 'store', namespace: 'qa' }))
      builder.onLoad({ filter: /.*/, namespace: 'qa' }, args => ({ contents: args.path === 'electron'
        ? `export const app = { isPackaged:false, getVersion: () => 'QA', getPath: () => ${JSON.stringify(userData)} }; export const net = {}; export const shell = {}; export const BrowserWindow = { getAllWindows: () => [] }`
        : `import { DEFAULT_CONFIG } from './src/main/store/types.ts';
          export const state = { logs: [], providers: [], accounts: [] };
          export const setup = base => {
            const provider = (id, fields) => ({ id, name: id, type: 'custom', authType: 'token', headers: {}, enabled: true, upstreamKind: 'api', createdAt: 0, updatedAt: 0, ...fields,
              modelMappings: Object.fromEntries(fields.supportedModels.map(model => [model, model])) })
            state.providers = [
              provider('api-openai', { apiEndpoint: base + '/v1', chatPath: '/chat/completions', apiPreset: 'openai', apiProtocol: 'openai', supportedModels: ['gpt-capped', 'gpt-unknown'] }),
              provider('api-custom', { apiEndpoint: base + '/v1', chatPath: '/chat/completions', apiPreset: 'openai-compatible', apiProtocol: 'openai', supportedModels: ['custom-model', 'shared-free'] }),
              provider('api-anthropic', { apiEndpoint: base, chatPath: '/v1/messages', apiPreset: 'anthropic', apiProtocol: 'anthropic', supportedModels: ['claude-big', 'claude-small', 'claude-unknown'] }),
              provider('api-openrouter', { apiEndpoint: base + '/v1', chatPath: '/chat/completions', apiPreset: 'openrouter', apiProtocol: 'openai', supportedModels: ['vendor/model:free', 'zero-cost', 'shared-free', 'paid-model'] }),
              provider('api-cline', { apiEndpoint: base + '/v1', chatPath: '/chat/completions', apiPreset: 'cline', apiProtocol: 'openai', supportedModels: ['cline-free/a', 'cline-paid/b'], apiFreeModels: ['cline-free/a'] }),
            ]
            state.accounts = state.providers.map(item => ({ id: item.id + '-key', providerId: item.id, name: item.id, status: 'active', credentials: { apiKey: 'sk-' + item.id } }))
          };
          export const storeManager = {
            getConfig: () => ({ ...DEFAULT_CONFIG, retryCount: 0, modelMappings: {} }), getSessionConfig: () => DEFAULT_CONFIG.sessionConfig,
            getProviders: () => state.providers, getProviderById: id => state.providers.find(provider => provider.id === id),
            getEffectiveModels: id => (state.providers.find(provider => provider.id === id)?.supportedModels || []).map(model => ({ displayName: model, actualModelId: model })),
            getAccountsByProviderId: id => state.accounts.filter(account => account.providerId === id), getAccountById: id => state.accounts.find(account => account.id === id),
            updateAccount: () => {}, addLog: (...args) => state.logs.push(args), recordRequestInStats: () => {}, recordAccountUsage: () => {}, updateProvider: () => null, recordTokenUsage: () => {},
            addRequestLog: log => ({ ...log, id: '1' }), updateRequestLog: () => {}, recordApiKeyUsage: () => {},
          }`, resolveDir: process.cwd() }))
    } }],
  })
  module = await import(pathToFileURL(output))
  for (const catalogue of [module.KiloFreeModelCatalogue, module.OpenCodeFreeModelCatalogue]) {
    test.mock.method(catalogue.prototype, 'get', async () => ({ models: [], stale: false, updatedAt: 1000 }))
  }
  // No download in tests: the refresh the listing starts is recorded instead.
  // lookup never reads the disk on the request path; load the fixture cache before the first request.
  await module.modelsDevCatalog.load()
  test.mock.method(module.modelsDevCatalog, 'refresh', async () => { refreshes += 1; return { updatedAt: Date.now(), stale: false } })
  upstream = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    received.push({ url: req.url, auth: req.headers.authorization || req.headers['x-api-key'], body })
    res.writeHead(200, { 'content-type': 'application/json' })
    if (req.url === '/v1/messages') {
      res.end(JSON.stringify({ id: 'msg', type: 'message', role: 'assistant', model: body.model, stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: 'ok' }] }))
      return
    }
    res.end(JSON.stringify({ id: 'c', object: 'chat.completion', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  module.setup(`http://127.0.0.1:${upstream.address().port}`)
  const app = new Koa()
  app.use(bodyParser({ jsonLimit: '10mb' }))
  for (const router of [module.chat, module.claude, module.models]) app.use(router.routes())
  proxy = createServer(app.callback())
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  endpoint = `http://127.0.0.1:${proxy.address().port}`
})
after(async () => {
  for (const server of [proxy, upstream]) { server?.closeAllConnections(); if (server) await new Promise(resolve => server.close(resolve)) }
  rmSync(output, { force: true })
  rmSync(userData, { recursive: true, force: true })
})

const post = (route, body) => fetch(endpoint + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
/** The body the upstream received for one request through the proxy. */
async function upstreamBody(route, body) {
  const before = received.length
  const response = await post(route, body)
  assert.equal(response.status, 200, await response.clone().text())
  await response.arrayBuffer()
  assert.equal(received.length, before + 1)
  return received.at(-1).body
}
const hi = [{ role: 'user', content: 'hi' }]

test('OpenAI path: max_tokens above the known output limit is lowered; nothing is added or raised', async () => {
  assert.equal((await upstreamBody('/v1/chat/completions', { model: 'gpt-capped', messages: hi, max_tokens: 10000 })).max_tokens, 4000)
  const both = await upstreamBody('/v1/chat/completions', { model: 'gpt-capped', messages: hi, max_completion_tokens: 9000, max_tokens: 3000 })
  assert.equal(both.max_completion_tokens, 4000)
  assert.equal(both.max_tokens, 3000)
  assert.equal('max_tokens' in await upstreamBody('/v1/chat/completions', { model: 'gpt-capped', messages: hi }), false)
  // Unknown to models.dev: unchanged.
  assert.equal((await upstreamBody('/v1/chat/completions', { model: 'gpt-unknown', messages: hi, max_tokens: 10000 })).max_tokens, 10000)
  // A custom address has no catalogue: a same-named model elsewhere does not cap it.
  assert.equal((await upstreamBody('/v1/chat/completions', { model: 'custom-model', messages: hi, max_tokens: 10000 })).max_tokens, 10000)
})

test('Anthropic conversion: default max_tokens is min(output limit, 32000), else 8192; larger values are capped', async () => {
  assert.equal((await upstreamBody('/v1/chat/completions', { model: 'claude-big', messages: hi })).max_tokens, 32000)
  assert.equal((await upstreamBody('/v1/chat/completions', { model: 'claude-small', messages: hi })).max_tokens, 4096)
  assert.equal((await upstreamBody('/v1/chat/completions', { model: 'claude-unknown', messages: hi })).max_tokens, 8192)
  assert.equal((await upstreamBody('/v1/chat/completions', { model: 'claude-small', messages: hi, max_tokens: 10000 })).max_tokens, 4096)
  assert.equal((await upstreamBody('/v1/chat/completions', { model: 'claude-big', messages: hi, max_tokens: 100000 })).max_tokens, 64000)
  assert.equal((await upstreamBody('/v1/chat/completions', { model: 'claude-small', messages: hi, max_tokens: 1000 })).max_tokens, 1000)
})

test('Anthropic native passthrough: only a max_tokens above the known limit changes', async () => {
  const sent = { model: 'claude-small', max_tokens: 100000, metadata: { user_id: 'u' }, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] }] }
  assert.deepEqual(await upstreamBody('/v1/messages', sent), { ...sent, max_tokens: 4096 })
  const within = { ...sent, max_tokens: 1000 }
  assert.deepEqual(await upstreamBody('/v1/messages', within), within)
  // Lowering would leave the thinking budget no room: the body goes as sent and the upstream decides.
  const thinking = { ...sent, thinking: { type: 'enabled', budget_tokens: 5000 } }
  assert.deepEqual(await upstreamBody('/v1/messages', thinking), thinking)
  const unknown = { ...sent, model: 'claude-unknown' }
  assert.deepEqual(await upstreamBody('/v1/messages', unknown), unknown)
})

test('/v1/models marks free models: :free ids, apiFreeModels and models.dev at 0, and only when every provider agrees', async () => {
  const response = await fetch(endpoint + '/v1/models')
  assert.equal(response.status, 200)
  assert.ok(refreshes >= 1, 'listing models starts a background catalogue refresh')
  const flags = Object.fromEntries((await response.json()).data.map(model => [model.id, model.free]))
  assert.equal(flags['vendor/model:free'], true)
  assert.equal(flags['zero-cost'], true)
  assert.equal(flags['cline-free/a'], true)
  for (const id of ['paid-model', 'cline-paid/b', 'gpt-capped', 'claude-big', 'custom-model']) assert.equal(flags[id], undefined, id)
  // Free on OpenRouter, unknown on the custom address that also serves it: not marked.
  assert.equal(flags['shared-free'], undefined)
})
