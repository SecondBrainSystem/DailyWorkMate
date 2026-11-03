// WP14 usage split through the real proxy (ProxyServer middleware → route → dispatch → forwarder)
// against mock OpenAI and Anthropic upstreams. Checks what the request log and the token statistics
// receive on /v1/chat/completions, /v1/messages, /api/chat and /v1/responses, streaming and not.
import test, { before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { mkdir, rm } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'

const output = path.resolve('tmp/qa/usage-split-routes.mjs')
let api, proxy, base, upstream, upstreamUrl

// OpenAI usage: 100 prompt tokens of which 30 cached, 20 completion tokens of which 5 reasoning.
const OPENAI_USAGE = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 30 }, completion_tokens_details: { reasoning_tokens: 5 } }
const OPENAI_SPLIT = { input: 70, output: 20, cacheRead: 30, cacheWrite: 0, reasoning: 5, total: 120 }
// Anthropic stream: input and cache in message_start, output in message_delta.
const ANTHROPIC_STREAM = [
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-x","content":[],"stop_reason":null,"usage":{"input_tokens":12,"output_tokens":1,"cache_read_input_tokens":8,"cache_creation_input_tokens":4}}}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}\n\n',
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":20}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
].join('')
const ANTHROPIC_SPLIT = { input: 12, output: 20, cacheRead: 8, cacheWrite: 4, reasoning: 0, total: 44 }

