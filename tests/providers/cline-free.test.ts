import test from 'node:test'
import assert from 'node:assert/strict'
import axios from 'axios'
import { CLINE_CLIENT_HEADERS, apiPreset } from '../../src/shared/apiProviders.ts'
import {
  ApiKeyRejected, CLINE_CLIENT_VERSION, CLINE_FREE_FALLBACK, addApiProvider, checkApiKey, listApiModels, listClineFreeModels,
  refreshApiModels, updateApiProvider, verifyClineKey, withClientHeaders, type ApiProviderStore,
} from '../../src/main/providers/apiProviders.ts'
import { classifyFailure } from '../../src/main/proxy/failureClass.ts'
import type { Provider } from '../../src/main/store/types.ts'

const BASE = 'https://api.cline.bot/api/v1'
const DAILY = 'Daily free limit reached on model cline-free/a. Try again in 23h 59m'
const NESTED_DAILY = `{"error":{"message":"usage limit reached: {\\"success\\":false,\\"error\\":\\"${DAILY}\\"}","type":"cline_error","code":429}}`
const EXPECTED_HEADERS = {
  'HTTP-Referer': 'https://cline.bot', 'X-Title': 'Cline', 'X-IS-MULTIROOT': 'false',
  'X-CLIENT-TYPE': 'cline-desktop', 'X-CLIENT-VERSION': '3.5.54', 'User-Agent': 'Cline/3.5.54',
}
const FEED = { clinePass: [{ id: 'cline-pass/deepseek-v4-pro', name: 'Paid' }], free: [{ id: 'cline-free/a', name: 'A' }, { id: 'stealth/b', name: 'B' }] }

type Call = { url: string; config: any; body?: any }

/** A fake axios GET for the feed, recording every call. */
function feed(answer: () => { status: number; data: unknown }) {
  const calls: Call[] = []
  const get = async (url: string, config?: any) => { calls.push({ url, config }); return answer() as any }
  return { calls, get }
}
/** A fake axios POST for the key check, recording every call. */
function completions(answer: (body: any) => { status: number; data: unknown }) {
  const calls: Call[] = []
  const post = async (url: string, body?: any, config?: any) => { calls.push({ url, body, config }); return answer(body) as any }
  return { calls, post }
}

function memoryStore(initial: Provider[] = []) {
  const providers = new Map<string, Provider>(initial.map(provider => [provider.id, provider]))
  const keys = new Map<string, string[]>()
  const store: ApiProviderStore = {
    getProvider: id => providers.get(id),
    addProvider: provider => { providers.set(provider.id, provider) },
    updateProvider: (id, updates) => { providers.set(id, { ...providers.get(id)!, ...updates }) },
    keys: id => keys.get(id) || [],
    addKey: (id, _name, key) => { keys.set(id, [...(keys.get(id) || []), key]); return 'account-' + keys.get(id)!.length },
    otherModels: () => new Set(),
  }
  return { store, providers, keys }
}

const listWith = (get: (url: string, config?: any) => Promise<any>) =>
  (...args: Parameters<typeof listApiModels>) => listApiModels(args[0], args[1], args[2], get, args[4])

test('the Cline preset: free list, fixed client headers, fallback models, a note in both languages', () => {
  const preset = apiPreset('cline')!
  assert.equal(CLINE_CLIENT_VERSION, '3.5.54')
  assert.deepEqual([preset.kind, preset.protocol, preset.modelList, preset.keyPlaceholder], ['relay', 'openai', 'cline', 'Cline API Key'])
  assert.deepEqual(preset.clientHeaders, EXPECTED_HEADERS)
  assert.deepEqual({ ...CLINE_CLIENT_HEADERS }, EXPECTED_HEADERS)
  assert.deepEqual([...CLINE_FREE_FALLBACK], ['cline-free/deepseek-v4.1-flash', 'stealth/space-bunny-alpha', 'cline-free/mimo-v2.6-flash', 'cline-free/muse-spark-1.3-contributor'])
  assert.deepEqual(preset.regions, [{ id: 'global', label: 'api.cline.bot', baseUrl: BASE, keyUrl: 'https://app.cline.bot', staticModels: [...CLINE_FREE_FALLBACK] }])
  assert.match(preset.note!.zh, /Cline 账号 Key/)
  assert.match(preset.note!.en, /daily allowance/)
  // The preset's copies cannot change the shared constants.
  assert.notEqual(preset.clientHeaders, CLINE_CLIENT_HEADERS)
  assert.notEqual(preset.regions[0].staticModels, CLINE_FREE_FALLBACK)
  assert.ok(Object.isFrozen(CLINE_CLIENT_HEADERS) && Object.isFrozen(CLINE_FREE_FALLBACK))
})

