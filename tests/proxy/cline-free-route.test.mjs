// WP18 through the real public /v1/chat/completions route (middleware → route → dispatch → forwarder),
// with the Cline preset added by the real add flow and its address pointed at a mock Cline API.
// Only Electron, storage and management are isolated.
import test, { before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { mkdir, rm } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const output = path.resolve('tmp/qa/cline-free-route.mjs')
const PROXY_KEY = 'qa-cline-proxy-key'
const CLINE_KEY = 'clk-qa-route-0000'
const MODEL_A = 'cline-free/model-a'
const MODEL_B = 'cline-free/model-b'
const DAILY = `Daily free limit reached on model ${MODEL_A}. Try again in 23h 59m`
const NESTED_DAILY = `{"error":{"message":"usage limit reached: {\\"success\\":false,\\"error\\":\\"${DAILY}\\"}","type":"cline_error","code":429}}`
const CLINE_HEADERS = {
  'http-referer': 'https://cline.bot', 'x-title': 'Cline', 'x-is-multiroot': 'false',
  'x-client-type': 'cline-desktop', 'x-client-version': '3.5.54', 'user-agent': 'Cline/3.5.54',
}
const TOOL_CALL = { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }

let api, proxy, endpoint, upstream, base
let feedRequests = []
let chats = []
/** How the mock Cline API answers a completion: per model, or the default. */
let behaviour = {}
/** Wrap whole (non-streamed) replies as {success:true,data} like the real Cline API. */
let envelope = false
let added

before(async () => {
  await mkdir(path.dirname(output), { recursive: true })
  await build({
    stdin: { contents: `export { ProxyServer } from './src/main/proxy/server.ts';
      export { state } from './src/main/store/store';
      export { loadBalancer } from './src/main/proxy/loadbalancer.ts';
      export { addApiProvider } from './src/main/providers/apiProviders.ts';`, resolveDir: process.cwd() },
    outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external',
    plugins: [{ name: 'isolate-cline-proxy', setup(builder) {
      builder.onResolve({ filter: /(?:^electron$|\/store\/store(?:\.ts)?$|^\.\/routes\/management$)/ }, args => ({
        path: args.path === 'electron' ? 'electron' : args.path.endsWith('/management') ? 'management' : 'store', namespace: 'qa',
      }))
      builder.onLoad({ filter: /.*/, namespace: 'qa' }, args => ({ resolveDir: process.cwd(), contents: {
        electron: `export const app = {isPackaged:false,getVersion:()=> 'QA'}; export const net = {}; export const shell = {}; export const BrowserWindow = { getAllWindows:()=>[] };`,
        management: 'export default []',
        store: `import { DEFAULT_CONFIG } from './src/main/store/types.ts';
          export const state = { config:{...DEFAULT_CONFIG}, providers:[], accounts:[], logs:[] };
          export const storeManager = {
            getConfig:()=>state.config,getSessionConfig:()=>DEFAULT_CONFIG.sessionConfig,
            getProviders:()=>state.providers,getEffectiveModels:id=>(state.providers.find(p=>p.id===id)?.supportedModels||[]).map(id=>({displayName:id,actualModelId:id})),
            getAccountsByProviderId:id=>state.accounts.filter(a=>a.providerId===id),
            getAccountById:id=>state.accounts.find(a=>a.id===id),
            recordApiKeyUsage:()=>{},recordRequestInStats:()=>{},recordTokenUsage:()=>{},recordAccountUsage:()=>{},updateProvider:()=>null,
            addLog:(...args)=>{state.logs=[...state.logs,args]},
            addRequestLog:log=>({...log,id:'1'}),updateRequestLog:()=>{},
          };`,
      }[args.path] }))
    } }],
  })
  api = await import(pathToFileURL(output).href)

  upstream = http.createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    if (req.method === 'GET' && req.url === '/api/v1/ai/cline/recommended-models') {
      feedRequests = [...feedRequests, { headers: req.headers }]
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ clinePass: [{ id: 'cline-pass/paid', name: 'Paid' }], free: [{ id: MODEL_A, name: 'A' }, { id: MODEL_B, name: 'B' }] }))
      return
    }
    if (req.method !== 'POST' || req.url !== '/api/v1/chat/completions') { res.writeHead(404); res.end(); return }
    const body = JSON.parse(raw)
    chats = [...chats, { headers: req.headers, body }]
    const answer = (behaviour[body.model] || (() => ({ status: 200 })))(body)
    if (answer.status !== 200) {
      res.writeHead(answer.status, { 'Content-Type': 'application/json' })
      res.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body))
      return
    }
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const chunk = (delta, finish = null, extra = {}) => ({ id: 'c', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })
      for (const event of [
        chunk({ role: 'assistant', reasoning_content: 'thinking about it' }),
        chunk({ content: 'Reading the file.' }),
        chunk({ tool_calls: [{ index: 0, ...TOOL_CALL }] }),
        chunk({}, 'tool_calls', { usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 } }),
      ]) res.write(`data: ${JSON.stringify(event)}\n\n`)
      res.end('data: [DONE]\n\n')
      return
    }
    const completion = { id: 'c', object: 'chat.completion', created: 1, model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: `from ${body.model}`, reasoning_content: 'thought', tool_calls: [TOOL_CALL] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(envelope ? { success: true, data: completion } : completion))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${upstream.address().port}/api/v1`

  api.state.config = { ...api.state.config, enableApiKey: true, apiKeys: [{ id: 'qa', key: PROXY_KEY, enabled: true }],
    retryCount: 3, retryDelay: 0, loadBalanceStrategy: 'fill-first', modelMappings: {},
    ollamaRouting: { forceModel: false, model: '', providerId: '', autoSelectUrl: false } }
  // The real add flow, writing into the isolated store: feed, key check and provider creation.
  const store = {
    getProvider: id => api.state.providers.find(provider => provider.id === id),
    addProvider: provider => { api.state.providers = [...api.state.providers, provider] },
    updateProvider: (id, updates) => { api.state.providers = api.state.providers.map(provider => provider.id === id ? { ...provider, ...updates } : provider) },
    keys: id => api.state.accounts.filter(account => account.providerId === id).map(account => account.credentials.apiKey),
    addKey: (providerId, name, apiKey) => {
      const id = 'cline-account-' + (api.state.accounts.length + 1)
      api.state.accounts = [...api.state.accounts, { id, providerId, name, status: 'active', credentials: { apiKey } }]
      return id
    },
    otherModels: () => new Set(),
  }
  added = await api.addApiProvider({ presetId: 'cline', baseUrl: base, apiKey: CLINE_KEY }, store)

  proxy = http.createServer(new api.ProxyServer().app.callback())
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  endpoint = `http://127.0.0.1:${proxy.address().port}/v1/chat/completions`
})

