// WP10 through the real public /v1/chat/completions route (middleware → route → dispatch → forwarder),
// with two mock OpenAI-compatible upstream accounts. Only Electron, storage and management are isolated.
import test, { before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { mkdir, rm } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const output = path.resolve('tmp/qa/reliability-failover.mjs')
let api, proxy, endpoint, upstream, upstreamUrl
let requests = []
/** Per account id: how the mock upstream answers. */
let behaviour = {}
const KEY = 'qa-reliability-key'

before(async () => {
  await mkdir(path.dirname(output), { recursive: true })
  await build({
    stdin: { contents: `export { ProxyServer } from './src/main/proxy/server.ts';
      export { state } from './src/main/store/store';
      export { loadBalancer } from './src/main/proxy/loadbalancer.ts';`, resolveDir: process.cwd() },
    outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external',
    plugins: [{ name: 'isolate-reliability-proxy', setup(builder) {
      builder.onResolve({ filter: /(?:^electron$|\/store\/store(?:\.ts)?$|^\.\/routes\/management$)/ }, args => ({
        path: args.path === 'electron' ? 'electron' : args.path.endsWith('/management') ? 'management' : 'store', namespace: 'qa',
      }))
      builder.onLoad({ filter: /.*/, namespace: 'qa' }, args => ({ resolveDir: process.cwd(), contents: {
        electron: `export const app = {isPackaged:false,getVersion:()=> 'QA'}; export const net = {}; export const shell = {}; export const BrowserWindow = { getAllWindows:()=>[] };`,
        management: 'export default []',
        store: `import { DEFAULT_CONFIG } from './src/main/store/types.ts';
          export const state = { config:{...DEFAULT_CONFIG}, providers:[], accounts:[], logs:[], requestLogs:[] };
          export const storeManager = {
            getConfig:()=>state.config,getSessionConfig:()=>DEFAULT_CONFIG.sessionConfig,
            getProviders:()=>state.providers,getEffectiveModels:id=>(state.providers.find(p=>p.id===id)?.supportedModels||[]).map(id=>({displayName:id,actualModelId:id})),
            getAccountsByProviderId:id=>state.accounts.filter(a=>a.providerId===id),
            getAccountById:id=>state.accounts.find(a=>a.id===id),
            recordApiKeyUsage:()=>{},recordRequestInStats:()=>{},recordTokenUsage:()=>{},recordAccountUsage:()=>{},updateProvider:()=>null,
            addLog:(...args)=>{state.logs=[...state.logs,args]},
            addRequestLog:log=>{state.requestLogs=[...state.requestLogs,log];return {...log,id:'1'}},updateRequestLog:()=>{},
          };`,
      }[args.path] }))
    } }],
  })
  api = await import(pathToFileURL(output).href)

  upstream = http.createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const account = String(req.headers.authorization || '').replace('Bearer ', '')
    const body = JSON.parse(raw)
    requests = [...requests, { account, model: body.model, stream: body.stream === true }]
    const answer = (behaviour[account] || (() => ({ status: 200 })))(body)
    if (answer.status !== 200) {
      res.writeHead(answer.status, { 'Content-Type': 'application/json', ...(answer.headers || {}) })
      res.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body))
      return
    }
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const event of answer.events || [
        { id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: `from ${account}` }, finish_reason: null }] },
        { id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        '[DONE]',
      ]) res.write(`data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`)
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ id: 'c', object: 'chat.completion', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: `from ${account}` }, finish_reason: 'stop' }] }))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  upstreamUrl = `http://127.0.0.1:${upstream.address().port}/v1`

  proxy = http.createServer(new api.ProxyServer().app.callback())
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  endpoint = `http://127.0.0.1:${proxy.address().port}/v1/chat/completions`
})

beforeEach(() => {
  requests = []
  behaviour = {}
  api.state.config = { ...api.state.config, enableApiKey: true, apiKeys: [{ id: 'qa', key: KEY, enabled: true }],
    retryCount: 3, retryDelay: 0, loadBalanceStrategy: 'fill-first', modelMappings: {},
    ollamaRouting: { forceModel: false, model: '', providerId: '', autoSelectUrl: false } }
  api.state.providers = ['A', 'B'].map(id => ({ id, name: 'Provider ' + id, type: 'custom', upstreamKind: 'api', enabled: true,
    apiEndpoint: upstreamUrl, chatPath: '/chat/completions', headers: {}, supportedModels: ['model', 'other-model'] }))
  api.state.accounts = ['A', 'B'].map(id => ({ id, providerId: id, name: id, status: 'active', credentials: { apiKey: id } }))
  for (const id of ['A', 'B']) api.loadBalancer.clearAccountFailure(id)
  api.loadBalancer.resetRoundRobinIndex()
})