test('the feed is read without a key, with the client headers, and only its free list is kept', async () => {
  const { calls, get } = feed(() => ({ status: 200, data: {
    ...FEED, free: [...FEED.free, { id: ' cline-free/a ' }, { id: 7 }, { id: 'x'.repeat(201) }, { id: 'has space' }, null, 'bare-string', { name: 'no id' }, { id: '' }],
  } }))
  assert.deepEqual(await listClineFreeModels(BASE + '/', get), ['cline-free/a', 'stealth/b'])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, BASE + '/ai/cline/recommended-models')
  assert.equal(calls[0].config.timeout, 8000)
  assert.deepEqual(calls[0].config.headers, { ...EXPECTED_HEADERS, Accept: 'application/json' })
  assert.equal(Object.keys(calls[0].config.headers).some(name => /authorization|api-key/i.test(name)), false, 'no key on the feed')

  const result = await listApiModels('cline', BASE, 'clk-secret', get)
  assert.deepEqual(result, { models: ['cline-free/a', 'stealth/b'], freeModels: ['cline-free/a', 'stealth/b'] })
  assert.equal(JSON.stringify(calls).includes('clk-secret'), false)
})

test('when the feed fails, is malformed or lists nothing, the built-in free list stands in', async () => {
  for (const answer of [
    () => ({ status: 503, data: { error: 'maintenance' } }),
    () => ({ status: 200, data: { clinePass: FEED.clinePass } }),
    () => ({ status: 200, data: { free: [] } }),
    () => ({ status: 200, data: '<html>' }),
  ]) {
    const { get } = feed(answer)
    const result = await listApiModels('cline', BASE, 'k', get)
    assert.deepEqual(result, { models: [...CLINE_FREE_FALLBACK], freeModels: [...CLINE_FREE_FALLBACK], staticList: true })
  }
  await assert.rejects(listClineFreeModels(BASE, feed(() => ({ status: 503, data: { error: 'maintenance' } })).get), /HTTP 503.*maintenance/)
  await assert.rejects(listClineFreeModels(BASE, feed(() => ({ status: 200, data: {} })).get), /invalid free model list/)
  const thrown = async () => { throw new Error('getaddrinfo ENOTFOUND api.cline.bot') }
  assert.equal((await listApiModels('cline', BASE, 'k', thrown)).staticList, true)
  // A region's static list wins over the built-in one.
  assert.deepEqual((await listApiModels('cline', BASE, 'k', thrown, { staticModels: ['only'] })).models, ['only'])
})

