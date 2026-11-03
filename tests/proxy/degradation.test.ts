// WP11 learned degradation (and E2: x-api-key auth) on the generic OpenAI path of API providers.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import Koa from 'koa'
import bodyParser from 'koa-bodyparser'
import {
  applyDegradations, DEGRADATION_MAX_ENTRIES, DEGRADATION_TTL_MS, DegradationMemory, detectDegradation,
  MAX_DEGRADATION_RETRIES, OPTIONAL_FIELDS, refusalText, type Degradation,
} from '../../src/main/proxy/degradation.ts'

const base = { model: 'm', messages: [{ role: 'user', content: 'hi' }] }
const detect = (message: string, body: Record<string, unknown>, status = 400) => detectDegradation(status, message, { ...base, ...body })

// --- Recognition -----------------------------------------------------------------------------

test('each listed refusal wording drops the field it names', () => {
  const cases: Array<[string, string, Record<string, unknown>]> = [
    ['Unrecognized request argument supplied: seed', 'seed', { seed: 1 }],
    ["Unsupported parameter: 'seed' is not supported with this model.", 'seed', { seed: 1 }],
    ["'logit_bias' is not supported", 'logit_bias', { logit_bias: { 1: 2 } }],
    ['property "n" is unsupported', 'n', { n: 2 }],
    ['unknown field `seed`, expected one of `model`, `messages`', 'seed', { seed: 1 }],
    ['Invalid parameter: response_format', 'response_format', { response_format: { type: 'json_object' } }],
    ['不支持的参数：presence_penalty', 'presence_penalty', { presence_penalty: 0.5 }],
    ['不支持参数 frequency_penalty', 'frequency_penalty', { frequency_penalty: 0.5 }],
    ['参数 top_p 不支持', 'top_p', { top_p: 0.9 }],
    // pydantic extra_forbidden: FastAPI JSON, vLLM's Python repr, pydantic v2 str(), and prose
    [JSON.stringify({ detail: [{ type: 'extra_forbidden', loc: ['body', 'user'], msg: 'Extra inputs are not permitted', input: 'u' }] }), 'user', { user: 'u' }],
    ["[{'type': 'extra_forbidden', 'loc': ('body', 'stream_options'), 'msg': 'Extra inputs are not permitted', 'input': {'include_usage': True}}]", 'stream_options', { stream_options: { include_usage: true } }],
    ['1 validation error for ChatCompletionRequest\nparallel_tool_calls\n  Extra inputs are not permitted [type=extra_forbidden, input_value=True, input_type=bool]', 'parallel_tool_calls', { parallel_tool_calls: true }],
    ["Extra inputs are not permitted: 'web_search_options'", 'web_search_options', { web_search_options: {} }],
    ['Unsupported parameter: stop', 'stop', { stop: ['\n'] }],
    ['Unrecognized request argument supplied: temperature', 'temperature', { temperature: 0.2 }],
  ]
  for (const [message, field, body] of cases) {
    assert.deepEqual(detect(message, body), { kind: 'drop_field', field }, message)
  }
  // 422 is a refusal too
  assert.deepEqual(detect('Unrecognized request argument supplied: seed', { seed: 1 }, 422), { kind: 'drop_field', field: 'seed' })
})

test('a refusal of max_completion_tokens renames it, a forced tool_choice is unforced, a named limit caps max_tokens', () => {
  assert.deepEqual(detect("Unsupported parameter: 'max_completion_tokens'", { max_completion_tokens: 2048 }),
    { kind: 'rename_field', from: 'max_completion_tokens', to: 'max_tokens' })
  assert.deepEqual(detect('unknown field `max_completion_tokens`', { max_completion_tokens: 2048 }),
    { kind: 'rename_field', from: 'max_completion_tokens', to: 'max_tokens' })

  const tools = [{ type: 'function', function: { name: 'a', parameters: {} } }]
  for (const message of ["tool_choice 'required' is not supported", 'tool_choice: only auto is supported', 'Only `auto` tool_choice is supported', 'tool_choice 仅支持 auto', "Unsupported parameter: 'tool_choice'"]) {
    assert.deepEqual(detect(message, { tools, tool_choice: 'required' }), { kind: 'unforce_tool_choice' }, message)
  }
  assert.deepEqual(detect("tool_choice 'required' is not supported", { tools, tool_choice: { type: 'function', function: { name: 'a' } } }), { kind: 'unforce_tool_choice' })

  assert.deepEqual(detect('max_tokens must be less than or equal to 8192', { max_tokens: 32000 }), { kind: 'cap_max_tokens', value: 8192 })
  assert.deepEqual(detect('max_tokens 100000 exceeds 16384', { max_tokens: 100000 }), { kind: 'cap_max_tokens', value: 16384 })
  assert.deepEqual(detect('Invalid max_tokens value, the valid range of max_tokens is [1, 8192]', { max_tokens: 9000 }), { kind: 'cap_max_tokens', value: 8192 })
  assert.deepEqual(detect('max_completion_tokens is too large: 100000. This model supports at most 16384 completion tokens', { max_completion_tokens: 100000 }), { kind: 'cap_max_tokens', value: 16384 })
})