after(async () => {
  for (const server of [proxy, upstream]) if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
  await rm(output, { force: true })
})

// Each request is its own conversation: session affinity (WP12) keys a session-less request by its
// first user message, and these tests are about account failover, not about staying on one account.
let conversation = 0
const chat = (model = 'model', stream = false) => fetch(endpoint, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
  body: JSON.stringify({ model, stream, messages: [{ role: 'user', content: `hello ${++conversation}` }] }),
})

test('the request log keeps the request ID and every attempt; app log entries share the ID; the cooldown is visible', async () => {
  api.state.requestLogs = []
  api.state.logs = []
  behaviour.A = () => ({ status: 429, body: { error: { message: 'You have reached your usage limit for this plan. 额度已用完' } } })
  assert.equal((await chat()).status, 200)
  const [log] = api.state.requestLogs
  assert.match(log.requestId, /^chatcmpl-/)
  assert.deepEqual(log.attempts.map(({ accountId, providerName, success, status, failureKind, model }) => ({ accountId, providerName, success, status, failureKind, model })), [
    { accountId: 'A', providerName: 'Provider A', success: false, status: 429, failureKind: 'quota', model: 'model' },
    { accountId: 'B', providerName: 'Provider B', success: true, status: 200, failureKind: undefined, model: 'model' },
  ])
  assert.match(log.attempts[0].error, /usage limit/)
  assert.ok(log.attempts.every(attempt => Number.isInteger(attempt.durationMs) && attempt.durationMs >= 0))
  const failover = api.state.logs.find(([, message]) => message === 'Account failed; trying another account for the same model')
  assert.equal(failover?.[2].requestId, log.requestId, 'the app log entry of the failover carries the same request ID')
  // accounts:health reads this snapshot: A rests hard with the reason and the upstream's text.
  const rest = api.loadBalancer.healthSnapshot().find(entry => entry.accountId === 'A')
  assert.equal(rest?.hard, true)
  assert.equal(rest?.kind, 'quota')
  assert.ok(rest.until > Date.now())
  assert.match(rest.message, /usage limit/)
  assert.equal(api.loadBalancer.healthSnapshot().some(entry => entry.accountId === 'B'), false)
  api.loadBalancer.clearAccountCooldowns('A')
  assert.equal(api.loadBalancer.healthSnapshot().some(entry => entry.accountId === 'A'), false)
})

test('a 429 quota on account A moves this request to B, and the next request skips A', async () => {
  behaviour.A = () => ({ status: 429, body: { error: { message: 'You have reached your usage limit for this plan. 额度已用完' } } })
  const first = await chat()
  assert.equal(first.status, 200)
  assert.equal((await first.json()).choices[0].message.content, 'from B')
  assert.deepEqual(requests.map(r => r.account), ['A', 'B'])
  requests = []
  const second = await chat()
  assert.equal(second.status, 200)
  assert.deepEqual(requests.map(r => r.account), ['B'], 'A is resting hard')
})

test('Cline daily free limit rests only that model on the account', async () => {
  const message = 'Daily free limit reached on model model. Try again in 23h 59m'
  behaviour.A = body => body.model === 'model'
    ? { status: 429, body: `{"error":{"message":"usage limit reached: {\\"success\\":false,\\"error\\":\\"${message}\\"}","type":"cline_error","code":429}}` }
    : { status: 200 }
  assert.equal((await chat()).status, 200)
  assert.deepEqual(requests.map(r => r.account), ['A', 'B'])
  requests = []
  assert.equal((await chat()).status, 200)
  assert.deepEqual(requests.map(r => r.account), ['B'], 'the limited model skips A')
  requests = []
  assert.equal((await chat('other-model')).status, 200)
  assert.deepEqual(requests.map(r => r.account), ['A'], 'A still serves its other models')
})

