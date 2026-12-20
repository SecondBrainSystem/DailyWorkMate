// WP8: Anthropic native passthrough, count_tokens and Claude models on Anthropic endpoints.
// Real /v1/messages and /v1/chat/completions routes, dispatch, load balancer and forwarder against mock upstreams.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import Koa from 'koa'
import bodyParser from 'koa-bodyparser'

const output = path.resolve('tmp/qa/anthropic-native.mjs')
let upstream, proxy, endpoint, module
const received = []
/** What the request log would record (server.ts logs ctx.request.body after the route ran). */
const loggedBodies = []

// Exact bytes the mock Anthropic upstream streams; the client must receive the same bytes.
const NATIVE_STREAM = [
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_native","type":"message","role":"assistant","model":"claude-native","content":[],"stop_reason":null,"usage":{"input_tokens":12,"output_tokens":1,"cache_read_input_tokens":8}}}\n\n',
  'event: ping\ndata: {"type": "ping"}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Let me think"}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"EqQBCgIYAhIM1gbcDa9GJwZA2b3hGgxDJ"}}\n\n',
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_01Native","name":"lookup","input":{}}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"q\\": \\"中文\\"}"}}\n\n',
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":20}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
].join('')

const NATIVE_REPLY = {
  id: 'msg_native', type: 'message', role: 'assistant', model: 'claude-native', stop_reason: 'tool_use', stop_sequence: null,
  usage: { input_tokens: 12, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 8 },
  content: [
    { type: 'thinking', thinking: 'Let me think', signature: 'EqQBCgIYAhIM1gbcDa9GJwZA2b3hGgxDJ' },
    { type: 'text', text: '<think>kept as text</think>Native answer' },
    { type: 'tool_use', id: 'toolu_01Native', name: 'lookup', input: { q: 'x' } },
  ],
}