test('refusals of a value, of a nested or required field, or of a field not sent change nothing', () => {
  const none: Array<[string, Record<string, unknown>, number?]> = [
    ["Unsupported parameter: 'seed'", { seed: 1 }, 500],
    ["Unsupported parameter: 'seed'", { seed: 1 }, 429],
    ["Unsupported parameter: 'seed'", {}],
    ["Unsupported parameter: 'messages'", {}],
    ["Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", { max_tokens: 100 }],
    ['Invalid parameter: temperature must be between 0 and 2', { temperature: 3 }],
    ["Invalid parameter: 'temperature': value out of range", { temperature: 3 }],
    ["Unsupported value: 'temperature' does not support 0.7 with this model. Only the default (1) value is supported.", { temperature: 0.7 }],
    ['Unknown name "seed" at \'generation_config\': Cannot find field.', { seed: 1 }],
    ['unknown field `seed` at `generation_config`', { seed: 1 }],
    [JSON.stringify({ detail: [{ type: 'float_parsing', loc: ['body', 'temperature'], msg: 'Input should be a valid number', input: 'x' }] }), { temperature: 'x' }],
    [JSON.stringify({ detail: [{ type: 'extra_forbidden', loc: ['body', 'messages', 0, 'seed'], msg: 'Extra inputs are not permitted' }] }), { seed: 1 }],
    ["Unsupported parameter: 'seedling'", { seed: 1 }],
    ['tool_choice is not supported', { tool_choice: 'auto' }],
    ['tool_choice is not supported', { tool_choice: 'none' }],
    ['max_tokens must be less than or equal to 512', { max_tokens: 4096 }],
    ['max_tokens must be less than or equal to 8192', { max_tokens: 4096 }],
    ['max_tokens must be less than or equal to 8192', {}],
    ['', { seed: 1 }],
  ]
  for (const [message, body, status] of none) {
    assert.equal(detect(message, body, status ?? 400), undefined, `${status ?? 400} ${message} ${JSON.stringify(body)}`)
  }
})

test('the upstream error body is searched too: OpenAI param/code and a message object', () => {
  const openai = { error: { message: 'Bad request', type: 'invalid_request_error', param: 'seed', code: 'unsupported_parameter' } }
  assert.equal(detect('Bad request', { seed: 1 }), undefined)
  assert.deepEqual(detect(refusalText('Bad request', openai), { seed: 1 }), { kind: 'drop_field', field: 'seed' })
  // Mistral answers with a message object; the forwarder hands it over as is.
  const mistral = { object: 'error', message: { detail: [{ type: 'extra_forbidden', loc: ['body', 'seed'], msg: 'Extra inputs are not permitted', input: 1 }] } }
  assert.deepEqual(detect(refusalText(mistral.message, mistral), { seed: 1 }), { kind: 'drop_field', field: 'seed' })
  assert.equal(refusalText('plain', undefined), 'plain')
  assert.equal(refusalText('{"a":1}', { a: 1 }), '{"a":1}', 'a message that is the body is not repeated')
})

// --- Applying --------------------------------------------------------------------------------

