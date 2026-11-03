// WP12 routing groups and session affinity. Ordering and validation are unit tested; group
// failover, affinity and the catalogs go through the real public routes (middleware → route →
// dispatch → forwarder) against mock OpenAI-compatible upstream accounts.
import test, { before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { mkdir, rm } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { orderMembers, nextGroupState, GroupStates, EMPTY_GROUP_STATE } from '../../src/main/proxy/routingGroups.ts'
import { validateRoutingGroups, readRoutingGroups } from '../../src/shared/routingGroups.ts'

const group = (fields = {}) => ({ id: 'g', name: 'G', members: ['a', 'b', 'c'], strategy: 'order', enabled: true, ...fields })

test('order keeps the listed order; rotate starts one member later per request', () => {
  assert.deepEqual(orderMembers(group()), ['a', 'b', 'c'])
  const rotate = group({ strategy: 'rotate' })
  const states = new GroupStates()
  assert.deepEqual([1, 2, 3, 4].map(() => states.take(rotate)), [
    ['a', 'b', 'c'], ['b', 'c', 'a'], ['c', 'a', 'b'], ['a', 'b', 'c'],
  ])
  // Changing the members starts the rotation over.
  assert.deepEqual(states.take({ ...rotate, members: ['x', 'y'] }), ['x', 'y'])
})

test('weighted uses smooth weighted round-robin and lists the rest by weight', () => {
  const weighted = group({ strategy: 'weighted', weights: [5, 1, 1] })
  let state = EMPTY_GROUP_STATE
  const firsts = []
  for (let i = 0; i < 7; i += 1) {
    const order = orderMembers(weighted, state)
    assert.equal(new Set(order).size, 3, 'every member is still tried')
    firsts.push(order[0])
    state = nextGroupState(weighted, state)
  }
  // nginx smooth WRR for 5:1:1 spreads the light members instead of bunching them.
  assert.deepEqual(firsts, ['a', 'a', 'b', 'a', 'c', 'a', 'a'])
  assert.deepEqual(orderMembers(group({ strategy: 'weighted', weights: [1, 3, 2] })), ['b', 'c', 'a'])
  assert.equal(EMPTY_GROUP_STATE.counter, 0, 'ordering never changes a state in place')
})

test('validation rejects nesting, bad ids, duplicates and bad weights with bilingual messages', () => {
  assert.deepEqual(validateRoutingGroups([{ ...group(), id: ' ok-1 ', members: [' a ', 'kilo-free/x'] }])[0].members, ['a', 'kilo-free/x'])
  for (const [input, pattern] of [
    [[group({ members: ['a', 'group/other'] })], /不能包含其他路由组.*cannot contain another routing group/],
    [[group({ id: 'Bad Id' })], /ID.*must be 1-40 lowercase/],
    [[group(), group()], /重复.*used twice/],
    [[group({ members: ['a', 'a'] })], /lists a member twice/],
    [[group({ members: [] })], /needs 1-20 members/],
    [[group({ strategy: 'weighted', weights: [1, 0, 1] })], /integer weight/],
    [[group({ strategy: 'random' })], /invalid strategy/],
    [[group({ enabled: 'yes' })], /enabled flag/],
    ['nope', /must be a list/],
  ]) assert.throws(() => validateRoutingGroups(input), pattern)
  const stored = readRoutingGroups([group(), { id: 'broken' }, group()])
  assert.deepEqual(stored.groups.map(entry => entry.id), ['g'])
  assert.equal(stored.invalid.length, 2, 'invalid and duplicate stored groups are reported, not used')
})

// ---- Through the real proxy routes ----

const output = path.resolve('tmp/qa/routing-groups.mjs')
let api, proxy, base, upstream, upstreamUrl
let requests = []
let behaviour = {}
const KEY = 'qa-routing-groups-key'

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
    plugins: [{ name: 'isolate-routing-groups-proxy', setup(builder) {
      builder.onResolve({ filter: /(?:^electron$|\/store\/store(?:\.ts)?$|^\.\/routes\/management$)/ }, args => ({
        path: args.path === 'electron' ? 'electron' : args.path.endsWith('/management') ? 'management' : 'store', namespace: 'qa',
      }))
      builder.onLoad({ filter: /.*/, namespace: 'qa' }, args => ({ resolveDir: process.cwd(), contents: {
        electron: `export const app = {isPackaged:false,getVersion:()=> 'QA',getPath:()=>'.'}; export const net = {}; export const shell = {}; export const BrowserWindow = { getAllWindows:()=>[] };`,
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
  for (const catalogue of [api.KiloFreeModelCatalogue, api.OpenCodeFreeModelCatalogue]) {
    test.mock.method(catalogue.prototype, 'get', async () => ({ models: [], stale: false, updatedAt: 1000 }))
  }

  upstream = http.createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    // Ollama nodes are served under /<node id>/ with the native chat protocol.
    const node = /^\/(N\d)\//.exec(req.url)?.[1]
    if (node) {
      requests = [...requests, { account: node, model: body.model }]
      const content = `from ${node}`
      res.writeHead(200, { 'Content-Type': body.stream ? 'application/x-ndjson' : 'application/json' })
      res.end(JSON.stringify({ message: { content }, done: true }) + (body.stream ? '\n' : ''))
      return
    }
    const account = String(req.headers.authorization || '').replace('Bearer ', '')
    requests = [...requests, { account, model: body.model }]
    const answer = await (behaviour[account] || (() => ({ status: 200 })))(body)
    if (answer.status !== 200) {
      res.writeHead(answer.status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(answer.body))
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
  base = `http://127.0.0.1:${proxy.address().port}`
})

const GROUPS = [
  { id: 'coding', name: 'Coding', members: ['m1', 'm2'], strategy: 'order', enabled: true },
  { id: 'off', name: 'Off', members: ['m1'], strategy: 'order', enabled: false },
]

beforeEach(() => {
  requests = []
  behaviour = {}
  api.state.config = { ...api.state.config, enableApiKey: true, apiKeys: [{ id: 'qa', key: KEY, enabled: true }],
    retryCount: 3, retryDelay: 0, loadBalanceStrategy: 'round-robin', modelMappings: {}, routingGroups: GROUPS,
    ollamaRouting: { forceModel: false, model: '', providerId: '', autoSelectUrl: false } }
  // Provider P1 serves m1 with account A; provider P2 serves m2 with accounts B and C.
  api.state.providers = [['P1', ['m1']], ['P2', ['m2']]].map(([id, models]) => ({ id, name: 'Provider ' + id, type: 'custom', upstreamKind: 'api', enabled: true,
    apiEndpoint: upstreamUrl, chatPath: '/chat/completions', headers: {}, supportedModels: models }))
  api.state.accounts = [['A', 'P1'], ['B', 'P2'], ['C', 'P2']].map(([id, providerId]) => ({ id, providerId, name: id, status: 'active', credentials: { apiKey: id } }))
  for (const id of ['A', 'B', 'C']) api.loadBalancer.clearAccountCooldowns(id)
  api.loadBalancer.resetRoundRobinIndex()
  api.sessionAffinity.clear()
  api.groupStates.reset()
})

after(async () => {
  for (const server of [proxy, upstream]) if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
  await rm(output, { force: true })
})

const QUOTA = () => ({ status: 429, body: { error: { message: 'You have reached your usage limit for this plan.' } } })
const chat = ({ model = 'group/coding', stream = false, messages = [{ role: 'user', content: 'hello' }], headers = {} } = {}) => fetch(base + '/v1/chat/completions', {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}`, ...headers },
  body: JSON.stringify({ model, stream, messages }),
})
const content = async response => (await response.json()).choices[0].message.content

test('a 429 on member 1 moves the request to member 2', async () => {
  behaviour.A = QUOTA
  const response = await chat()
  assert.equal(response.status, 200)
  assert.match(await content(response), /from [BC]/)
  assert.deepEqual(requests.map(r => r.model), ['m1', 'm2'])
  assert.ok(api.state.logs.some(([level, message]) => level === 'warn' && /member m1 failed; trying m2/.test(message)))
})

test('session affinity keeps later turns on member 2 and the same account', async () => {
  behaviour.A = QUOTA
  const first = await chat({ messages: [{ role: 'user', content: 'Refactor the parser' }] })
  const account = (await content(first)).replace('from ', '')
  assert.deepEqual(requests.map(r => r.model), ['m1', 'm2'])
  // Member 1 has recovered, but the conversation stays where it was answered.
  api.loadBalancer.clearAccountCooldowns('A')
  behaviour.A = undefined
  for (let turn = 0; turn < 3; turn += 1) {
    requests = []
    const next = await chat({ messages: [
      { role: 'user', content: 'Refactor the parser' }, { role: 'assistant', content: 'done' }, { role: 'user', content: `turn ${turn}` },
    ] })
    assert.equal(await content(next), `from ${account}`, 'same account on turn ' + turn)
    assert.deepEqual(requests, [{ account, model: 'm2' }])
  }
  // Another conversation starts from the group's first member again.
  requests = []
  assert.equal(await content(await chat({ messages: [{ role: 'user', content: 'Something else' }] })), 'from A')
})

test('affinity applies to plain models and session headers on every upstream', async () => {
  const headers = { 'x-session-id': 'conv-42' }
  const first = await content(await chat({ model: 'm2', headers }))
  for (let turn = 0; turn < 3; turn += 1) {
    assert.equal(await content(await chat({ model: 'm2', headers, messages: [{ role: 'user', content: `different text ${turn}` }] })), first)
  }
  // A different session balances to the other account.
  const other = await content(await chat({ model: 'm2', headers: { 'x-session-id': 'conv-43' } }))
  assert.notEqual(other, first)
  // When the remembered account fails, the session moves and stays on the new account.
  behaviour[first.replace('from ', '')] = QUOTA
  const moved = await content(await chat({ model: 'm2', headers }))
  assert.equal(moved, other)
  behaviour = {}
  api.loadBalancer.clearAccountCooldowns(first.replace('from ', ''))
  assert.equal(await content(await chat({ model: 'm2', headers })), moved)
})

test('a failure no other model can fix is returned without trying the next member', async () => {
  behaviour.A = () => ({ status: 400, body: { error: { message: "This model's maximum context length is 8192 tokens" } } })
  const response = await chat()
  assert.equal(response.status, 400)
  assert.match((await response.json()).error.message, /^prompt is too long/)
  assert.deepEqual(requests.map(r => r.model), ['m1'])
})

test('a stream that fails before its first output switches members without leaking the error', async () => {
  behaviour.A = () => ({ status: 200, events: [{ error: { message: 'upstream overloaded, 服务繁忙' } }, '[DONE]'] })
  const response = await chat({ stream: true })
  assert.equal(response.status, 200)
  const text = await response.text()
  assert.match(text, /from [BC]/)
  assert.doesNotMatch(text, /overloaded/)
  assert.deepEqual(requests.map(r => r.model), ['m1', 'm2'])
})

test('when every member fails the last error names the group and the members tried', async () => {
  behaviour = { A: QUOTA, B: QUOTA, C: QUOTA }
  const response = await chat()
  assert.equal(response.status, 429)
  assert.match((await response.json()).error.message, /^group\/coding → m2: .*\(2 members attempted\)/)
  requests = []
  const resting = await chat()
  assert.equal(resting.status, 503, 'every member resting hard')
  assert.ok(Number(resting.headers.get('retry-after')) > 0)
  assert.deepEqual(requests, [])
})

test('disabled or unknown groups are refused; the global forced model may be a group', async () => {
  for (const model of ['group/off', 'group/missing']) {
    const response = await chat({ model })
    assert.equal(response.status, 404)
    assert.match((await response.json()).error.message, /路由组.*Routing group/)
  }
  assert.deepEqual(requests, [])
  api.state.config = { ...api.state.config, ollamaRouting: { forceModel: true, model: 'group/coding', providerId: '', autoSelectUrl: false } }
  behaviour.A = QUOTA
  const forced = await chat({ model: 'whatever-the-client-sent' })
  assert.equal(forced.status, 200)
  assert.deepEqual(requests.map(r => r.model), ['m1', 'm2'])
})

test('/v1/models and /api/tags list enabled groups only', async () => {
  const auth = { Authorization: `Bearer ${KEY}` }
  const models = (await (await fetch(base + '/v1/models', { headers: auth })).json()).data
  const listed = models.filter(model => model.id.startsWith('group/'))
  assert.deepEqual(listed.map(model => [model.id, model.owned_by]), [['group/coding', 'Routing Group']])
  assert.ok(models.some(model => model.id === 'm1'))
  const tags = (await (await fetch(base + '/api/tags', { headers: auth })).json()).models.map(model => model.name)
  assert.ok(tags.includes('group/coding'))
  assert.ok(!tags.includes('group/off'))
  const one = await fetch(base + '/v1/models/group%2Fcoding', { headers: auth })
  assert.equal(one.status, 200)
  assert.equal((await one.json()).owned_by, 'Routing Group')
  assert.equal((await fetch(base + '/v1/models/group%2Foff', { headers: auth })).status, 404)
})

test('E3: an account resting hard is selected again right after its cooldowns are cleared', async () => {
  behaviour.A = () => ({ status: 401, body: { error: { message: 'Invalid API key' } } })
  assert.equal((await chat({ model: 'm1' })).status, 401)
  requests = []
  assert.equal((await chat({ model: 'm1', messages: [{ role: 'user', content: 'still resting' }] })).status, 503)
  assert.deepEqual(requests, [], 'A rests hard after the credential error')
  // What accounts:update with new credentials, accounts:validate success and re-enabling call.
  behaviour = {}
  api.loadBalancer.clearAccountCooldowns('A')
  const fixed = await chat({ model: 'm1', messages: [{ role: 'user', content: 'after the fix' }] })
  assert.equal(fixed.status, 200)
  assert.deepEqual(requests.map(r => r.account), ['A'])
})

test('configuration backups carry routing groups; invalid groups are skipped; old backups still import', async () => {
  const { configurationBackup, readConfigurationBackup, readConfigurationBackupWithReport } = await import('../../src/shared/configBackup.ts')
  const groups = [
    { id: 'coding', name: 'Coding', members: ['m1', 'kilo-free/x'], strategy: 'weighted', weights: [3, 1], enabled: true },
    { id: 'off', name: 'Off', members: ['m2'], strategy: 'rotate', enabled: false },
  ]
  const backup = configurationBackup({ theme: 'dark', apiKeys: [{ key: 'secret' }], routingGroups: groups })
  assert.deepEqual(backup, { theme: 'dark', routingGroups: groups })
  assert.deepEqual(readConfigurationBackup(JSON.parse(JSON.stringify({ config: backup }))), { theme: 'dark', routingGroups: groups }, 'round trip')

  const mixed = readConfigurationBackupWithReport({ config: { theme: 'light', routingGroups: [
    groups[0], { ...groups[1], members: ['group/coding'] }, { id: 'Bad Id' }, groups[0],
  ] } })
  assert.deepEqual(mixed.config, { theme: 'light', routingGroups: [groups[0]] })
  assert.equal(mixed.invalidRoutingGroups.length, 3, 'nested, malformed and duplicate groups are reported')
  assert.match(mixed.invalidRoutingGroups.join('\n'), /cannot contain another routing group/)

  const malformed = readConfigurationBackupWithReport({ config: { theme: 'light', routingGroups: 'nope' } })
  assert.deepEqual(malformed.config, { theme: 'light' }, 'a malformed field never wipes the configured groups')
  assert.deepEqual(malformed.invalidRoutingGroups, ['routingGroups'])

  assert.deepEqual(readConfigurationBackup({ config: { theme: 'light', retryCount: 2 } }), { theme: 'light', retryCount: 2 }, 'backups without routing groups import as before')
  assert.deepEqual(readConfigurationBackup({ settings: JSON.stringify({ state: { config: { theme: 'dark' } } }) }), { theme: 'dark' })
})

// ---- Review fixes (WP12 follow-up) ----

const ollamaNode = (id, models) => ({
  id, name: 'Node ' + id, type: 'custom', upstreamKind: 'ollama', enabled: true, status: 'online', createdAt: 1,
  apiEndpoint: `${upstreamUrl.replace(/\/v1$/, '')}/${id}/`, headers: {}, supportedModels: models,
  ollamaModels: Object.fromEntries(models.map(model => [model, { endpoint: 'ollama_chat', vision: 'unknown' }])),
})

test('route original model to Ollama: group members stay on Ollama and on the fixed node', async () => {
  // N1 has both members, the fixed node N2 only m2; the API providers P1/P2 also serve them.
  api.state.providers = [...api.state.providers, ollamaNode('N1', ['m1', 'm2']), ollamaNode('N2', ['m2'])]
  api.state.accounts = [...api.state.accounts, ...['N1', 'N2'].map(id => ({ id, providerId: id, name: id, status: 'active', credentials: { authType: 'none' } }))]
  api.state.config = { ...api.state.config, ollamaRouting: { forceModel: false, routeOriginalModel: true, model: '', providerId: 'N2', autoSelectUrl: false } }
  const response = await chat()
  assert.equal(response.status, 200)
  assert.equal(await content(response), 'from N2')
  // m1 is not on the fixed node, so the group moves to m2 there; no API provider and no other node is used.
  assert.deepEqual(requests, [{ account: 'N2', model: 'm2' }])

  // With automatic node selection the members are still held to Ollama.
  requests = []
  api.state.config = { ...api.state.config, ollamaRouting: { forceModel: false, routeOriginalModel: true, model: '', providerId: '', autoSelectUrl: true } }
  assert.equal(await content(await chat({ messages: [{ role: 'user', content: 'auto node' }] })), 'from N1')
  assert.deepEqual(requests, [{ account: 'N1', model: 'm1' }])

  // Without a node and without automatic selection, the routing error is returned, not an API provider.
  requests = []
  api.state.config = { ...api.state.config, ollamaRouting: { forceModel: false, routeOriginalModel: true, model: '', providerId: '', autoSelectUrl: false } }
  const refused = await chat({ messages: [{ role: 'user', content: 'no node' }] })
  assert.equal(refused.status, 503)
  assert.deepEqual(requests, [])

  // An explicit model selection (AI Chat) is never rerouted, also for groups.
  requests = []
  const explicit = await chat({ messages: [{ role: 'user', content: 'explicit' }], headers: { 'X-DailyWorkMate-Model-Selection': 'explicit' } })
  assert.equal(explicit.status, 200)
  assert.deepEqual(requests, [{ account: 'A', model: 'm1' }])
})

test('affinity-pinned requests do not advance the weighted strategy (3:1)', async () => {
  api.state.config = { ...api.state.config, routingGroups: [{ id: 'mix', name: 'Mix', members: ['m1', 'm2'], strategy: 'weighted', weights: [3, 1], enabled: true }] }
  const firstModel = async options => {
    requests = []
    const response = await chat({ model: 'group/mix', ...options })
    assert.equal(response.status, 200)
    await response.text()
    return requests[0].model
  }
  // One session is placed on m1, then pinned there for many turns.
  assert.equal(await firstModel({ headers: { 'x-session-id': 'pinned' } }), 'm1')
  for (let turn = 0; turn < 5; turn += 1) assert.equal(await firstModel({ headers: { 'x-session-id': 'pinned' } }), 'm1')
  // New sessions continue the smooth 3:1 sequence (m1 m1 m2 m1 | m1 m1 m2 m1) after the one placed request.
  const placed = []
  for (let index = 0; index < 7; index += 1) placed.push(await firstModel({ headers: { 'x-session-id': `new-${index}` } }))
  assert.deepEqual(placed, ['m1', 'm2', 'm1', 'm1', 'm1', 'm2', 'm1'])
})

test('a success that started before a concurrent hard failure keeps that cooldown', async () => {
  // Request 1 is slow and succeeds; request 2 starts later on the same account and gets a 402.
  let release
  const held = new Promise(resolve => { release = resolve })
  behaviour.A = async body => {
    if (JSON.stringify(body.messages).includes('slow')) { await held; return { status: 200 } }
    return { status: 402, body: { error: { message: 'Insufficient balance' } } }
  }
  const slow = chat({ model: 'm1', messages: [{ role: 'user', content: 'slow' }] })
  while (!requests.length) await new Promise(resolve => setTimeout(resolve, 5))
  await new Promise(resolve => setTimeout(resolve, 5))
  const failed = await chat({ model: 'm1', messages: [{ role: 'user', content: 'fast' }] })
  assert.equal(failed.status, 402)
  release()
  assert.equal((await slow).status, 200)
  // The 30 minute balance rest set while request 1 was running survives request 1's success.
  assert.equal(api.loadBalancer.health.isHardResting('A', 'm1'), true)
  requests = []
  assert.equal((await chat({ model: 'm1', messages: [{ role: 'user', content: 'after' }] })).status, 503)
  assert.deepEqual(requests, [])
})

test('Codex session_id header keeps a /v1/responses conversation on its account', async () => {
  // Every Codex session in one workspace starts with the same environment_context message.
  const responses = (session, text) => fetch(base + '/v1/responses', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}`, session_id: session },
    body: JSON.stringify({ model: 'm2', prompt_cache_key: session, input: [
      { role: 'user', content: [{ type: 'input_text', text: '<environment_context><cwd>/repo</cwd></environment_context>' }] },
      { role: 'user', content: [{ type: 'input_text', text }] },
    ] }),
  })
  const accountOf = async response => {
    assert.equal(response.status, 200)
    await response.text()
    return requests.at(-1).account
  }
  const sessionA = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b'
  const first = await accountOf(await responses(sessionA, 'one'))
  const second = await accountOf(await responses('0199a1b2-c3d4-7e5f-8a9b-ffffffffffff', 'two'))
  assert.notEqual(second, first, 'two Codex sessions with the same first message are balanced, not bound together')
  for (let turn = 0; turn < 3; turn += 1) {
    assert.equal(await accountOf(await responses(sessionA, `turn ${turn}`)), first)
  }
})

test('peek shows the next order without advancing rotate or weighted state', () => {
  const states = new GroupStates()
  const rotate = group({ strategy: 'rotate' })
  assert.deepEqual(states.peek(rotate), ['a', 'b', 'c'])
  assert.deepEqual(states.peek(rotate), ['a', 'b', 'c'])
  assert.deepEqual(states.take(rotate), ['a', 'b', 'c'])
  assert.deepEqual(states.peek(rotate), ['b', 'c', 'a'])
  assert.deepEqual(states.take(rotate), ['b', 'c', 'a'])
  const weighted = group({ id: 'w', strategy: 'weighted', weights: [1, 3, 1] })
  for (let i = 0; i < 3; i += 1) assert.deepEqual(states.peek(weighted), ['b', 'a', 'c'])
  assert.deepEqual(states.take(weighted), ['b', 'a', 'c'])
})