before(async () => {
  await mkdir(path.dirname(output), { recursive: true })
  await build({
    stdin: { contents: `export { default as chat } from './src/main/proxy/routes/chat.ts'; export { default as claude } from './src/main/proxy/routes/claude.ts'; export { default as responses } from './src/main/proxy/routes/responses.ts'; export { setup, state } from './src/main/store/store'; export { isOutputEvent } from './src/main/proxy/firstOutput.ts'; export { speaksAnthropic, anthropicBetaHeader } from './src/main/proxy/adapters/anthropicApi.ts'; export { estimateInputTokens } from './src/main/proxy/routes/claude.ts'`, resolveDir: process.cwd() },
    outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external',
    plugins: [{ name: 'isolate-store', setup(builder) {
      builder.onResolve({ filter: /(?:^electron$|\/store\/store(?:\.ts)?$)/ }, args => ({ path: args.path === 'electron' ? 'electron' : 'store', namespace: 'qa' }))
      builder.onLoad({ filter: /.*/, namespace: 'qa' }, args => ({ contents: args.path === 'electron'
        ? 'export const app = { isPackaged:false }; export const net = {}; export const shell = {}; export class BrowserWindow {}'
        : `import { DEFAULT_CONFIG } from './src/main/store/types.ts';
          export const state = { logs: [], requests: [], providers: [], accounts: [] };
          export const setup = base => {
            const provider = (id, fields) => ({ id, name: id, type: 'custom', authType: 'token', headers: {}, enabled: true, upstreamKind: 'api', createdAt: 0, updatedAt: 0, ...fields,
              modelMappings: Object.fromEntries(fields.supportedModels.map(model => [model, model])) })
            state.providers = [
              provider('api-anthropic', { apiEndpoint: base, chatPath: '/v1/messages', apiPreset: 'anthropic', apiProtocol: 'anthropic', supportedModels: ['claude-native', 'claude-stream-error'] }),
              provider('api-gateway', { apiEndpoint: base + '/v1', chatPath: '/chat/completions', apiPreset: 'custom', apiProtocol: 'openai', apiAnthropicEndpoint: base + '/anthropic', apiAuthHeader: 'bearer', supportedModels: ['claude-gw', 'gpt-gw'] }),
              provider('api-gateway-unlearned', { apiEndpoint: base + '/v1', chatPath: '/chat/completions', apiPreset: 'custom', apiProtocol: 'openai', apiAnthropicEndpoint: base + '/anthropic', supportedModels: ['claude-unlearned'] }),
            ]
            state.accounts = [
              { id: 'anthropic-key', providerId: 'api-anthropic', name: 'a', status: 'active', credentials: { apiKey: 'sk-ant-native' } },
              { id: 'gateway-key', providerId: 'api-gateway', name: 'g', status: 'active', credentials: { apiKey: 'sk-gateway' } },
              { id: 'unlearned-key', providerId: 'api-gateway-unlearned', name: 'u', status: 'active', credentials: { apiKey: 'sk-unlearned' } },
            ]
          };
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
  module = await import(pathToFileURL(output))
  upstream = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    received.push({ url: req.url, headers: req.headers, body, raw })
    if (req.url === '/v1/messages' || req.url === '/anthropic/v1/messages') {
      if (body.model === 'claude-stream-error') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n')
        return
      }
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        // Split mid-event so the relay cannot depend on chunk boundaries.
        res.write(NATIVE_STREAM.slice(0, 333)); setTimeout(() => res.end(NATIVE_STREAM.slice(333)), 20)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ...NATIVE_REPLY, model: body.model }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id: 'c', object: 'chat.completion', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'OpenAI answer' }, finish_reason: 'stop' }] }))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  module.setup(`http://127.0.0.1:${upstream.address().port}`)
  const app = new Koa()
  app.use(bodyParser({ jsonLimit: '10mb' }))
  app.use(async (ctx, next) => { await next(); if (ctx.request.body) loggedBodies.push(JSON.stringify(ctx.request.body)) })
  for (const router of [module.chat, module.claude, module.responses]) app.use(router.routes())
  proxy = createServer(app.callback())
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  endpoint = `http://127.0.0.1:${proxy.address().port}`
})
after(async () => {
  for (const server of [proxy, upstream]) { server?.closeAllConnections(); if (server) await new Promise(resolve => server.close(resolve)) }
  await rm(output, { force: true })
})

const messages = (body, headers = {}) => fetch(endpoint + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
const chat = body => fetch(endpoint + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

/** A Claude Code style turn: cached system and tools, a signed thinking block, and a tool round trip. */
const claudeCodeTurn = (model, extra = {}) => ({
  model, max_tokens: 1024, ...extra,
  system: [{ type: 'text', text: 'You are Claude Code.', cache_control: { type: 'ephemeral' } }],
  tools: [{ name: 'lookup', description: 'find', input_schema: { type: 'object', properties: { q: { type: 'string' } } }, cache_control: { type: 'ephemeral', ttl: '1h' } }],
  thinking: { type: 'enabled', budget_tokens: 2048 },
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'look it up', cache_control: { type: 'ephemeral' } }] },
    { role: 'assistant', content: [
      { type: 'thinking', thinking: 'I should call lookup.', signature: 'ErUBCkYIBRgCIkD-signature==' },
      { type: 'tool_use', id: 'toolu_01AbCdEfGh', name: 'lookup', input: { q: 'x' } },
    ] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_01AbCdEfGh', content: 'found', cache_control: { type: 'ephemeral' } }] },
  ],
})

test('a /v1/messages request reaches an Anthropic upstream unchanged, and its JSON reply comes back unchanged', async () => {
  const sent = claudeCodeTurn('claude-native', { metadata: { user_id: 'u-1' } })
  const response = await messages(sent, { 'anthropic-beta': 'interleaved-thinking-2025-05-14,prompt-caching-2024-07-31', 'x-unrelated': 'nope' })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ...NATIVE_REPLY, model: 'claude-native' }, 'no conversion and no <think> splitting of the Anthropic reply')
  const upstreamCall = received.at(-1)
  assert.equal(upstreamCall.url, '/v1/messages')
  assert.deepEqual(upstreamCall.body, sent, 'cache_control, thinking.signature, tool_use.id and every other field are kept')
  assert.equal(upstreamCall.headers['x-api-key'], 'sk-ant-native')
  assert.equal(upstreamCall.headers.authorization, undefined)
  assert.equal(upstreamCall.headers['anthropic-version'], '2023-06-01')
  assert.equal(upstreamCall.headers['anthropic-beta'], 'interleaved-thinking-2025-05-14,prompt-caching-2024-07-31')
  assert.equal(upstreamCall.headers['x-unrelated'], undefined, 'only anthropic-beta is passed on from the client')
  assert.doesNotMatch(upstreamCall.raw, /_anthropicNative|_clientHeaders/)
})

test('a streamed /v1/messages reply is relayed byte for byte', async () => {
  const response = await messages(claudeCodeTurn('claude-native', { stream: true }))
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /text\/event-stream/)
  assert.equal(Buffer.from(await response.arrayBuffer()).toString('utf8'), NATIVE_STREAM)
  assert.equal(received.at(-1).body.stream, true)
  assert.equal(received.at(-1).headers.accept, 'text/event-stream')
  assert.equal(received.at(-1).headers['anthropic-beta'], undefined, 'no anthropic-beta when the client sent none')
})

test('an Anthropic error event before any output fails the request instead of returning HTTP 200', async () => {
  const response = await messages({ model: 'claude-stream-error', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(response.status, 502)
  const body = await response.json()
  assert.equal(body.type, 'error')
  assert.match(body.error.message, /Overloaded/)
})

test('/v1/messages for a Claude model on an API provider with an Anthropic endpoint goes there natively, with a Bearer key', async () => {
  const sent = claudeCodeTurn('claude-gw')
  const response = await messages(sent)
  assert.equal(response.status, 200)
  assert.equal((await response.json()).content[2].id, 'toolu_01Native')
  const upstreamCall = received.at(-1)
  assert.equal(upstreamCall.url, '/anthropic/v1/messages')
  assert.deepEqual(upstreamCall.body, sent)
  assert.equal(upstreamCall.headers.authorization, 'Bearer sk-gateway')
  assert.equal(upstreamCall.headers['x-api-key'], undefined)
})

test('without a learned auth header, the key follows the provider protocol: x-api-key for Anthropic, Bearer for OpenAI-protocol providers', async () => {
  const anthropic = await messages({ model: 'claude-native', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(anthropic.status, 200)
  assert.equal(received.at(-1).headers['x-api-key'], 'sk-ant-native')
  assert.equal(received.at(-1).headers.authorization, undefined)

  for (const send of [
    () => messages({ model: 'claude-unlearned', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
    () => chat({ model: 'claude-unlearned', messages: [{ role: 'user', content: 'hi' }] }),
  ]) {
    const response = await send()
    assert.equal(response.status, 200)
    const call = received.at(-1)
    assert.equal(call.url, '/anthropic/v1/messages')
    assert.equal(call.headers.authorization, 'Bearer sk-unlearned')
    assert.equal(call.headers['x-api-key'], undefined)
  }
})

test('OpenAI clients asking for a Claude model use the provider Anthropic endpoint; other models keep the OpenAI path', async () => {
  const response = await chat({ model: 'claude-gw', messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.object, 'chat.completion')
  assert.match(body.choices[0].message.content, /Native answer/)
  assert.equal(body.choices[0].message.tool_calls[0].id, 'toolu_01Native')
  const claudeCall = received.at(-1)
  assert.equal(claudeCall.url, '/anthropic/v1/messages')
  assert.equal(claudeCall.headers.authorization, 'Bearer sk-gateway')
  assert.equal(claudeCall.body.max_tokens, 8192, 'converted: OpenAI request turned into a Messages body')

  const openai = await chat({ model: 'gpt-gw', messages: [{ role: 'user', content: 'hi' }] })
  assert.equal((await openai.json()).choices[0].message.content, 'OpenAI answer')
  assert.equal(received.at(-1).url, '/v1/chat/completions')
})

test('/v1/messages for a non-Claude model on an OpenAI provider is converted, and internal fields never go upstream', async () => {
  const response = await messages({ model: 'gpt-gw', max_tokens: 64, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] }] }, { 'anthropic-beta': 'x' })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.type, 'message')
  assert.equal(body.content[0].text, 'OpenAI answer')
  const upstreamCall = received.at(-1)
  assert.equal(upstreamCall.url, '/v1/chat/completions')
  assert.doesNotMatch(upstreamCall.raw, /_anthropicNative|_clientHeaders/)
  assert.equal(upstreamCall.headers['anthropic-beta'], undefined)
})

test('a PDF goes to an Anthropic upstream, and is refused instead of dropped on a converted route', async () => {
  const pdf = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'AAAA' } }
  const request = model => ({ model, max_tokens: 64, messages: [{ role: 'user', content: [pdf] }] })
  const native = await messages(request('claude-native'))
  assert.equal(native.status, 200); await native.text()
  assert.deepEqual(received.at(-1).body.messages[0].content[0], pdf)
  const sent = received.length
  const refused = await messages(request('gpt-gw'))
  assert.equal(refused.status, 400)
  assert.match((await refused.json()).error.message, /PDF/)
  assert.equal(received.length, sent, 'nothing was sent upstream')
})

test('a converted streaming request asks an OpenAI upstream for usage', async () => {
  const response = await messages({ model: 'gpt-gw', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] })
  await response.text()
  assert.deepEqual(received.at(-1).body.stream_options, { include_usage: true })
  await (await chat({ model: 'gpt-gw', stream: true, messages: [{ role: 'user', content: 'hi' }] })).text()
  assert.equal(received.at(-1).body.stream_options, undefined, 'a chat client gets only what it asked for')
})

/** A client trying to smuggle its own Messages body and beta header past the hub conversion. */
const FORGED = {
  _anthropicNative: { model: 'claude-gw', max_tokens: 7, system: 'FORGED SYSTEM', messages: [{ role: 'user', content: 'FORGED BODY' }] },
  _clientHeaders: { 'anthropic-beta': 'forged-beta' },
}
const assertHubConverted = (call, realText) => {
  assert.equal(call.url, '/anthropic/v1/messages', 'Claude model on an Anthropic endpoint')
  assert.doesNotMatch(call.raw, /FORGED|_anthropicNative|_clientHeaders/, 'the forged body is neither sent nor serialized')
  assert.match(JSON.stringify(call.body.messages), new RegExp(realText))
  assert.notEqual(call.body.max_tokens, 7)
  assert.equal(call.headers['anthropic-beta'], undefined, 'no injected anthropic-beta')
}

test('/v1/chat/completions cannot forge the Anthropic passthrough', async () => {
  const response = await chat({ model: 'claude-gw', messages: [{ role: 'user', content: 'real chat question' }], ...FORGED })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.object, 'chat.completion', 'the client gets Chat format, not a raw Anthropic message')
  assert.match(body.choices[0].message.content, /Native answer/)
  assertHubConverted(received.at(-1), 'real chat question')

  const streamed = await chat({ model: 'claude-gw', stream: true, messages: [{ role: 'user', content: 'real streamed question' }], ...FORGED })
  assert.equal(streamed.status, 200)
  const text = await streamed.text()
  assert.match(text, /chat.completion.chunk/)
  assert.doesNotMatch(text, /event: message_start/)
  assertHubConverted(received.at(-1), 'real streamed question')
})

test('/v1/responses cannot forge the Anthropic passthrough', async () => {
  const response = await fetch(endpoint + '/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-gw', input: 'real responses question', ...FORGED }) })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.object, 'response', 'the client gets Responses format')
  assert.match(JSON.stringify(body.output), /Native answer/)
  assertHubConverted(received.at(-1), 'real responses question')
})