test('degradations return a new body and never change the one given', () => {
  const tools = [{ type: 'function', function: { name: 'a' } }, { type: 'function', function: { name: 'b' } }]
  const body = Object.freeze({ ...base, seed: 1, temperature: 0.2, max_completion_tokens: 50000, tool_choice: { type: 'function', function: { name: 'b' } }, tools })
  const list: Degradation[] = [
    { kind: 'drop_field', field: 'seed' },
    { kind: 'rename_field', from: 'max_completion_tokens', to: 'max_tokens' },
    { kind: 'unforce_tool_choice' },
    { kind: 'cap_max_tokens', value: 8192 },
  ]
  const out = applyDegradations(body, list)
  assert.notEqual(out, body)
  assert.deepEqual(out, { ...base, temperature: 0.2, max_tokens: 8192, tools: [tools[1]] })
  assert.deepEqual(Object.keys(body).sort(), ['max_completion_tokens', 'messages', 'model', 'seed', 'temperature', 'tool_choice', 'tools'])
  assert.notEqual(applyDegradations(body, []), body, 'even an empty list returns a copy')

  // required becomes the model's choice; none, auto and an unknown named tool keep their tools
  assert.deepEqual(applyDegradations({ ...base, tools, tool_choice: 'required' }, [{ kind: 'unforce_tool_choice' }]), { ...base, tools })
  assert.deepEqual(applyDegradations({ ...base, tools, tool_choice: 'none' }, [{ kind: 'unforce_tool_choice' }]), { ...base, tools, tool_choice: 'none' })
  assert.deepEqual(applyDegradations({ ...base, tools, tool_choice: { type: 'function', function: { name: 'zz' } } }, [{ kind: 'unforce_tool_choice' }]), { ...base, tools })
  // a cap only lowers, a rename keeps an explicit max_tokens, only optional fields are dropped
  assert.deepEqual(applyDegradations({ ...base, max_tokens: 100 }, [{ kind: 'cap_max_tokens', value: 8192 }]), { ...base, max_tokens: 100 })
  assert.deepEqual(applyDegradations({ ...base, max_tokens: 10, max_completion_tokens: 20 }, [{ kind: 'rename_field', from: 'max_completion_tokens', to: 'max_tokens' }]), { ...base, max_tokens: 10 })
  assert.deepEqual(applyDegradations(base, [{ kind: 'drop_field', field: 'messages' }]), base)
  assert.deepEqual([...OPTIONAL_FIELDS].sort(), ['frequency_penalty', 'logit_bias', 'n', 'parallel_tool_calls', 'presence_penalty', 'response_format', 'seed', 'stop', 'stream_options', 'temperature', 'top_p', 'user', 'web_search_options'])
})

// --- Memory ----------------------------------------------------------------------------------

test('memory is per provider and model, lasts 24 hours from the last refusal and holds at most 512 entries', () => {
  let now = Date.parse('2026-10-30T12:00:00Z')
  const memory = new DegradationMemory({ now: () => now })
  memory.remember('p', 'm', { kind: 'drop_field', field: 'seed' })
  memory.remember('p', 'm', { kind: 'drop_field', field: 'seed' })
  memory.remember('p', 'm', { kind: 'unforce_tool_choice' })
  assert.deepEqual(memory.list('p', 'm'), [{ kind: 'drop_field', field: 'seed' }, { kind: 'unforce_tool_choice' }], 'no duplicates')
  assert.throws(() => memory.remember('p', 'm', { kind: 'cap_max_tokens', value: 8192 }), TypeError, 'a max_tokens cap is never remembered')
  assert.deepEqual(memory.list('p', 'other'), [])
  assert.deepEqual(memory.list('q', 'm'), [])

  const listed = memory.list('p', 'm')
  ;(listed[0] as { field: string }).field = 'temperature'
  assert.deepEqual(memory.list('p', 'm')[0], { kind: 'drop_field', field: 'seed' }, 'a listed entry is a copy')

  now += DEGRADATION_TTL_MS - 1000
  memory.remember('p', 'm', { kind: 'drop_field', field: 'seed' })   // learned again: lasts another day
  now += 2000
  assert.deepEqual(memory.list('p', 'm'), [{ kind: 'drop_field', field: 'seed' }], 'the older entry expired, the refreshed field did not')
  now += DEGRADATION_TTL_MS
  assert.deepEqual(memory.list('p', 'm'), [])
  assert.equal(memory.size, 0)

  for (let index = 0; index <= DEGRADATION_MAX_ENTRIES; index += 1) memory.remember('p', `model-${index}`, { kind: 'drop_field', field: 'seed' })
  assert.equal(memory.size, DEGRADATION_MAX_ENTRIES)
  assert.deepEqual(memory.list('p', 'model-0'), [], 'the oldest entry is forgotten first')
  assert.equal(memory.list('p', `model-${DEGRADATION_MAX_ENTRIES}`).length, 1)

  assert.throws(() => memory.remember('', 'm', { kind: 'drop_field', field: 'seed' }), TypeError)
  assert.throws(() => memory.remember('p', 'm', { kind: 'drop_field', field: 'messages' }), TypeError)
  assert.throws(() => memory.remember('p', 'm', { kind: 'cap_max_tokens', value: 100 }), TypeError)
})