before(async () => {
  await mkdir(path.dirname(output), { recursive: true })
  await build({
    stdin: { contents: `export { ProxyServer } from './src/main/proxy/server.ts';
      export { state } from './src/main/store/store';
      export { loadBalancer } from './src/main/proxy/loadbalancer.ts';
      export { sessionAffinity } from './src/main/proxy/sessionAffinity.ts';
      export { groupStates } from './src/main/proxy/routingGroups.ts';
      export { KiloFreeModelCatalogue } from './src/main/inference/kiloModels.ts';
      export { OpenCodeFreeModelCatalogue } from './src/main/companion/opencodeModels.ts';`, resolveDir: process.cwd() },
    outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external',
    plugins: [{ name: 'isolate-usage-proxy', setup(builder) {
      builder.onResolve({ filter: /(?:^electron$|\/store\/store(?:\.ts)?$|^\.\/routes\/management$)/ }, args => ({
        path: args.path === 'electron' ? 'electron' : args.path.endsWith('/management') ? 'management' : 'store', namespace: 'qa',
      }))
      builder.onLoad({ filter: /.*/, namespace: 'qa' }, args => ({ resolveDir: process.cwd(), contents: {
        electron: `export const app = {isPackaged:false,getVersion:()=> 'QA',getPath:()=>'.'}; export const net = {}; export const shell = {}; export const BrowserWindow = { getAllWindows:()=>[] };`,
        management: 'export default []',
        store: `import { DEFAULT_CONFIG } from './src/main/store/types.ts';
          export const state = { config:{...DEFAULT_CONFIG}, providers:[], accounts:[], logs:[], requestLogs:[], tokens:[] };
          export const storeManager = {
            getConfig:()=>state.config,getSessionConfig:()=>DEFAULT_CONFIG.sessionConfig,
            getProviders:()=>state.providers,getEffectiveModels:id=>(state.providers.find(p=>p.id===id)?.supportedModels||[]).map(id=>({displayName:id,actualModelId:id})),
            getAccountsByProviderId:id=>state.accounts.filter(a=>a.providerId===id),
            getAccountById:id=>state.accounts.find(a=>a.id===id),
            recordApiKeyUsage:()=>{},recordRequestInStats:()=>{},recordAccountUsage:()=>{},updateProvider:()=>null,
            recordTokenUsage:(model,total)=>{state.tokens=[...state.tokens,{model,total}]},
            addLog:(...args)=>{state.logs=[...state.logs,args]},
            addRequestLog:log=>{const entry={...log,id:String(state.requestLogs.length)};state.requestLogs=[...state.requestLogs,entry];return entry},
            updateRequestLog:(id,updates)=>{state.requestLogs=state.requestLogs.map(entry=>entry.id===id?{...entry,...updates}:entry);return true},
          };`,
      }[args.path] }))
    } }],
  })
  api = await import(pathToFileURL(output).href)
  for (const catalogue of [api.KiloFreeModelCatalogue, api.OpenCodeFreeModelCatalogue]) {
    test.mock.method(catalogue.prototype, 'get', async () => ({ models: [], stale: false, updatedAt: 1000 }))
  }

  upstream = http.createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    if (req.url === '/v1/messages') {
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        // Split inside message_start so the tracker cannot depend on chunk boundaries.
        res.write(ANTHROPIC_STREAM.slice(0, 90))
        setTimeout(() => res.end(ANTHROPIC_STREAM.slice(90)), 10)
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: body.model, stop_reason: 'end_turn', stop_sequence: null,
        content: [{ type: 'text', text: 'Hi' }], usage: { input_tokens: 12, output_tokens: 20, cache_read_input_tokens: 8, cache_creation_input_tokens: 4 } }))
      return
    }
    if (req.headers.authorization === 'Bearer DOWN') {
      res.writeHead(429, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'You have reached your usage limit for this plan.' } }))
      return
    }
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const events = [
        { id: 'c', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: { content: 'Hi' }, finish_reason: null }] },
        { id: 'c', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        { id: 'c', object: 'chat.completion.chunk', model: body.model, choices: [], usage: OPENAI_USAGE },
      ]
      for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`)
      res.end('data: [DONE]\n\n')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ id: 'c', object: 'chat.completion', model: body.model, usage: OPENAI_USAGE,
      choices: [{ index: 0, message: { role: 'assistant', content: 'Hi' }, finish_reason: 'stop' }] }))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  upstreamUrl = `http://127.0.0.1:${upstream.address().port}`

  proxy = http.createServer(new api.ProxyServer().app.callback())
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${proxy.address().port}`
})

beforeEach(() => {
  api.state.config = { ...api.state.config, enableApiKey: false, apiKeys: [], retryCount: 0, retryDelay: 0, modelMappings: {},
    routingGroups: [{ id: 'mix', name: 'Mix', members: ['m-down', 'm-ok'], strategy: 'order', enabled: true }],
    ollamaRouting: { forceModel: false, model: '', providerId: '', autoSelectUrl: false } }
  const provider = (id, models, fields) => ({ id, name: 'Provider ' + id, type: 'custom', upstreamKind: 'api', enabled: true, headers: {},
    supportedModels: models, modelMappings: Object.fromEntries(models.map(model => [model, model])), ...fields })
  api.state.providers = [
    provider('PD', ['m-down'], { apiEndpoint: upstreamUrl + '/v1', chatPath: '/chat/completions', apiProtocol: 'openai' }),
    provider('PO', ['m-ok'], { apiEndpoint: upstreamUrl + '/v1', chatPath: '/chat/completions', apiProtocol: 'openai' }),
    provider('PA', ['claude-x'], { apiEndpoint: upstreamUrl, chatPath: '/v1/messages', apiPreset: 'anthropic', apiProtocol: 'anthropic' }),
  ]
  api.state.accounts = [['DOWN', 'PD'], ['OK', 'PO'], ['ANT', 'PA']].map(([id, providerId]) => ({ id, providerId, name: id, status: 'active', credentials: { apiKey: id } }))
  for (const id of ['DOWN', 'OK', 'ANT']) api.loadBalancer.clearAccountCooldowns(id)
  api.sessionAffinity.clear()
  api.groupStates.reset()
  api.state.requestLogs = []
  api.state.tokens = []
})

after(async () => {
  for (const server of [proxy, upstream]) if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
  await rm(output, { force: true })
})

const post = (url, body) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
/** The fallback log is written on the response's 'finish' event, just after the client has the body. */
async function lastLog() {
  for (let attempt = 0; attempt < 50 && !api.state.requestLogs.length; attempt += 1) await delay(10)
  return api.state.requestLogs.at(-1)
}
const messages = [{ role: 'user', content: 'hello' }]

for (const stream of [false, true]) {
  test(`/v1/chat/completions through a routing group logs the split and the serving member (stream: ${stream})`, async () => {
    const response = await post('/v1/chat/completions', { model: 'group/mix', stream, messages, ...(stream ? { stream_options: { include_usage: true } } : {}) })
    assert.equal(response.status, 200)
    await response.text()
    const log = await lastLog()
    assert.equal(log.servedModel, 'm-ok')
    assert.deepEqual(log.usage, OPENAI_SPLIT)
    // Statistics keep their shape; only the total is recorded (non-stream: by dispatch, under the member).
    assert.equal(api.state.tokens.at(-1).total, 120)
  })

  test(`/v1/messages native passthrough logs Anthropic usage with cache (stream: ${stream})`, async () => {
    const response = await post('/v1/messages', { model: 'claude-x', max_tokens: 64, stream, messages })
    assert.equal(response.status, 200)
    const text = await response.text()
    if (stream) assert.equal(text, ANTHROPIC_STREAM, 'native stream relayed unchanged')
    const log = await lastLog()
    assert.equal(log.url, '/v1/messages')
    assert.equal(log.servedModel, 'claude-x')
    assert.deepEqual(log.usage, ANTHROPIC_SPLIT)
    // Previously the stream counted the largest single event (13); now every part counts once.
    assert.deepEqual(api.state.tokens.at(-1), { model: 'claude-x', total: 44 })
  })

  test(`OpenAI inbound to a Claude API upstream with prompt caching keeps cache read and write (stream: ${stream})`, async () => {
    const response = await post('/v1/chat/completions', { model: 'claude-x', stream, messages, ...(stream ? { stream_options: { include_usage: true } } : {}) })
    assert.equal(response.status, 200)
    const text = await response.text()
    // The client sees OpenAI usage: prompt_tokens includes cached input, cache reads in cached_tokens.
    if (stream) assert.match(text, /"prompt_tokens":24,"completion_tokens":20,"total_tokens":44,"prompt_tokens_details":\{"cached_tokens":8,"cache_write_tokens":4\}/)
    else assert.deepEqual(JSON.parse(text).usage, { prompt_tokens: 24, completion_tokens: 20, total_tokens: 44, prompt_tokens_details: { cached_tokens: 8, cache_write_tokens: 4 } })
    const log = await lastLog()
    assert.equal(log.url, '/v1/chat/completions')
    assert.deepEqual(log.usage, ANTHROPIC_SPLIT)
    assert.equal(api.state.tokens.at(-1).total, 44)
  })

  test(`/v1/messages converted through a routing group keeps the OpenAI split (stream: ${stream})`, async () => {
    const response = await post('/v1/messages', { model: 'group/mix', max_tokens: 64, stream, messages })
    assert.equal(response.status, 200)
    await response.text()
    const log = await lastLog()
    assert.equal(log.servedModel, 'm-ok')
    assert.deepEqual(log.usage, OPENAI_SPLIT)
  })

  test(`/api/chat (Ollama) through a routing group logs usage and the serving member (stream: ${stream})`, async () => {
    const response = await post('/api/chat', { model: 'group/mix', stream, messages })
    assert.equal(response.status, 200)
    await response.text()
    const log = await lastLog()
    assert.equal(log.url, '/api/chat')
    assert.equal(log.servedModel, 'm-ok')
    assert.deepEqual(log.usage, OPENAI_SPLIT)
    // Statistics keep their shape; only the total is recorded (non-stream: by dispatch, under the member).
    assert.equal(api.state.tokens.at(-1).total, 120)
  })

  test(`/v1/responses logs the split read from the relayed Chat SSE (stream: ${stream})`, async () => {
    const response = await post('/v1/responses', { model: 'm-ok', stream, input: 'hello' })
    assert.equal(response.status, 200)
    const text = await response.text()
    if (stream) assert.match(text, /response\.completed/)
    const log = await lastLog()
    assert.equal(log.url, '/v1/responses')
    assert.equal(log.servedModel, 'm-ok')
    assert.deepEqual(log.usage, OPENAI_SPLIT)
  })
}

test('a plain model on an account logs servedModel as the routed model', async () => {
  const response = await post('/v1/chat/completions', { model: 'm-ok', messages })
  await response.text()
  assert.equal((await lastLog()).servedModel, 'm-ok')
})

test('a Responses request rejected before dispatch logs its input text', async () => {
  const response = await post('/v1/responses', { model: 'm-ok', previous_response_id: 'resp_old',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first part' }, { type: 'input_text', text: 'second' }] }] })
  assert.equal(response.status, 400)
  await response.text()
  const log = await lastLog()
  assert.equal(log.url, '/v1/responses')
  assert.equal(log.userInput, 'first part second')
  assert.equal(log.usage, undefined)
})