beforeEach(() => {
  chats = []
  behaviour = {}
  envelope = false
  for (const account of api.state.accounts) api.loadBalancer.clearAccountFailure(account.id)
})

after(async () => {
  for (const server of [proxy, upstream]) if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
  await rm(output, { force: true })
})

const chat = (model, stream = false) => fetch(endpoint, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${PROXY_KEY}` },
  body: JSON.stringify({ model, stream, messages: [{ role: 'user', content: 'read a.txt' }],
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }] }),
})

const assertClineRequest = request => {
  assert.equal(request.headers.authorization, `Bearer ${CLINE_KEY}`)
  assert.equal(request.headers['x-api-key'], undefined)
  for (const [name, value] of Object.entries(CLINE_HEADERS)) assert.equal(request.headers[name], value, name)
}

test('the add flow reads the free feed without a key and checks the key with one minimal completion', () => {
  assert.deepEqual([added.providerId, added.models], ['api-cline', [MODEL_A, MODEL_B]])
  assert.equal(feedRequests.length, 1)
  assert.equal(feedRequests[0].headers.authorization, undefined)
  for (const [name, value] of Object.entries(CLINE_HEADERS)) assert.equal(feedRequests[0].headers[name], value, 'feed ' + name)
  const provider = api.state.providers.find(item => item.id === 'api-cline')
  assert.deepEqual([provider.apiFreeModels, provider.apiAuthHeader, provider.apiEndpoint], [[MODEL_A, MODEL_B], undefined, base])
  assert.equal(api.state.accounts.length, 1)
})

test('a non-streamed request reaches Cline with Bearer and every Cline header; tool calls and reasoning pass through', async () => {
  const response = await chat(MODEL_B)
  assert.equal(response.status, 200)
  const body = await response.json()
  const message = body.choices[0].message
  assert.equal(message.content, `from ${MODEL_B}`)
  assert.equal(message.reasoning_content, 'thought')
  assert.deepEqual(message.tool_calls, [TOOL_CALL])
  assert.equal(chats.length, 1)
  assertClineRequest(chats[0])
  assert.equal(chats[0].body.model, MODEL_B)
  assert.equal(chats[0].body.tools?.[0]?.function?.name, 'read_file')
})

test('a streamed request passes reasoning, content and tool call chunks through', async () => {
  const response = await chat(MODEL_B, true)
  assert.equal(response.status, 200)
  const text = await response.text()
  assert.match(text, /data: \[DONE\]/)
  const packets = text.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)))
  const deltas = packets.map(packet => packet.choices?.[0]?.delta || {})
  assert.equal(deltas.map(delta => delta.reasoning_content || '').join(''), 'thinking about it')
  assert.equal(deltas.map(delta => delta.content || '').join(''), 'Reading the file.')
  assert.deepEqual(deltas.flatMap(delta => delta.tool_calls || []).map(call => call.function?.name), ['read_file'])
  assert.equal(packets.find(packet => packet.choices?.[0]?.finish_reason)?.choices[0].finish_reason, 'tool_calls')
  assert.equal(chats.length, 1)
  assertClineRequest(chats[0])
  assert.equal(chats[0].body.stream, true)
})

test('model A hitting its daily free limit rests only model A; model B on the same key stays available', async () => {
  behaviour[MODEL_A] = () => ({ status: 429, body: NESTED_DAILY })
  const limited = await chat(MODEL_A)
  assert.equal(limited.status, 429)
  assert.match((await limited.json()).error.message, /Daily free limit reached on model/)
  assert.deepEqual(chats.map(request => request.body.model), [MODEL_A], 'one key: no other account to try')

  chats = []
  const skipped = await chat(MODEL_A)
  assert.equal(skipped.status, 503)
  const retryAfter = Number(skipped.headers.get('retry-after'))
  assert.ok(retryAfter > 23 * 3600 + 57 * 60 && retryAfter <= 23 * 3600 + 59 * 60, `Retry-After ${retryAfter}s is the reset Cline named`)
  assert.match((await skipped.json()).error.message, /cooling down/)
  assert.deepEqual(chats, [], 'model A is not asked again')

  const other = await chat(MODEL_B)
  assert.equal(other.status, 200)
  assert.equal((await other.json()).choices[0].message.content, `from ${MODEL_B}`)
  assert.deepEqual(chats.map(request => request.body.model), [MODEL_B])
  assertClineRequest(chats[0])

  // Model B's success does not lift model A's rest.
  chats = []
  assert.equal((await chat(MODEL_A, true)).status, 503)
  assert.deepEqual(chats, [])
})

// Cline wraps a whole (non-streamed) reply as {"success":true,"data":{…}} (yetone/magpie
// internal/gateway/cline_envelope.go); the forwarder's generic OpenAI path unwraps it for Cline (WP11).
// Retries are off so a regression fails fast instead of retrying the same key.
test('a non-streamed reply wrapped in Cline\'s {success, data} envelope reaches the client unwrapped', async () => {
  const config = api.state.config
  api.state.config = { ...config, retryCount: 0 }
  envelope = true
  try {
    const response = await chat(MODEL_B)
    assert.equal(response.status, 200)
    assert.equal((await response.json()).choices[0].message.content, `from ${MODEL_B}`)
    assert.equal(chats.length, 1)
  } finally { api.state.config = config }
})