// --- Forwarder and the real route ------------------------------------------------------------

const output = path.resolve('tmp/qa/degradation-test.mjs')
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let bundle: any
let upstream: Server | undefined
let proxy: Server | undefined
let endpoint = ''
const received: Array<{ headers: Record<string, unknown>; body: Record<string, unknown> }> = []

before(async () => {
  await mkdir(path.dirname(output), { recursive: true })
  await build({
    stdin: { contents: `export { RequestForwarder } from './src/main/proxy/forwarder.ts'; export { default as chat } from './src/main/proxy/routes/chat.ts'; export { state } from './src/main/store/store'`, resolveDir: process.cwd() },
    outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external',
    plugins: [{ name: 'isolate-store', setup(builder) {
      builder.onResolve({ filter: /(?:^electron$|\/store\/store(?:\.ts)?$)/ }, args => ({ path: args.path === 'electron' ? 'electron' : 'store', namespace: 'qa' }))
      builder.onLoad({ filter: /.*/, namespace: 'qa' }, args => ({ contents: args.path === 'electron'
        ? 'export const app = { isPackaged:false }; export const net = {}; export const shell = {}; export class BrowserWindow {}'
        : `import { DEFAULT_CONFIG } from './src/main/store/types.ts';
          export const state = { logs: [], requests: [], providers: [], accounts: [] };
          export const storeManager = {
            getConfig: () => ({ ...DEFAULT_CONFIG, retryCount: 0 }), getSessionConfig: () => DEFAULT_CONFIG.sessionConfig,
            getProviders: () => state.providers, getProviderById: id => state.providers.find(provider => provider.id === id),
            getEffectiveModels: id => (state.providers.find(provider => provider.id === id)?.supportedModels || []).map(model => ({ displayName: model, actualModelId: model })),
            getAccountsByProviderId: id => state.accounts.filter(account => account.providerId === id), getAccountById: id => state.accounts.find(account => account.id === id),
            updateAccount: (id, updates) => { state.accounts = state.accounts.map(account => account.id === id ? { ...account, ...updates } : account) },
            addLog: (...args) => state.logs.push(args), recordRequestInStats: () => {}, recordAccountUsage: () => {}, updateProvider: () => null, recordTokenUsage: () => {},
            addRequestLog: log => { const entry = { ...log, id: String(state.requests.length) }; state.requests.push(entry); return entry }, updateRequestLog: () => {},
          }`, resolveDir: process.cwd() }))
    } }],
  })
  bundle = await import(pathToFileURL(output).href)

  // A vendor that takes the key only in x-api-key and turns seed away by name.
  upstream = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    received.push({ headers: req.headers, body })
    if (req.headers['x-api-key'] !== 'sk-route' || req.headers.authorization) {
      res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'invalid x-api-key' } })); return
    }
    if ('seed' in body) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: "Unsupported parameter: 'seed' is not supported with this model.", type: 'invalid_request_error', param: 'seed', code: 'unsupported_parameter' } }))
      return
    }
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: ' + JSON.stringify({ id: 'c', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: { content: 'streamed ok' }, finish_reason: null }] }) + '\n\n')
      res.write('data: ' + JSON.stringify({ id: 'c', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n')
      res.end('data: [DONE]\n\n'); return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id: 'c', object: 'chat.completion', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'route ok' }, finish_reason: 'stop' }] }))
  })
  await new Promise<void>(resolve => upstream!.listen(0, '127.0.0.1', resolve))
  const address = upstream.address()
  const port = typeof address === 'object' && address ? address.port : 0
  bundle.state.providers = [{ ...apiProvider('route-api', `http://127.0.0.1:${port}/v1`), supportedModels: ['route-a', 'route-b'], modelMappings: { 'route-a': 'route-a', 'route-b': 'route-b' }, apiAuthHeader: 'x-api-key' }]
  bundle.state.accounts = [{ id: 'route-key', providerId: 'route-api', name: 'route', status: 'active', credentials: { apiKey: 'sk-route' } }]

  const app = new Koa()
  app.use(bodyParser({ jsonLimit: '10mb' }))
  app.use(bundle.chat.routes())
  proxy = createServer(app.callback())
  await new Promise<void>(resolve => proxy!.listen(0, '127.0.0.1', resolve))
  const proxyAddress = proxy.address()
  endpoint = `http://127.0.0.1:${typeof proxyAddress === 'object' && proxyAddress ? proxyAddress.port : 0}`
})