test('key check: one minimal completion; 401/403 reject the key, 2xx and the daily free limit prove it', async () => {
  const ok = completions(() => ({ status: 200, data: { choices: [{ message: { content: 'OK' } }] } }))
  await verifyClineKey(BASE, 'clk-1', 'cline-free/a', ok.post)
  assert.equal(ok.calls.length, 1)
  assert.equal(ok.calls[0].url, BASE + '/chat/completions')
  assert.deepEqual(ok.calls[0].body, { model: 'cline-free/a', messages: [{ role: 'user', content: 'Reply with OK.' }], max_tokens: 16, stream: false })
  assert.deepEqual(ok.calls[0].config.headers, { ...EXPECTED_HEADERS, 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer clk-1' })

  for (const status of [401, 403]) {
    await assert.rejects(verifyClineKey(BASE, 'clk-1', 'cline-free/a', completions(() => ({ status, data: { error: { message: 'bad key' } } })).post),
      error => error instanceof ApiKeyRejected && new RegExp(`HTTP ${status}.*bad key`).test(error.message))
  }
  // Cline wraps a whole reply as {success, data}. The key check posts to Cline directly, not through the
  // forwarder (which unwraps it for proxied requests), so it reads the envelope itself: a refusal inside
  // it is judged by its words, as the forwarder does (a daily free limit there becomes a 429).
  await verifyClineKey(BASE, 'clk-1', 'cline-free/a', completions(() => ({ status: 200, data: { success: true, data: { choices: [] } } })).post)
  await assert.rejects(verifyClineKey(BASE, 'clk-1', 'cline-free/a', completions(() => ({ status: 200, data: { success: false, error: 'Invalid API key' } })).post), ApiKeyRejected)
  await verifyClineKey(BASE, 'clk-1', 'cline-free/a', completions(() => ({ status: 200, data: { success: false, error: DAILY } })).post)

  // 429 daily free limit, as the plain message and nested in escaped JSON: the key works.
  await verifyClineKey(BASE, 'clk-1', 'cline-free/a', completions(() => ({ status: 429, data: { error: { message: DAILY } } })).post)
  await verifyClineKey(BASE, 'clk-1', 'cline-free/a', completions(() => ({ status: 429, data: NESTED_DAILY })).post)
  await verifyClineKey(BASE, 'clk-1', 'cline-free/a', completions(() => ({ status: 429, data: JSON.parse(NESTED_DAILY) })).post)
  // The same texts are what WP10 rests only that model for.
  const info = classifyFailure({ status: 429, error: NESTED_DAILY }, 0)
  assert.deepEqual([info.kind, info.scope, info.model], ['quota', 'model', 'cline-free/a'])

  // Any 429 comes after authentication: a rate limit also proves the key.
  await verifyClineKey(BASE, 'clk-1', 'cline-free/a', completions(() => ({ status: 429, data: { error: { message: 'Too many requests, slow down' } } })).post)

  // Anything else is an error that carries Cline's reason, not a rejected key.
  for (const [status, data, pattern] of [
    [500, { error: 'upstream exploded' }, /HTTP 500.*upstream exploded/],
    [200, { success: false, error: 'Insufficient balance' }, /HTTP 200.*Insufficient balance/],
  ] as const) {
    await assert.rejects(verifyClineKey(BASE, 'clk-1', 'cline-free/a', completions(() => ({ status, data })).post),
      error => !(error instanceof ApiKeyRejected) && pattern.test((error as Error).message) && /Cline/.test((error as Error).message))
  }
  const unreachable = async () => { throw new Error('connect ECONNREFUSED') }
  await assert.rejects(verifyClineKey(BASE, 'clk-1', 'cline-free/a', unreachable), /Could not reach Cline.*ECONNREFUSED/)
  await assert.rejects(verifyClineKey(BASE, ' ', 'cline-free/a', ok.post), /valid API key/)
  await assert.rejects(verifyClineKey(BASE, 'clk-1', '', ok.post), /No Cline free model/)
})

test('key check: a gone model (404 or "model not found") moves to the next free model, at most 3', async () => {
  const gone = completions(body => body.model === 'm4'
    ? { status: 200, data: { choices: [] } }
    : body.model === 'm2' ? { status: 400, data: { error: { message: 'The model `m2` does not exist' } } } : { status: 404, data: { error: { message: 'not found' } } })
  await assert.rejects(verifyClineKey(BASE, 'clk-1', ['m1', 'm2', 'm3', 'm4'], gone.post),
    error => !(error instanceof ApiKeyRejected) && /None of the Cline free models.*m3 \(HTTP 404\)/.test((error as Error).message))
  assert.deepEqual(gone.calls.map(call => call.body.model), ['m1', 'm2', 'm3'], 'at most three models are asked')

  const second = completions(body => body.model === 'm1' ? { status: 404, data: 'model not found' } : { status: 429, data: { error: { message: 'rate limited' } } })
  await verifyClineKey(BASE, 'clk-1', ['m1', 'm2'], second.post)
  assert.deepEqual(second.calls.map(call => call.body.model), ['m1', 'm2'])
  // A refusal on a later model is still a refusal; nothing after it is asked.
  const refused = completions(body => body.model === 'm1' ? { status: 404, data: '' } : { status: 401, data: { error: 'Unauthorized' } })
  await assert.rejects(verifyClineKey(BASE, 'clk-1', ['m1', 'm2', 'm3'], refused.post), ApiKeyRejected)
  assert.equal(refused.calls.length, 2)

  // The add flow passes the whole free list: the first model is gone, the second proves the key.
  const { store, keys } = memoryStore()
  const flow = completions(body => body.model === 'cline-free/a' ? { status: 404, data: { error: { message: 'model not found' } } } : { status: 200, data: { choices: [] } })
  await addApiProvider({ presetId: 'cline', apiKey: 'clk-gone' }, store, listWith(feed(() => ({ status: 200, data: FEED })).get), flow.post)
  assert.deepEqual(flow.calls.map(call => call.body.model), ['cline-free/a', 'stealth/b'])
  assert.deepEqual(keys.get('api-cline'), ['clk-gone'])
})

test('settings edits keep the client headers: a user header of the same name gives way', () => {
  const saved: Provider = {
    id: 'api-cline', name: 'Cline 免费模型', type: 'custom', authType: 'token', apiEndpoint: BASE, chatPath: '/chat/completions',
    headers: { ...EXPECTED_HEADERS, 'X-Old': '1' }, enabled: true, createdAt: 0, updatedAt: 0,
    upstreamKind: 'api', apiPreset: 'cline', apiProtocol: 'openai', apiRegion: 'global',
  }
  const { store, providers } = memoryStore([saved])
  const result = updateApiProvider({ providerId: 'api-cline', headers: { 'user-agent': 'mine', 'X-Mine': '2' } }, store)
  assert.deepEqual(result.headers, { 'X-Mine': '2', ...EXPECTED_HEADERS })
  assert.deepEqual(providers.get('api-cline')!.headers, { 'X-Mine': '2', ...EXPECTED_HEADERS })
  // Clearing every header still leaves the client identity.
  updateApiProvider({ providerId: 'api-cline', headers: {} }, store)
  assert.deepEqual(providers.get('api-cline')!.headers, EXPECTED_HEADERS)
  // Presets without client headers are replaced exactly as before.
  const openrouter: Provider = { ...saved, id: 'api-openrouter', apiPreset: 'openrouter', apiEndpoint: 'https://openrouter.ai/api/v1', headers: { A: '1' } }
  providers.set('api-openrouter', openrouter)
  assert.deepEqual(updateApiProvider({ providerId: 'api-openrouter', headers: { B: '2' } }, store).headers, { B: '2' })
})

test('the other auth header is learned only from a 2xx; a 404 there keeps Bearer and tries the next address', async () => {
  // Bearer refused, x-api-key 404 at the first address; the next address lists with Bearer.
  const seen: string[] = []
  const request = async (url: string, config: any) => {
    const mode = config.headers.Authorization ? 'bearer' : 'x-api-key'
    seen.push(`${mode} ${url}`)
    if (url === 'https://gw.example/v1/models') return (mode === 'bearer' ? { status: 401, data: { error: 'unauthorized' } } : { status: 404, data: '' }) as any
    return { status: 200, data: { data: [{ id: 'm1' }] } } as any
  }
  assert.deepEqual(await listApiModels('openai', 'https://gw.example/v1', 'k', request), { models: ['m1'], authHeader: 'bearer' })
  assert.deepEqual(seen, ['bearer https://gw.example/v1/models', 'x-api-key https://gw.example/v1/models', 'bearer https://gw.example/models'])

  // Bearer refused and the other header 404 everywhere: the key is reported as rejected, not "no list".
  const nowhere = async (_url: string, config: any) => (config.headers.Authorization ? { status: 401, data: { error: 'unauthorized' } } : { status: 404, data: '' }) as any
  await assert.rejects(listApiModels('openai', 'https://gw.example/v1', 'k', nowhere), ApiKeyRejected)
  await assert.rejects(listApiModels('openai', 'https://gw.example/v1', 'k', nowhere, { staticModels: ['s'] }), ApiKeyRejected)

  // The other header answered with an error other than a refusal: Bearer is kept and the refusal stands.
  const broken = async (_url: string, config: any) => (config.headers.Authorization ? { status: 403, data: { error: 'forbidden' } } : { status: 500, data: 'boom' }) as any
  await assert.rejects(listApiModels('openai', 'https://gw.example/v1', 'k', broken), ApiKeyRejected)

  // Only a 2xx teaches x-api-key.
  const xKey = async (_url: string, config: any) => (config.headers['x-api-key'] ? { status: 200, data: { data: [{ id: 'm1' }] } } : { status: 401, data: { error: 'unauthorized' } }) as any
  assert.equal((await listApiModels('openai', 'https://gw.example/v1', 'k', xKey)).authHeader, 'x-api-key')
})

test('adding a Cline key: feed without key, one check with the first free model, client headers and free models saved', async () => {
  const { store, providers, keys } = memoryStore()
  const { calls: feedCalls, get } = feed(() => ({ status: 200, data: FEED }))
  const check = completions(() => ({ status: 200, data: { choices: [{ message: { content: 'OK' } }] } }))
  const result = await addApiProvider({ presetId: 'cline', apiKey: 'clk-first-1234', headers: { 'user-agent': 'mine', 'X-Trace': 'on' } }, store, listWith(get), check.post)
  assert.deepEqual([result.providerId, result.addedKey, result.models], ['api-cline', false, ['cline-free/a', 'stealth/b']])
  assert.equal(feedCalls.length, 1)
  assert.equal(check.calls.length, 1, 'exactly one completion spent on the check')
  assert.equal(check.calls[0].body.model, 'cline-free/a')
  const provider = providers.get('api-cline')!
  // Client headers win over a user header of the same name (any case); the user's others are kept.
  assert.deepEqual(provider.headers, { 'X-Trace': 'on', ...EXPECTED_HEADERS })
  assert.deepEqual(provider.supportedModels, ['cline-free/a', 'stealth/b'])
  assert.deepEqual(provider.apiFreeModels, ['cline-free/a', 'stealth/b'])
  assert.deepEqual([provider.status, provider.apiRegion, provider.apiAuthHeader, provider.apiEndpoint, provider.chatPath, provider.name],
    ['online', 'global', undefined, BASE, '/chat/completions', 'Cline Free Models'])
  assert.deepEqual(keys.get('api-cline'), ['clk-first-1234'])

  // A second key joins the provider; it is checked too, and the client headers are written again.
  providers.set('api-cline', { ...provider, headers: { ...provider.headers, 'X-CLIENT-VERSION': '3.0.0' }, apiFreeModels: ['cline-free/retired'] })
  await addApiProvider({ presetId: 'cline', apiKey: 'clk-second' }, store, listWith(get), check.post)
  assert.equal(check.calls.length, 2)
  assert.equal(providers.get('api-cline')!.headers['X-CLIENT-VERSION'], '3.5.54')
  assert.equal(providers.get('api-cline')!.headers['X-Trace'], 'on')
  // The feed answered: its list replaces the saved one, so a model it no longer offers free drops out.
  assert.deepEqual(providers.get('api-cline')!.apiFreeModels, ['cline-free/a', 'stealth/b'])
  // The same custom headers (any case) still join; different ones are refused before any request.
  await addApiProvider({ presetId: 'cline', apiKey: 'clk-third', headers: { 'x-trace': 'on' } }, store, listWith(get), check.post)
  await assert.rejects(addApiProvider({ presetId: 'cline', apiKey: 'clk-fourth', headers: { 'X-Trace': 'off' } }, store, listWith(get), check.post), /provider settings/)
  await assert.rejects(addApiProvider({ presetId: 'cline', apiKey: 'clk-first-1234' }, store, listWith(get), check.post), /already been added/)
  assert.equal(check.calls.length, 3, 'refused adds spend nothing')
  assert.deepEqual(keys.get('api-cline'), ['clk-first-1234', 'clk-second', 'clk-third'])
})

test('a rejected key saves nothing; the daily free limit still adds the key; a fallback list is marked unknown', async () => {
  const { store, providers, keys } = memoryStore()
  const { get } = feed(() => ({ status: 200, data: FEED }))
  await assert.rejects(addApiProvider({ presetId: 'cline', apiKey: 'clk-bad' }, store, listWith(get), completions(() => ({ status: 401, data: { error: 'Unauthorized' } })).post), ApiKeyRejected)
  assert.equal(providers.size, 0)
  assert.equal(keys.size, 0)

  const offline = feed(() => ({ status: 502, data: 'bad gateway' }))
  const limited = completions(() => ({ status: 429, data: NESTED_DAILY }))
  const result = await addApiProvider({ presetId: 'cline', apiKey: 'clk-good' }, store, listWith(offline.get), limited.post)
  assert.deepEqual(result.models, [...CLINE_FREE_FALLBACK])
  assert.equal(limited.calls[0].body.model, CLINE_FREE_FALLBACK[0])
  const provider = providers.get('api-cline')!
  assert.equal(provider.status, 'unknown')
  assert.deepEqual(provider.apiFreeModels, [...CLINE_FREE_FALLBACK])
})

test('refreshing Cline models spends no completion, rewrites the client headers and replaces the free list', async () => {
  const saved: Provider = {
    id: 'api-cline', name: 'Cline 免费模型', type: 'custom', authType: 'token', apiEndpoint: BASE, chatPath: '/chat/completions',
    headers: { 'X-CLIENT-VERSION': '3.0.0', 'user-agent': 'Cline/3.0.0', 'X-Mine': '1' }, enabled: true, createdAt: 0, updatedAt: 0,
    upstreamKind: 'api', apiPreset: 'cline', apiProtocol: 'openai', apiRegion: 'global', supportedModels: ['cline-free/old'], apiFreeModels: ['cline-free/old'],
  }
  const { store, providers, keys } = memoryStore([saved])
  keys.set('api-cline', ['clk-1'])
  const { calls, get } = feed(() => ({ status: 200, data: FEED }))
  const posted: unknown[] = []
  const original = axios.post
  ;(axios as any).post = async (...args: unknown[]) => { posted.push(args); throw new Error('no completion may be sent on refresh') }
  try {
    assert.deepEqual(await refreshApiModels('api-cline', store, listWith(get)), ['cline-free/a', 'stealth/b'])
  } finally { (axios as any).post = original }
  assert.deepEqual(posted, [])
  assert.equal(calls.length, 1)
  const provider = providers.get('api-cline')!
  assert.deepEqual(provider.headers, { 'X-Mine': '1', ...EXPECTED_HEADERS })
  assert.deepEqual(provider.apiFreeModels, ['cline-free/a', 'stealth/b'])
  assert.deepEqual(provider.supportedModels, ['cline-free/a', 'stealth/b'])
  assert.equal(provider.status, 'online')
  assert.equal(saved.headers['X-CLIENT-VERSION'], '3.0.0', 'the saved object is not mutated')
})

test('an unreadable Cline feed keeps the saved free list, on refresh and on a second key', async () => {
  const saved: Provider = {
    id: 'api-cline', name: 'Cline Free Models', type: 'custom', authType: 'token', apiEndpoint: BASE, chatPath: '/chat/completions',
    headers: {}, enabled: true, createdAt: 0, updatedAt: 0, status: 'online',
    upstreamKind: 'api', apiPreset: 'cline', apiProtocol: 'openai', apiRegion: 'global', supportedModels: ['cline-free/kept'], apiFreeModels: ['cline-free/kept'],
  }
  const { store, providers, keys } = memoryStore([saved])
  keys.set('api-cline', ['clk-1'])
  const offline = feed(() => ({ status: 502, data: 'bad gateway' }))
  const warn = test.mock.method(console, 'warn', () => {})
  try {
    await refreshApiModels('api-cline', store, listWith(offline.get))
    // Neither cleared nor widened to the built-in fallback.
    assert.deepEqual(providers.get('api-cline')!.apiFreeModels, ['cline-free/kept'])
    await addApiProvider({ presetId: 'cline', apiKey: 'clk-2' }, store, listWith(offline.get), completions(() => ({ status: 200, data: { choices: [{ message: { content: 'OK' } }] } })).post)
    assert.deepEqual(providers.get('api-cline')!.apiFreeModels, ['cline-free/kept'])
  } finally { warn.mock.restore() }
  assert.deepEqual(saved.apiFreeModels, ['cline-free/kept'], 'the saved object is not mutated')
})

test('re-validating a Cline account sends nothing upstream; other presets keep their checks and headers', async () => {
  const provider = { apiPreset: 'cline', apiEndpoint: BASE } as Provider
  const original = { get: axios.get, post: axios.post }
  const sent: string[] = []
  ;(axios as any).get = async (url: string) => { sent.push(url); throw new Error('unexpected request') }
  ;(axios as any).post = async (url: string) => { sent.push(url); throw new Error('unexpected request') }
  try {
    assert.deepEqual(await checkApiKey(provider, 'clk-1'), { valid: true })
    assert.equal((await checkApiKey(provider, '')).valid, false)
  } finally { Object.assign(axios, original) }
  assert.deepEqual(sent, [])

  // Presets without client headers are untouched by the merge.
  assert.deepEqual(withClientHeaders({ A: '1' }, undefined), { A: '1' })
  const own = { 'x-title': 'mine', B: '2' }
  const merged = withClientHeaders(own, { 'X-Title': 'Cline' })
  assert.deepEqual(merged, { B: '2', 'X-Title': 'Cline' })
  assert.deepEqual(own, { 'x-title': 'mine', B: '2' })
})