test('a stream that reports an error before its first output switches accounts', async () => {
  behaviour.A = () => ({ status: 200, events: [{ error: { message: 'upstream overloaded, 服务繁忙' } }, '[DONE]'] })
  const response = await chat('model', true)
  assert.equal(response.status, 200)
  const text = await response.text()
  assert.match(text, /from B/)
  assert.doesNotMatch(text, /overloaded/)
  assert.deepEqual(requests.map(r => r.account), ['A', 'B'])
})

test('a stream that completes without output fails over without counting against the account', async () => {
  behaviour.A = () => ({ status: 200, events: [{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }, '[DONE]'] })
  for (let round = 0; round < 4; round += 1) {
    requests = []
    const response = await chat('model', true)
    assert.match(await response.text(), /from B/)
    assert.deepEqual(requests.map(r => r.account), ['A', 'B'], 'A stays preferred: round ' + round)
  }
})

test('context overflow is reported as "prompt is too long" without retrying', async () => {
  behaviour.A = () => ({ status: 400, body: { error: { message: "This model's maximum context length is 8192 tokens" } } })
  const response = await chat()
  assert.equal(response.status, 400)
  const body = await response.json()
  assert.match(body.error.message, /^prompt is too long: .*maximum context length/)
  assert.deepEqual(requests.map(r => r.account), ['A'])

  behaviour.A = () => ({ status: 200, events: [{ error: { message: 'prompt is too long: 300000 tokens > 200000 maximum' } }, '[DONE]'] })
  requests = []
  const streamed = await chat('model', true)
  assert.equal(streamed.status, 400)
  assert.match((await streamed.json()).error.message, /^prompt is too long/)
  assert.deepEqual(requests.map(r => r.account), ['A'])
})

test('when every account rests hard the proxy answers 503 with Retry-After', async () => {
  behaviour.A = () => ({ status: 401, body: { error: { message: 'Invalid API key' } } })
  behaviour.B = () => ({ status: 402, body: { error: { message: 'Insufficient balance' } } })
  const first = await chat()
  assert.equal(first.status, 402)
  await first.text()
  assert.deepEqual(requests.map(r => r.account), ['A', 'B'])
  requests = []
  const second = await chat()
  assert.equal(second.status, 503)
  const retryAfter = Number(second.headers.get('retry-after'))
  assert.ok(retryAfter > 9 * 60 && retryAfter <= 10 * 60, `Retry-After ${retryAfter}s is the auth rest (10 min)`)
  assert.match((await second.json()).error.message, /cooling down/)
  assert.deepEqual(requests, [], 'no upstream is asked while every account rests')
})

test('a moderation block ("Content Exists Risk") is returned as is: no other account, no rest', async () => {
  behaviour.A = () => ({ status: 400, body: { error: { message: 'Content Exists Risk', type: 'invalid_request_error' } } })
  const first = await chat()
  assert.equal(first.status, 400)
  assert.match((await first.json()).error.message, /Content Exists Risk/)
  assert.deepEqual(requests.map(r => r.account), ['A'], 'B is not asked')
  behaviour.A = () => ({ status: 200 })
  requests = []
  const second = await chat()
  assert.equal(second.status, 200)
  assert.deepEqual(requests.map(r => r.account), ['A'], 'A does not rest')
})

test('built-in web provider streams are relayed without first-output buffering', async () => {
  // Built-in ids no dedicated web adapter claims, so the generic path reaches the mock upstream: only
  // the dispatch-level buffering decision is under test.
  api.state.providers = api.state.providers.map(provider => ({ ...provider, id: `qa-web-${provider.id}`, type: 'builtin' }))
  api.state.accounts = api.state.accounts.map(account => ({ ...account, providerId: `qa-web-${account.providerId}` }))
  behaviour.A = () => ({ status: 200, events: [{ error: { message: 'upstream overloaded, 服务繁忙' } }, '[DONE]'] })
  const response = await chat('model', true)
  assert.equal(response.status, 200)
  const text = await response.text()
  assert.match(text, /overloaded/, 'the stream reached the client as it came')
  assert.doesNotMatch(text, /from B/)
  assert.deepEqual(requests.map(r => r.account), ['A'], 'no failover: the stream was not held back')
})