after(async () => {
  for (const server of [proxy, upstream]) {
    if (!server) continue
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
  await rm(output, { force: true })
})

function apiProvider(id: string, apiEndpoint = 'https://api.example.test/v1') {
  return { id, name: id, type: 'custom', authType: 'token', apiEndpoint, chatPath: '/chat/completions', headers: {}, enabled: true, createdAt: 0, updatedAt: 0, upstreamKind: 'api', apiPreset: 'openai', apiProtocol: 'openai' }
}
const account = (providerId: string, apiKey = 'sk-test') => ({ id: providerId + '-key', providerId, name: providerId, status: 'active', credentials: { apiKey } })
const completion = (model: string) => ({ id: 'c', object: 'chat.completion', model, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] })
const refusal = (message: string, status = 400) => ({ status, headers: { 'content-type': 'application/json' }, data: { error: { message, type: 'invalid_request_error' } } })

type Sent = { data: Record<string, unknown>; headers: Record<string, string>; responseType?: string }
/** A forwarder whose axios answers from `answer`, recording every request it was asked to send. */
function fakeForwarder(answer: (sent: Sent, index: number) => unknown) {
  const forwarder = new bundle.RequestForwarder()
  const sent: Sent[] = []
  forwarder.axiosInstance = { request: async (config: Sent) => { sent.push(config); return answer(config, sent.length - 1) } }
  return { forwarder, sent }
}
const forward = (forwarder: { forwardChatCompletion: Function }, provider: object, model: string, request: Record<string, unknown>, key = 'sk-test') =>
  forwarder.forwardChatCompletion({ model, messages: [{ role: 'user', content: 'hi' }], ...request }, account((provider as { id: string }).id, key), provider, model,
    { requestId: 'r', model, startTime: Date.now(), isStream: Boolean(request.stream) })

test('a refused seed is resent once without it on the same key, and later requests leave it out from the start', async () => {
  const provider = apiProvider('fake-seed')
  const { forwarder, sent } = fakeForwarder(config => 'seed' in config.data
    ? refusal("Unsupported parameter: 'seed'")
    : { status: 200, headers: {}, data: completion('gpt-x') })

  const logsBefore = bundle.state.logs.length
  const first = await forward(forwarder, provider, 'gpt-x', { seed: 7, temperature: 0.1 })
  const learnedLogs = bundle.state.logs.slice(logsBefore)
  assert.equal(learnedLogs.length, 1, 'one log entry when the degradation is learned')
  const [level, message, entry] = learnedLogs[0]
  assert.equal(level, 'warn')
  assert.match(message, /fake-seed .*gpt-x .*HTTP 400.*without seed/)
  assert.deepEqual(entry.data, { degradation: 'drop_field', field: 'seed', status: 400, remembered: true })
  assert.equal(JSON.stringify(entry).includes('sk-test'), false, 'no key in the log')
  assert.equal(first.success, true)
  assert.equal(first.body.choices[0].message.content, 'ok')
  assert.equal(sent.length, 2)
  assert.equal(sent[0].data.seed, 7)
  assert.equal('seed' in sent[1].data, false)
  assert.equal(sent[1].data.temperature, 0.1, 'other fields are kept')

  const logsBeforeSecond = bundle.state.logs.length
  const second = await forward(forwarder, provider, 'gpt-x', { seed: 7 })
  assert.equal(second.success, true)
  assert.equal(bundle.state.logs.slice(logsBeforeSecond).filter((item: unknown[]) => item[0] === 'warn').length, 0, 'applying a remembered degradation logs no warn')
  assert.equal(sent.length, 3, 'the third request is sent once')
  assert.equal('seed' in sent[2].data, false, 'and without seed from the start')

  // Another model of the same provider has learned nothing.
  await forward(forwarder, provider, 'gpt-y', { seed: 7 })
  assert.equal(sent[3].data.seed, 7)
})