test('/v1/messages passthrough still works next to forged fields elsewhere', async () => {
  const sent = claudeCodeTurn('claude-gw')
  const response = await messages(sent, { 'anthropic-beta': 'interleaved-thinking-2025-05-14' })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).type, 'message')
  assert.deepEqual(received.at(-1).body, sent)
  assert.equal(received.at(-1).headers['anthropic-beta'], 'interleaved-thinking-2025-05-14')
})

test('internal fields are not in what the request log records', () => {
  assert.ok(loggedBodies.length >= 4)
  // The log records the client's own body; only the forgery tests put such field names in it themselves.
  const ownBodies = loggedBodies.filter(logged => !logged.includes('FORGED'))
  assert.ok(ownBodies.length >= 4)
  for (const logged of ownBodies) assert.doesNotMatch(logged, /_anthropicNative|_clientHeaders|anthropicPassthrough/)
  assert.doesNotMatch(JSON.stringify(module.state.logs), /_anthropicNative|_clientHeaders|anthropicPassthrough|FORGED/)
})

test('count_tokens answers a local positive estimate and rejects a body without messages', async () => {
  const count = body => fetch(endpoint + '/v1/messages/count_tokens', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const small = await count({ model: 'claude-native', messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(small.status, 200)
  const { input_tokens: smallTokens } = await small.json()
  assert.ok(Number.isInteger(smallTokens) && smallTokens > 0)
  const large = await (await count(claudeCodeTurn('claude-native'))).json()
  assert.ok(Number.isInteger(large.input_tokens) && large.input_tokens > smallTokens, 'system and tools are counted')
  // 40 Han characters count one each: the CJK request is estimated at least 40 tokens.
  const cjk = await (await count({ model: 'm', messages: [{ role: 'user', content: '汉'.repeat(40) }] })).json()
  assert.ok(cjk.input_tokens >= 40)
  // Image and document payloads are not text: a 1.5 MB base64 screenshot is a fixed estimate, and quick.
  const screenshot = 'iVBORw0KGgo' + 'A'.repeat(1.5 * 1024 * 1024)
  const withImage = { model: 'claude-native', messages: [
    { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: screenshot } }, { type: 'text', text: 'what is this?' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'shot', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: screenshot } }] },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: screenshot } }] },
  ] }
  const started = performance.now()
  const estimated = module.estimateInputTokens(withImage)
  const elapsed = performance.now() - started
  assert.ok(estimated >= 1600 * 2 + 3000 && estimated < 10_000, 'two images and a document at their fixed estimates: ' + estimated)
  assert.ok(elapsed < 50, 'estimate took ' + elapsed.toFixed(1) + 'ms')
  const viaRoute = await (await count(withImage)).json()
  assert.ok(viaRoute.input_tokens < 200_000)
  assert.equal(viaRoute.input_tokens, estimated)
  assert.equal(module.estimateInputTokens({ messages: [{ role: 'user', content: '𠀀𠀁 ab' }] }) >= 2, true, 'supplementary Han counts one each')
  const bad = await count({ model: 'claude-native' })
  assert.equal(bad.status, 400)
  assert.equal((await bad.json()).type, 'error')
  assert.equal(received.filter(call => call.url.includes('count_tokens')).length, 0, 'never forwarded')
})