test('at most two resends; the last refusal is returned as it came, and an unrecognised one is not resent', async () => {
  const provider = apiProvider('fake-limit')
  const order = ['seed', 'user', 'temperature']
  const { forwarder, sent } = fakeForwarder(config => {
    const field = order.find(name => name in config.data)
    return field ? { ...refusal(`Unrecognized request argument supplied: ${field}`), headers: { 'retry-after': '1' } } : { status: 200, headers: {}, data: completion('gpt-x') }
  })
  const result = await forward(forwarder, provider, 'gpt-x', { seed: 1, user: 'u', temperature: 0.5 })
  assert.equal(sent.length, 1 + MAX_DEGRADATION_RETRIES)
  assert.equal(result.success, false)
  assert.equal(result.status, 400)
  assert.equal(result.error, 'Unrecognized request argument supplied: temperature')
  assert.equal(result.retryAfterMs, 1000)
  assert.deepEqual(sent.map(item => order.filter(name => name in item.data)), [['seed', 'user', 'temperature'], ['user', 'temperature'], ['temperature']])

  // What was learned holds: the next request starts without seed and user, and learns temperature.
  const next = await forward(forwarder, provider, 'gpt-x', { seed: 1, user: 'u', temperature: 0.5 })
  assert.equal(next.success, true)
  assert.deepEqual(sent.slice(3).map(item => order.filter(name => name in item.data)), [['temperature'], []])

  const plain = fakeForwarder(() => refusal('messages must not be empty'))
  const failed = await forward(plain.forwarder, apiProvider('fake-plain'), 'gpt-x', { seed: 1 })
  assert.equal(plain.sent.length, 1)
  assert.equal(failed.status, 400)
  assert.equal(failed.error, 'messages must not be empty')

  const server = fakeForwarder(() => refusal("Unsupported parameter: 'seed'", 500))
  await forward(server.forwarder, apiProvider('fake-500'), 'gpt-x', { seed: 1 })
  assert.equal(server.sent.length, 1, 'only 400 and 422 are refusals')
})