test('first-output detection recognises Anthropic events and still recognises OpenAI chunks', () => {
  const verdict = event => module.isOutputEvent(JSON.stringify(event))
  assert.equal(verdict({ type: 'message_start', message: { id: 'm', content: [] } }), false)
  assert.equal(verdict({ type: 'ping' }), false)
  assert.equal(verdict({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }), false)
  assert.equal(verdict({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }), false)
  assert.equal(verdict({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't', name: 'n', input: {} } }), true)
  assert.equal(verdict({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } }), true)
  assert.equal(verdict({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hm' } }), true)
  assert.equal(verdict({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '' } }), true)
  assert.equal(verdict({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 's' } }), false)
  assert.equal(verdict({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }), false)
  assert.equal(verdict({ type: 'message_stop' }), 'finish')
  assert.equal(verdict({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }), 'error')
  // OpenAI chunks are unchanged.
  assert.equal(verdict({ choices: [{ index: 0, delta: { content: 'x' } }] }), true)
  assert.equal(verdict({ choices: [{ index: 0, delta: { reasoning_content: 'x' } }] }), true)
  assert.equal(verdict({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0 }] } }] }), true)
  assert.equal(verdict({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }), 'finish')
  assert.equal(verdict({ choices: [{ index: 0, delta: { role: 'assistant' } }] }), false)
  assert.equal(verdict({ error: { message: 'boom' } }), 'error')
  assert.equal(module.isOutputEvent('[DONE]'), false)
})

test('which providers speak Anthropic, and which anthropic-beta values are passed on', () => {
  const api = fields => ({ id: 'p', upstreamKind: 'api', apiEndpoint: 'https://x', ...fields })
  assert.equal(module.speaksAnthropic(api({ apiProtocol: 'anthropic' }), 'any-model'), true)
  assert.equal(module.speaksAnthropic(api({ apiProtocol: 'openai', apiAnthropicEndpoint: 'https://x/anthropic' }), 'anthropic/Claude-Sonnet-4'), true)
  assert.equal(module.speaksAnthropic(api({ apiProtocol: 'openai', apiAnthropicEndpoint: 'https://x/anthropic' }), 'deepseek-chat'), false)
  assert.equal(module.speaksAnthropic(api({ apiProtocol: 'openai' }), 'claude-sonnet-4'), false)
  assert.equal(module.speaksAnthropic({ id: 'o', upstreamKind: 'ollama', apiEndpoint: 'http://x', apiProtocol: 'anthropic' }, 'claude'), false)
  assert.equal(module.anthropicBetaHeader(' a,b '), 'a,b')
  assert.equal(module.anthropicBetaHeader(['a', 'b']), 'a,b')
  assert.equal(module.anthropicBetaHeader('a\r\nx-api-key: stolen'), undefined)
  assert.equal(module.anthropicBetaHeader('x'.repeat(1001)), undefined)
  assert.equal(module.anthropicBetaHeader(undefined), undefined)
})