test('a streamed request reads the refusal from the stream body and resends', async () => {
  const provider = apiProvider('fake-stream')
  const sse = (text: string) => Readable.from([
    'data: ' + JSON.stringify({ id: 'c', object: 'chat.completion.chunk', model: 'gpt-x', choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }) + '\n\n',
    'data: ' + JSON.stringify({ id: 'c', object: 'chat.completion.chunk', model: 'gpt-x', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n',
    'data: [DONE]\n\n',
  ])
  const { forwarder, sent } = fakeForwarder(config => {
    assert.equal(config.responseType, 'stream')
    return 'stream_options' in config.data
      ? { status: 422, headers: {}, data: Readable.from([JSON.stringify({ detail: [{ type: 'extra_forbidden', loc: ['body', 'stream_options'], msg: 'Extra inputs are not permitted', input: { include_usage: true } }] })]) }
      : { status: 200, headers: { 'content-type': 'text/event-stream' }, data: sse('streamed') }
  })
  const result = await forward(forwarder, provider, 'gpt-x', { stream: true, stream_options: { include_usage: true } })
  assert.equal(result.success, true)
  let text = ''
  for await (const chunk of result.stream) text += chunk
  assert.match(text, /streamed/)
  assert.equal(sent.length, 2)
  assert.equal('stream_options' in sent[1].data, false)
})

test('E2: x-api-key providers send only x-api-key; every other provider keeps its Authorization', async () => {
  const headersFor = async (provider: object, key = 'sk-test') => {
    const { forwarder, sent } = fakeForwarder(() => ({ status: 200, headers: {}, data: completion('gpt-x') }))
    await forward(forwarder, provider, 'gpt-x', {}, key)
    return sent[0].headers
  }
  const custom = { Authorization: 'Bearer custom', 'X-API-KEY': 'custom', 'X-Title': 'Cline' }
  const authNames = (headers: Record<string, string>) => Object.keys(headers).filter(name => /^(?:authorization|x-api-key)$/i.test(name))

  const xApiKey = await headersFor({ ...apiProvider('h-x'), apiAuthHeader: 'x-api-key', headers: custom })
  assert.deepEqual(authNames(xApiKey), ['x-api-key'])
  assert.equal(xApiKey['x-api-key'], 'sk-test', 'a custom header cannot replace the key')
  assert.equal(xApiKey['X-Title'], 'Cline', 'other custom headers are kept')

  const emptyKey = await headersFor({ ...apiProvider('h-x-empty'), apiAuthHeader: 'x-api-key', headers: custom }, '')
  assert.deepEqual(authNames(emptyKey), [], 'a local service without a key gets neither header')

  for (const provider of [
    { ...apiProvider('h-bearer'), apiAuthHeader: 'bearer', headers: custom },
    { ...apiProvider('h-unset'), headers: { Authorization: 'Bearer custom' } },
    { ...apiProvider('h-not-api'), upstreamKind: undefined, apiAuthHeader: 'x-api-key', headers: { Authorization: 'Bearer custom' } },
  ]) {
    const headers = await headersFor(provider)
    assert.equal(headers.Authorization, 'Bearer sk-test', provider.id)
    assert.equal(headers['x-api-key'], undefined, provider.id)
  }
  const bearerEmpty = await headersFor({ ...apiProvider('h-bearer-empty'), apiAuthHeader: 'bearer' }, '')
  assert.deepEqual(authNames(bearerEmpty), [], 'an empty key still sends no Bearer')
})

test('through /v1/chat/completions: the resend is not a dispatch retry, and the next request goes without seed', async () => {
  const chat = (body: object) => fetch(endpoint + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  received.length = 0
  const first = await chat({ model: 'route-a', seed: 3, messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(first.status, 200, 'dispatch has retryCount 0 and still succeeds')
  assert.equal((await first.json()).choices[0].message.content, 'route ok')
  assert.equal(received.length, 2)
  assert.equal(received[0].body.seed, 3)
  assert.equal('seed' in received[1].body, false)
  assert.equal(received[1].headers['x-api-key'], 'sk-route')
  assert.equal(received[1].headers.authorization, undefined)

  const second = await chat({ model: 'route-a', seed: 3, messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(second.status, 200)
  assert.equal(received.length, 3)
  assert.equal('seed' in received[2].body, false)

  // A stream is held for its first output by dispatch; the refused attempt never reaches the client.
  const streamed = await chat({ model: 'route-b', seed: 3, stream: true, messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(streamed.status, 200)
  const text = await streamed.text()
  assert.match(text, /streamed ok/)
  assert.match(text, /\[DONE\]/)
  assert.equal(received.length, 5)
  assert.equal(received[3].body.seed, 3)
  assert.equal('seed' in received[4].body, false)
})

// --- Cline's {success, data} envelope (non-streamed replies only) ----------------------------

test('Cline: {success:true, data} is unwrapped, {success:false} is an upstream error dispatch can classify', async () => {
  const cline = { ...apiProvider('fake-cline', 'https://api.cline.bot/api/v1'), apiPreset: 'cline' }
  const ok = fakeForwarder(() => ({ status: 200, headers: {}, data: { success: true, data: completion('cline-free/x') } }))
  const unwrapped = await forward(ok.forwarder, cline, 'cline-free/x', {})
  assert.equal(unwrapped.success, true)
  assert.equal(unwrapped.body.choices[0].message.content, 'ok')

  const daily = 'Daily free limit reached on model cline-free/x. Try again in 23h 59m'
  const limited = fakeForwarder(() => ({ status: 200, headers: {}, data: { success: false, error: daily } }))
  const failed = await forward(limited.forwarder, cline, 'cline-free/x', {})
  assert.deepEqual([failed.success, failed.status, failed.error], [false, 429, daily], 'a 2xx failure takes the status its text implies')

  const nested = fakeForwarder(() => ({ status: 429, headers: {}, data: { success: false, error: { message: daily } } }))
  const failed429 = await forward(nested.forwarder, cline, 'cline-free/x', {})
  assert.deepEqual([failed429.status, failed429.error], [429, daily], 'an HTTP error keeps its status')

  const unknown = fakeForwarder(() => ({ status: 200, headers: {}, data: { success: false, message: 'something broke' } }))
  const failed502 = await forward(unknown.forwarder, cline, 'cline-free/x', {})
  assert.deepEqual([failed502.status, failed502.error], [502, 'something broke'])

  // Another provider's {success, data} body is not unwrapped (and fails validation as before).
  const other = fakeForwarder(() => ({ status: 200, headers: {}, data: { success: true, data: completion('gpt-x') } }))
  const notCline = await forward(other.forwarder, apiProvider('fake-not-cline'), 'gpt-x', {})
  assert.deepEqual([notCline.success, notCline.status], [false, 502])
})

test('a max_tokens cap applies to the resend only: the next request keeps the max_tokens it asked for', async () => {
  const provider = apiProvider('fake-cap')
  const { forwarder, sent } = fakeForwarder(config => (config.data.max_tokens as number) > 1500
    ? refusal('max_tokens must be less than or equal to 1500')
    : { status: 200, headers: {}, data: completion('gpt-x') })
  const first = await forward(forwarder, provider, 'gpt-x', { max_tokens: 4000, seed: 1 })
  assert.equal(first.success, true)
  assert.deepEqual(sent.map(item => item.data.max_tokens), [4000, 1500])
  const second = await forward(forwarder, provider, 'gpt-x', { max_tokens: 1200 })
  assert.equal(second.success, true)
  assert.deepEqual(sent.slice(2).map(item => item.data.max_tokens), [1200])
  await forward(forwarder, provider, 'gpt-x', { max_tokens: 4000 })
  assert.equal(sent[3].data.max_tokens, 4000, 'the cap was not remembered')
})

test('Cline: a JSON reply to a streamed request follows the envelope rules instead of failing as a bad stream', async () => {
  const cline = { ...apiProvider('fake-cline-stream', 'https://api.cline.bot/api/v1'), apiPreset: 'cline' }
  const json = (body: unknown, status = 200) => ({ status, headers: { 'content-type': 'application/json; charset=utf-8' }, data: Readable.from([JSON.stringify(body)]) })
  const daily = 'Daily free limit reached on model cline-free/x. Try again in 23h 59m'

  const limited = fakeForwarder(() => json({ success: false, error: daily }))
  const failed = await forward(limited.forwarder, cline, 'cline-free/x', { stream: true })
  assert.deepEqual([failed.success, failed.status, failed.error], [false, 429, daily])

  const whole = fakeForwarder(() => json({ success: true, data: { ...completion('cline-free/x'), usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } }))
  const streamed = await forward(whole.forwarder, cline, 'cline-free/x', { stream: true })
  assert.equal(streamed.success, true)
  let text = ''
  for await (const chunk of streamed.stream) text += chunk
  assert.match(text, /"content":"ok"/)
  assert.match(text, /"finish_reason":"stop"/)
  assert.match(text, /"total_tokens":2/)
  assert.match(text, /data: \[DONE\]/)

  const odd = fakeForwarder(() => json({ success: true, data: { unexpected: true } }))
  const bad = await forward(odd.forwarder, cline, 'cline-free/x', { stream: true })
  assert.deepEqual([bad.success, bad.status], [false, 502])

  // Other providers' streams are not read as JSON.
  const other = fakeForwarder(() => json({ success: false, error: daily }))
  const notCline = await forward(other.forwarder, apiProvider('fake-stream-not-cline'), 'gpt-x', { stream: true })
  assert.equal(notCline.success, true, 'the stream itself fails later, as before')
  notCline.stream.on('error', () => {})
  notCline.stream.resume()
})
