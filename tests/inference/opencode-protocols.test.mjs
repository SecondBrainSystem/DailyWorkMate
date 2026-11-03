// OpenCode free models on the Responses and Messages protocols (WP2): wire shape, fake-fetch
// round trips for all three protocols, and the real public proxy routes in front of them.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { startFreeProxy } from '../fixtures/free-proxy.cjs'

const output = path.resolve('tmp/qa/opencode-protocols-test.mjs')
let api
const base = { apiModel: 'qa-free', name: 'QA', toolCall: true, vision: false, reasoning: true, temperature: true, contextLimit: 128000, outputLimit: 8000 }
const models = {
  'chat-completions': { ...base, id: 'opencode-free/qa-chat', protocol: 'chat-completions', sdk: '@ai-sdk/openai-compatible' },
  responses: { ...base, id: 'opencode-free/qa-responses', protocol: 'responses', sdk: '@ai-sdk/openai' },
  messages: { ...base, id: 'opencode-free/qa-messages', protocol: 'messages', sdk: '@ai-sdk/anthropic' },
}
const PROTOCOLS = Object.keys(models)
const URLS = {
  'chat-completions': 'https://opencode.ai/inference/v1/chat/completions',
  responses: 'https://opencode.ai/inference/v1/responses',
  messages: 'https://opencode.ai/inference/v1/messages',
}
const wireOptions = { homeDirectory: '/home/qa', platform: 'linux', isGitRepo: () => false }
const tool = name => ({ type: 'function', function: { name, description: 'Caller tool', parameters: { type: 'object', properties: { file: { type: 'string' } } } } })
const request = (protocol, extra) => ({ model: models[protocol].id, messages: [{ role: 'user', content: 'hello' }], ...extra })
const PLACEHOLDERS = ['bash', 'edit', 'glob', 'grep', 'read']

before(async () => {
  await mkdir(path.dirname(output), { recursive: true })
  await build({ stdin: { contents: ['opencodeTransport', 'opencodeEnvironment'].map(name => `export * from './src/main/inference/${name}.ts'`).join('\n'), resolveDir: process.cwd() },
    outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external' })
  api = await import(pathToFileURL(output))
})
after(async () => { await rm(output, { force: true }) })

// ---------------------------------------------------------------------------
// Upstream fixtures
// ---------------------------------------------------------------------------

const sse = events => events.map(event => (event.type ? `event: ${event.type}\n` : '') + 'data: ' + JSON.stringify(event) + '\n\n').join('')

/** A body delivered in small byte pieces, splitting SSE frames and multi-byte characters. */
function chunked(text, size = 7) {
  const bytes = new TextEncoder().encode(text)
  let offset = 0
  return new ReadableStream({ pull(controller) {
    if (offset >= bytes.length) { controller.close(); return }
    controller.enqueue(bytes.slice(offset, offset + size)); offset += size
  } })
}

/** One upstream turn per protocol: optional reasoning, text and tool calls, then usage. */
function turn(protocol, { text = '', reasoning = '', calls = [], finish } = {}) {
  if (protocol === 'responses') {
    return sse([
      { type: 'response.created', response: { id: 'resp_1', status: 'in_progress', output: [] } },
      ...(reasoning ? [
        { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning', summary: [] } },
        { type: 'response.reasoning_summary_part.added', item_id: 'rs_1', summary_index: 0 },
        { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', summary_index: 0, delta: reasoning },
      ] : []),
      ...(text ? [
        { type: 'response.output_item.added', output_index: 1, item: { id: 'msg_1', type: 'message', role: 'assistant', content: [] } },
        { type: 'response.output_text.delta', item_id: 'msg_1', delta: text.slice(0, 2) },
        { type: 'response.output_text.delta', item_id: 'msg_1', delta: text.slice(2) },
      ] : []),
      ...calls.flatMap((call, index) => [
        { type: 'response.output_item.added', output_index: 2 + index, item: { id: 'fc_' + index, type: 'function_call', call_id: 'call_' + index, name: call.name, arguments: '' } },
        { type: 'response.function_call_arguments.delta', item_id: 'fc_' + index, delta: call.arguments.slice(0, 3) },
        { type: 'response.function_call_arguments.delta', item_id: 'fc_' + index, delta: call.arguments.slice(3) },
        { type: 'response.output_item.done', output_index: 2 + index, item: { id: 'fc_' + index, type: 'function_call', call_id: 'call_' + index, name: call.name, arguments: call.arguments } },
      ]),
      { type: finish === 'length' ? 'response.incomplete' : 'response.completed', response: { id: 'resp_1', status: finish === 'length' ? 'incomplete' : 'completed',
        ...(finish === 'length' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
        output: calls.map(call => ({ type: 'function_call', name: call.name })), usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } },
    ])
  }
  if (protocol === 'messages') {
    let index = 0
    const block = (content, deltas) => { const at = index++; return [
      { type: 'content_block_start', index: at, content_block: content },
      ...deltas.map(delta => ({ type: 'content_block_delta', index: at, delta })),
      { type: 'content_block_stop', index: at },
    ] }
    return sse([
      { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 5, output_tokens: 1 } } },
      { type: 'ping' },
      ...(reasoning ? block({ type: 'thinking', thinking: '' }, [{ type: 'thinking_delta', thinking: reasoning }, { type: 'signature_delta', signature: 'sig' }]) : []),
      ...(text ? block({ type: 'text', text: '' }, [{ type: 'text_delta', text: text.slice(0, 2) }, { type: 'text_delta', text: text.slice(2) }]) : []),
      ...calls.flatMap((call, number) => block({ type: 'tool_use', id: 'toolu_' + number, name: call.name, input: {} },
        [{ type: 'input_json_delta', partial_json: call.arguments.slice(0, 3) }, { type: 'input_json_delta', partial_json: call.arguments.slice(3) }])),
      { type: 'message_delta', delta: { stop_reason: finish === 'length' ? 'max_tokens' : calls.length ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ])
  }
  return sse([
    { id: 'completion', created: 10, choices: [{ index: 0, delta: { role: 'assistant', content: text, ...(reasoning ? { reasoning_content: reasoning } : {}),
      ...(calls.length ? { tool_calls: calls.map((call, number) => ({ index: number, id: 'call_' + number, type: 'function', function: call })) } : {}) },
      finish_reason: finish || (calls.length ? 'tool_calls' : 'stop') }] },
    { choices: [], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } },
  ]) + 'data: [DONE]\n\n'
}

/** Runs one request through forwardOpenCodeCompletion against a fake upstream. */
async function forward(protocol, extra, reply, headers = {}) {
  const seen = []
  const result = await api.forwardOpenCodeCompletion(request(protocol, extra), headers, undefined, 5000, {
    resolve: async () => models[protocol], wire: wireOptions,
    fetch: async (url, init) => { seen.push({ url, init, body: JSON.parse(init.body) }); return typeof reply === 'function' ? reply() : new Response(chunked(reply)) },
  })
  return { result, seen }
}

/** Collects a forwarded result into one Chat completion, whichever way it was returned. */
async function collect(result) {
  if (!result.stream) return result.body
  let text = ''
  for await (const chunk of result.stream) text += chunk
  assert.match(text, /data: \[DONE\]\n\n$/)
  const packets = text.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)))
  const calls = []
  for (const call of packets.flatMap(packet => packet.choices?.[0]?.delta?.tool_calls || [])) {
    calls[call.index] = { id: call.id || calls[call.index]?.id, name: (calls[call.index]?.name || '') + (call.function?.name || ''),
      arguments: (calls[call.index]?.arguments || '') + (call.function?.arguments || '') }
  }
  return { choices: [{ finish_reason: packets.findLast(packet => packet.choices?.[0]?.finish_reason)?.choices[0].finish_reason, message: {
    content: packets.map(packet => packet.choices?.[0]?.delta?.content || '').join(''),
    reasoning_content: packets.map(packet => packet.choices?.[0]?.delta?.reasoning_content || '').join(''),
    ...(calls.length ? { tool_calls: calls.map(call => ({ id: call.id, function: { name: call.name, arguments: call.arguments } })) } : {}),
  } }], usage: packets.findLast(packet => packet.usage)?.usage }
}

// ---------------------------------------------------------------------------
// Wire shape
// ---------------------------------------------------------------------------

test('each protocol is proxied at its plugin path; Messages authenticates with x-api-key and anthropic-version', () => {
  const headers = { authorization: 'Bearer local-only' }
  const session = api.openCodeProxySession(request('responses'), headers)
  const identity = { 'Content-Type': 'application/json', Accept: 'text/event-stream', 'User-Agent': 'opencode/latest/2.0.26/cli',
    'x-opencode-client': 'cli', 'x-opencode-project': 'global',
    'x-opencode-session': session, 'x-opencode-session-id': session, 'x-session-affinity': session, 'x-session-id': session }
  for (const protocol of PROTOCOLS) {
    assert.equal(api.supportsOpenCodeProxy(models[protocol]), true)
    const wire = api.buildOpenCodeWire(request(protocol), models[protocol], headers, wireOptions)
    assert.equal(wire.url, URLS[protocol])
    assert.ok(!JSON.stringify(wire).includes('local-only'))
    assert.equal(typeof wire.transformPacket, 'function'); assert.equal(typeof wire.finalize, 'function')
    assert.equal(typeof wire.responseTransform, protocol === 'chat-completions' ? 'undefined' : 'function')
    assert.deepEqual(wire.headers, protocol === 'messages'
      ? { ...identity, 'x-api-key': 'public', 'anthropic-version': '2023-06-01' }
      : { ...identity, Authorization: 'Bearer public' })
  }
  // The caller's Anthropic version and betas reach the Messages upstream, as the plugin sends them; malformed ones are refused.
  const forwarded = api.buildOpenCodeWire(request('messages'), models.messages, { 'anthropic-version': '2023-01-01', 'anthropic-beta': 'interleaved-thinking-2025-05-14, fine-grained-tool-streaming-2025-05-14' }, wireOptions)
  assert.equal(forwarded.headers['anthropic-version'], '2023-01-01')
  assert.equal(forwarded.headers['anthropic-beta'], 'interleaved-thinking-2025-05-14, fine-grained-tool-streaming-2025-05-14')
  assert.equal(api.buildOpenCodeWire(request('responses'), models.responses, { 'anthropic-beta': 'x' }, wireOptions).headers['anthropic-beta'], undefined)
  for (const bad of [{ 'anthropic-version': 'latest' }, { 'anthropic-beta': 'a;b' }, { 'anthropic-beta': 'x'.repeat(1025) }, { 'anthropic-version': 5 }]) {
    assert.throws(() => api.buildOpenCodeWire(request('messages'), models.messages, bad, wireOptions), error => error.status === 400 && /header/.test(error.message))
  }
})

test('Responses body: system prompt and environment in instructions, Responses-shaped tools and placeholders, bounded output', () => {
  const input = request('responses', {
    messages: [{ role: 'system', content: 'You are an agent.\n<cwd>/work/repo</cwd>' }, { role: 'user', content: 'hello' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'old', type: 'function', function: { name: 'read_file', arguments: '{"file":"a"}' } }] },
      { role: 'tool', tool_call_id: 'old', content: 'contents' }],
    tools: [tool('read_file')], tool_choice: 'auto', temperature: 0.2, top_p: 0.9, max_tokens: 999999, reasoning_effort: 'medium', seed: 1,
  })
  const original = structuredClone(input)
  const { body } = api.buildOpenCodeWire(input, models.responses, {}, wireOptions)
  assert.deepEqual(input, original)
  assert.equal(body.model, 'qa-free'); assert.equal(body.stream, true); assert.equal(body.store, false)
  assert.equal(body.max_output_tokens, 8000); assert.equal(body.temperature, 0.2); assert.equal(body.top_p, 0.9)
  assert.equal(body.tool_choice, 'auto')
  assert.deepEqual(body.reasoning, { effort: 'medium', summary: 'auto' })
  for (const key of ['messages', 'stream_options', 'max_tokens', 'seed', 'reasoning_effort']) assert.equal(body[key], undefined, key)
  assert.equal(body.instructions, 'You are an agent.\n<cwd>/work/repo</cwd>\n\n' + api.environmentBlock('/work/repo', { platform: 'linux', isGitRepo: false }))
  assert.deepEqual(body.input, [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
    { type: 'function_call', call_id: 'old', name: 'read_file', arguments: '{"file":"a"}' },
    { type: 'function_call_output', call_id: 'old', output: 'contents' },
  ])
  assert.deepEqual(body.tools.map(entry => entry.name), ['read_file', ...PLACEHOLDERS])
  for (const entry of body.tools) { assert.equal(entry.type, 'function'); assert.equal(entry.function, undefined) }
  for (const entry of body.tools.slice(1)) {
    assert.equal(entry.description, 'Not available. Never call this tool.')
    assert.equal(entry.parameters.additionalProperties, false)
  }
  assert.deepEqual(body.tools.slice(1).map(entry => Object.keys(entry.parameters.properties)[0]), ['command', 'filePath', 'pattern', 'pattern', 'filePath'])
  assert.doesNotMatch(JSON.stringify(body), /protocol placeholders|Answer directly/)
  // Deterministic for the same input, so prompt caching still hits.
  assert.deepEqual(api.buildOpenCodeWire(input, models.responses, {}, wireOptions).body, body)
})

test('Responses environment: instructions created once, never duplicated, and later system turns stay in input', () => {
  const block = dir => api.environmentBlock(dir, { platform: 'linux', isGitRepo: false })
  const bare = api.buildOpenCodeWire(request('responses'), models.responses, {}, wireOptions).body
  assert.equal(bare.instructions, block('/home/qa'))
  assert.equal(bare.reasoning, undefined)
  // Already present (OpenCode's own prompt): left exactly as sent.
  const own = 'OpenCode prompt\n' + block('/srv/app')
  assert.equal(api.buildOpenCodeWire(request('responses', { messages: [{ role: 'system', content: own }, { role: 'user', content: 'hi' }] }), models.responses, {}, wireOptions).body.instructions, own)
  // A system turn after the conversation began stays a developer item; the block still goes into instructions.
  const late = api.buildOpenCodeWire(request('responses', { messages: [{ role: 'user', content: 'Working directory: /stated/dir' }, { role: 'system', content: 'late note' }] }), models.responses, {}, wireOptions).body
  assert.equal(late.instructions, block('/stated/dir'))
  assert.deepEqual(late.input[1], { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'late note' }] })
  // Thinking disabled: effort none and no summary request.
  assert.deepEqual(api.buildOpenCodeWire(request('responses', { enable_thinking: false }), models.responses, {}, wireOptions).body.reasoning, { effort: 'none' })
  // Responses has no stop sequences: refused with a bilingual 400, before any upstream call.
  assert.throws(() => api.buildOpenCodeWire(request('responses', { stop: ['END'] }), models.responses, {}, wireOptions), error => error.status === 400 && /stop/.test(error.message))
})

test('Messages body: system carries the prompt and environment, Anthropic-shaped tools and placeholders, thinking and choice', () => {
  const input = request('messages', {
    messages: [{ role: 'system', content: 'You are an agent.' }, { role: 'user', content: 'hello' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'old', type: 'function', function: { name: 'read_file', arguments: '{"file":"a"}' } }] },
      { role: 'tool', tool_call_id: 'old', content: 'contents' }],
    tools: [tool('read_file')], tool_choice: 'required', max_tokens: 999999, enable_thinking: true, stop: 'END',
  })
  const original = structuredClone(input)
  const { body } = api.buildOpenCodeWire(input, models.messages, {}, wireOptions)
  assert.deepEqual(input, original)
  assert.equal(body.model, 'qa-free'); assert.equal(body.stream, true); assert.equal(body.max_tokens, 8000)
  assert.deepEqual(body.stop_sequences, ['END'])
  assert.deepEqual(body.thinking, { type: 'enabled', budget_tokens: 1024 })
  assert.deepEqual(body.tool_choice, { type: 'any' })
  assert.ok(Object.values(body).every(value => value !== undefined), 'no undefined fields reach the wire')
  assert.equal(body.system, 'You are an agent.\n\n' + api.environmentBlock('/home/qa', { platform: 'linux', isGitRepo: false }))
  assert.deepEqual(body.messages, [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'old', name: 'read_file', input: { file: 'a' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'old', content: 'contents' }] },
  ])
  assert.deepEqual(body.tools.map(entry => entry.name), ['read_file', ...PLACEHOLDERS])
  for (const entry of body.tools.slice(1)) {
    assert.deepEqual(Object.keys(entry).sort(), ['description', 'input_schema', 'name'])
    assert.equal(entry.description, 'Not available. Never call this tool.')
    assert.equal(entry.input_schema.additionalProperties, false)
  }
  assert.deepEqual(body.tools.slice(1).map(entry => Object.keys(entry.input_schema.properties)[0]), ['command', 'filePath', 'pattern', 'pattern', 'filePath'])
  // No system message: the environment block alone is the system prompt; an existing one is not repeated.
  const bare = api.buildOpenCodeWire(request('messages', { enable_thinking: false, temperature: 0.3 }), models.messages, {}, wireOptions).body
  assert.equal(bare.system, api.environmentBlock('/home/qa', { platform: 'linux', isGitRepo: false }))
  assert.deepEqual(bare.thinking, { type: 'disabled' }); assert.equal(bare.temperature, 0.3); assert.equal(bare.tool_choice, undefined)
  const own = 'OpenCode prompt\n' + api.environmentBlock('/srv/app', { platform: 'linux', isGitRepo: false })
  assert.equal(api.buildOpenCodeWire(request('messages', { messages: [{ role: 'system', content: own }, { role: 'user', content: 'hi' }] }), models.messages, {}, wireOptions).body.system, own)
  // An explicit tool is named (tool_choice none is covered below).
  assert.deepEqual(api.buildOpenCodeWire(request('messages', { tools: [tool('read_file')], tool_choice: { type: 'function', function: { name: 'read_file' } } }), models.messages, {}, wireOptions).body.tool_choice, { type: 'tool', name: 'read_file' })
  // A non-reasoning model sends no thinking field at all.
  assert.equal(api.buildOpenCodeWire(request('messages', { enable_thinking: false }), { ...models.messages, reasoning: false }, {}, wireOptions).body.thinking, undefined)
})

test('tool_choice none withholds client tools on every protocol, offers only placeholders and keeps history', async () => {
  const names = (protocol, body) => protocol === 'chat-completions' ? body.tools.map(entry => entry.function.name) : body.tools.map(entry => entry.name)
  const history = [{ role: 'user', content: 'hello' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'old', type: 'function', function: { name: 'read_file', arguments: '{"file":"a"}' } }] },
    { role: 'tool', tool_call_id: 'old', content: 'contents' }, { role: 'user', content: 'now answer' }]
  for (const protocol of PROTOCOLS) {
    // Same-name client tool (stub style): the stub placeholder is offered instead of the client definition.
    const input = request(protocol, { tools: [tool('read_file'), tool('read')], tool_choice: 'none', messages: history })
    const { body } = api.buildOpenCodeWire(input, models[protocol], {}, wireOptions)
    assert.deepEqual(names(protocol, body), PLACEHOLDERS, protocol)
    assert.equal(body.tool_choice, undefined, protocol)
    assert.ok(!JSON.stringify(body.tools).includes('Caller tool'), protocol)
    const serialized = JSON.stringify(body)
    assert.ok(serialized.includes('read_file') && serialized.includes('contents'), `${protocol}: history kept`)
    // The model answers: a normal reply, not a 502.
    const answered = await forward(protocol, { stream: false, tools: [tool('read_file')], tool_choice: 'none', messages: history }, turn(protocol, { text: 'answer' }))
    assert.equal(answered.result.success, true, answered.result.error)
    assert.equal(answered.result.body.choices[0].message.content, 'answer')
    assert.deepEqual(names(protocol, answered.seen[0].body), PLACEHOLDERS, protocol)
    // A placeholder call is still dropped and ends with stop.
    const dropped = await forward(protocol, { stream: true, tools: [tool('read_file')], tool_choice: 'none' }, turn(protocol, { calls: [{ name: 'read', arguments: '{"filePath":"x"}' }] }))
    const completion = await collect(dropped.result)
    assert.equal(completion.choices[0].finish_reason, 'stop', protocol)
    assert.equal(completion.choices[0].message.content, api.OPENCODE_PLACEHOLDER_NOTE, protocol)
  }
  // Without tool_choice none, client tools are still offered alongside the missing placeholders.
  assert.deepEqual(names('responses', api.buildOpenCodeWire(request('responses', { tools: [tool('read_file')] }), models.responses, {}, wireOptions).body), ['read_file', ...PLACEHOLDERS])
})

test('verbatim tool style renames colliding client tools on every protocol and restores them in the reply', async () => {
  const input = { tools: [tool('read')], tool_choice: { type: 'function', function: { name: 'read' } },
    messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'old', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', content: 'previous', tool_call_id: 'old' }, { role: 'user', content: 'hello' }] }
  const verbatim = { ...wireOptions, toolStyle: 'verbatim' }
  const responses = api.buildOpenCodeWire(request('responses', input), models.responses, {}, verbatim).body
  assert.deepEqual(responses.tools.map(entry => entry.name), ['read_client', 'read', 'shell'])
  assert.deepEqual(responses.tool_choice, { type: 'function', name: 'read_client' })
  assert.equal(responses.input.find(item => item.type === 'function_call').name, 'read_client')
  const messages = api.buildOpenCodeWire(request('messages', input), models.messages, {}, verbatim).body
  assert.deepEqual(messages.tools.map(entry => entry.name), ['read_client', 'read', 'shell'])
  assert.deepEqual(messages.tool_choice, { type: 'tool', name: 'read_client' })
  for (const protocol of ['responses', 'messages']) {
    const result = await api.forwardOpenCodeCompletion(request(protocol, { ...input, stream: false }), {}, undefined, 5000, {
      resolve: async () => models[protocol], wire: verbatim,
      fetch: async () => new Response(turn(protocol, { calls: [{ name: 'read_client', arguments: '{"file":"a.txt"}' }] })) })
    assert.equal(result.success, true, result.error)
    assert.equal(result.body.choices[0].message.tool_calls[0].function.name, 'read')
  }
})

// ---------------------------------------------------------------------------
// Round trips against a fake upstream (all three protocols)
// ---------------------------------------------------------------------------

test('streaming and non-streaming: text, reasoning and usage arrive as Chat on every protocol', async () => {
  for (const protocol of PROTOCOLS) for (const stream of [false, true]) {
    const { result, seen } = await forward(protocol, { stream, enable_thinking: true }, turn(protocol, { text: '回答 OK', reasoning: 'thought' }))
    assert.equal(result.success, true, `${protocol} ${stream}: ${result.error}`)
    assert.equal(seen.length, 1); assert.equal(seen[0].url, URLS[protocol]); assert.equal(seen[0].body.stream, true)
    const completion = await collect(result)
    assert.equal(completion.choices[0].message.content, '回答 OK', protocol)
    assert.equal(completion.choices[0].message.reasoning_content, 'thought', protocol)
    assert.equal(completion.choices[0].finish_reason, 'stop', protocol)
    assert.equal(completion.usage.total_tokens, 8, protocol)
    if (!stream) assert.equal(result.body.model, models[protocol].id)
  }
})

test('client tool calls are restored; placeholder-only turns end with stop and a note; undeclared tools fail with 502', async () => {
  for (const protocol of PROTOCOLS) for (const stream of [false, true]) {
    const label = `${protocol} stream=${stream}`
    const called = await forward(protocol, { stream, tools: [tool('read_file')] }, turn(protocol, { calls: [{ name: 'read_file', arguments: '{"file":"a.txt"}' }] }))
    assert.equal(called.result.success, true, label)
    const completion = await collect(called.result)
    assert.equal(completion.choices[0].finish_reason, 'tool_calls', label)
    assert.deepEqual(completion.choices[0].message.tool_calls.map(call => [call.function.name, call.function.arguments]), [['read_file', '{"file":"a.txt"}']], label)
    assert.ok(completion.choices[0].message.tool_calls[0].id, label)
    // Mixed placeholder and client calls: only the client call survives.
    const mixed = await collect((await forward(protocol, { stream, tools: [tool('read_file')] },
      turn(protocol, { calls: [{ name: 'bash', arguments: '{"command":"ls"}' }, { name: 'read_file', arguments: '{"file":"b"}' }] }))).result)
    assert.deepEqual(mixed.choices[0].message.tool_calls.map(call => call.function.name), ['read_file'], label)
    // Placeholder only, no text: finish becomes stop with the bilingual note.
    const dropped = await collect((await forward(protocol, { stream }, turn(protocol, { calls: [{ name: 'bash', arguments: '{"command":"ls"}' }] }))).result)
    assert.equal(dropped.choices[0].finish_reason, 'stop', label)
    assert.equal(dropped.choices[0].message.tool_calls, undefined, label)
    assert.equal(dropped.choices[0].message.content, api.OPENCODE_PLACEHOLDER_NOTE, label)
    // Placeholder after text: stop without the note.
    const quiet = await collect((await forward(protocol, { stream }, turn(protocol, { text: 'Partial', calls: [{ name: 'grep', arguments: '{"pattern":"x"}' }] }))).result)
    assert.equal(quiet.choices[0].finish_reason, 'stop', label); assert.equal(quiet.choices[0].message.content, 'Partial', label)
    // Undeclared non-placeholder tool: 502, no tool executed.
    const failure = await forward(protocol, { stream, tools: [tool('read_file')] }, turn(protocol, { calls: [{ name: 'shell', arguments: '{"command":"rm"}' }] }))
    if (stream) await assert.rejects(async () => { for await (const _chunk of failure.result.stream) {} }, /undeclared tool/, label)
    else { assert.equal(failure.result.success, false, label); assert.equal(failure.result.status, 502, label); assert.match(failure.result.error, /undeclared tool/, label) }
  }
})

test('length-limited turns finish with length on every protocol', async () => {
  for (const protocol of PROTOCOLS) {
    const { result } = await forward(protocol, { stream: false }, turn(protocol, { text: 'cut off', finish: 'length' }))
    assert.equal(result.success, true, result.error)
    assert.equal(result.body.choices[0].finish_reason, 'length', protocol)
  }
})

test('upstream errors keep their status and detail: HTTP errors, in-stream errors, JSON answered as 200 and truncated streams', async () => {
  const detail = 'Free usage limit reached. Subscribe to OpenCode Go to keep going: https://opencode.ai/go'
  const httpErrors = {
    'chat-completions': { error: { message: detail } },
    responses: { error: { message: detail, type: 'insufficient_quota', code: 'rate_limit_exceeded' } },
    messages: { type: 'error', error: { type: 'rate_limit_error', message: detail } },
  }
  for (const protocol of PROTOCOLS) {
    for (const status of [403, 429]) {
      const { result } = await forward(protocol, { stream: false }, () => new Response(JSON.stringify(httpErrors[protocol]), { status, headers: { 'retry-after': '60' } }))
      assert.equal(result.success, false); assert.equal(result.status, status, protocol)
      assert.ok(result.error.includes(detail), protocol); assert.equal(result.retryAfterMs, 60000)
      assert.equal(result.errorCode, 'opencode_upstream_error')
    }
    // An error body answered with 200 bypasses the protocol converter and still reports its detail.
    const json = await forward(protocol, { stream: false }, () => new Response(JSON.stringify(httpErrors[protocol])))
    assert.equal(json.result.success, false); assert.equal(json.result.status, 429, protocol); assert.ok(json.result.error.includes(detail), protocol)
    // An empty 200 body is an empty completion, not a converter failure.
    const empty = await forward(protocol, { stream: false }, () => new Response(''))
    assert.equal(empty.result.success, false); assert.equal(empty.result.status, 502); assert.match(empty.result.error, /完成前中断|before completion/, protocol)
  }
  // In-stream failures of the converted protocols.
  const streamed = {
    responses: sse([{ type: 'response.created', response: { status: 'in_progress' } }, { type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: detail } } }]),
    messages: sse([{ type: 'message_start', message: { usage: { input_tokens: 1 } } }, { type: 'error', error: { type: 'overloaded_error', message: detail } }]),
  }
  for (const [protocol, body] of Object.entries(streamed)) {
    const nonstream = await forward(protocol, { stream: false }, body)
    assert.equal(nonstream.result.success, false, protocol); assert.equal(nonstream.result.status, 429, protocol); assert.ok(nonstream.result.error.includes(detail), protocol)
    const live = await forward(protocol, { stream: true }, body)
    await assert.rejects(async () => { for await (const _chunk of live.result.stream) {} }, error => error.message.includes(detail), protocol)
  }
  // A stream cut before its terminal event is a bilingual 502.
  for (const [protocol, body] of Object.entries({ responses: turn('responses', { text: 'partial' }).split('event: response.completed')[0],
    messages: turn('messages', { text: 'partial' }).split('event: message_delta')[0] })) {
    const { result } = await forward(protocol, { stream: false }, body)
    assert.equal(result.success, false, protocol); assert.equal(result.status, 502, protocol)
    assert.match(result.error, /响应格式无效或在完成前中断.*\/ OpenCode response was malformed or ended before completion/, protocol)
  }
})

test('a silent upstream times out even while the converter has nothing to emit, and quiet keepalives keep it alive', async () => {
  for (const protocol of ['responses', 'messages']) {
    // Only keepalive frames for 150 ms with a 100 ms idle timeout: raw bytes count as activity.
    const keepalive = protocol === 'messages' ? sse([{ type: 'ping' }]) : sse([{ type: 'response.in_progress', response: {} }])
    const encoder = new TextEncoder()
    const result = await api.forwardOpenCodeCompletion(request(protocol, { stream: false }), {}, undefined, 100, {
      resolve: async () => models[protocol], wire: wireOptions,
      fetch: async () => new Response(new ReadableStream({ async start(controller) {
        for (let i = 0; i < 5; i++) { controller.enqueue(encoder.encode(keepalive)); await new Promise(resolve => setTimeout(resolve, 30)) }
        controller.enqueue(encoder.encode(turn(protocol, { text: 'late' })))
        controller.close()
      } })) })
    assert.equal(result.success, true, `${protocol}: ${result.error}`)
    assert.equal(result.body.choices[0].message.content, 'late')
    // Nothing at all within the timeout: 504.
    const silent = await api.forwardOpenCodeCompletion(request(protocol, { stream: false }), {}, undefined, 50, {
      resolve: async () => models[protocol], wire: wireOptions,
      fetch: async (_url, init) => new Response(new ReadableStream({ start(controller) {
        init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true })
      } })) })
    assert.equal(silent.success, false); assert.equal(silent.status, 504, protocol)
  }
})

test('a cancelled client request releases the upstream of a converted stream', async () => {
  for (const protocol of ['responses', 'messages']) {
    let released = false
    const head = protocol === 'messages'
      ? sse([{ type: 'message_start', message: { usage: { input_tokens: 1 } } }, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'first' } }])
      : sse([{ type: 'response.created', response: {} }, { type: 'response.output_text.delta', delta: 'first' }])
    const client = new AbortController()
    const result = await api.forwardOpenCodeCompletion(request(protocol, { stream: true }), {}, client.signal, 5000, {
      resolve: async () => models[protocol], wire: wireOptions,
      fetch: async (_url, init) => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(head))
          init.signal.addEventListener('abort', () => { released = true; try { controller.error(new Error('aborted')) } catch {} }, { once: true })
        },
        cancel() { released = true },
      })) })
    assert.equal(result.success, true)
    await assert.rejects(async () => { for await (const chunk of result.stream) if (String(chunk).includes('first')) client.abort() })
    assert.equal(released, true, protocol)
  }
})

test('a complete converted turn finishes even when the upstream keeps its connection open, and releases it', async () => {
  for (const protocol of ['responses', 'messages']) for (const stream of [false, true]) {
    let released = false
    const result = await api.forwardOpenCodeCompletion(request(protocol, { stream }), {}, undefined, 5000, {
      resolve: async () => models[protocol], wire: wireOptions,
      fetch: async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode(turn(protocol, { text: 'done' }))) },
        cancel() { released = true },
      })) })
    assert.equal(result.success, true, result.error)
    assert.equal((await collect(result)).choices[0].message.content, 'done')
    for (let attempt = 0; attempt < 50 && !released; attempt++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(released, true, `${protocol} stream=${stream}`)
  }
})

// ---------------------------------------------------------------------------
// Real public proxy routes in front of the Responses and Messages upstreams
// ---------------------------------------------------------------------------

test('real /v1/models, /v1/chat/completions and /v1/messages routes reach Responses and Messages upstreams', async t => {
  const proxy = await startFreeProxy(path.resolve('tmp/qa/opencode-protocols-http'))
  try {
    const catalogue = [models.responses, models.messages, { ...base, id: 'opencode-free/qa-unknown', protocol: 'systemone', sdk: 'other' }]
    t.mock.method(proxy.api.OpenCodeFreeModelCatalogue.prototype, 'get', async () => ({ models: catalogue, stale: false, updatedAt: 1000 }))
    t.mock.method(proxy.api.KiloFreeModelCatalogue.prototype, 'get', async () => ({ models: [], stale: false, updatedAt: 1000 }))
    const local = globalThis.fetch
    const calls = []
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      if (String(url).startsWith(proxy.endpoint)) return local(url, init)
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
      assert.ok(!JSON.stringify(init.headers).includes(proxy.key), 'Local API key must not reach upstream')
      const protocol = url === URLS.responses ? 'responses' : url === URLS.messages ? 'messages' : assert.fail('Unexpected upstream ' + url)
      const body = JSON.parse(init.body)
      const wantsTool = JSON.stringify(body.tools || []).includes('read_file')
      return new Response(chunked(turn(protocol, wantsTool ? { calls: [{ name: 'read_file', arguments: '{"file":"x"}' }] } : { text: '回答 OK', reasoning: 'thought' })))
    })
    const call = (route, body, headers = {}) => local(proxy.endpoint + route, { method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + proxy.key, 'Content-Type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) })

    const listing = await (await call('/v1/models')).json()
    const ids = listing.data.map(model => model.id)
    assert.ok(ids.includes(models.responses.id)); assert.ok(ids.includes(models.messages.id))
    assert.ok(!ids.includes('opencode-free/qa-unknown'), 'unknown protocols stay hidden')

    for (const protocol of ['responses', 'messages']) {
      const model = models[protocol].id
      for (const stream of [false, true]) {
        // OpenAI Chat client.
        const chat = await call('/v1/chat/completions', { model, messages: [{ role: 'system', content: 'Agent' }, { role: 'user', content: 'hello' }], stream, max_tokens: 2048, enable_thinking: true })
        const text = await chat.text()
        assert.equal(chat.status, 200, text)
        if (stream) { assert.match(text, /回答/); assert.match(text, /OK/); assert.match(text, /reasoning_content/); assert.match(text, /\[DONE\]/) }
        else { const body = JSON.parse(text); assert.equal(body.choices[0].message.content, '回答 OK'); assert.equal(body.choices[0].message.reasoning_content, 'thought'); assert.equal(body.usage.total_tokens, 8) }
        const upstream = calls.at(-1)
        assert.equal(upstream.url, URLS[protocol])
        if (protocol === 'responses') { assert.match(upstream.body.instructions, /^Agent\n\nHere is some useful information/); assert.equal(upstream.headers.Authorization, 'Bearer public') }
        else { assert.match(upstream.body.system, /^Agent\n\nHere is some useful information/); assert.equal(upstream.headers['x-api-key'], 'public'); assert.equal(upstream.headers.Authorization, undefined) }

        // Anthropic client (for example Claude Code) with its own version and beta headers.
        const messages = await call('/v1/messages', { model, max_tokens: 64, stream, system: 'Claude agent', messages: [{ role: 'user', content: 'hello' }],
          tools: [{ name: 'read_file', description: 'Read', input_schema: { type: 'object', properties: { file: { type: 'string' } } } }] },
          { 'anthropic-version': '2023-06-01', 'anthropic-beta': 'fine-grained-tool-streaming-2025-05-14' })
        const reply = await messages.text()
        assert.equal(messages.status, 200, reply)
        if (stream) { assert.match(reply, /event: content_block_start/); assert.match(reply, /"name":"read_file"/); assert.match(reply, /"stop_reason":"tool_use"/) }
        else { const body = JSON.parse(reply); assert.equal(body.stop_reason, 'tool_use'); assert.deepEqual(body.content.find(block => block.type === 'tool_use').input, { file: 'x' }) }
        const sent = calls.at(-1)
        assert.equal(sent.url, URLS[protocol])
        if (protocol === 'messages') { assert.equal(sent.headers['anthropic-beta'], 'fine-grained-tool-streaming-2025-05-14'); assert.equal(sent.headers['anthropic-version'], '2023-06-01') }
        else assert.equal(sent.headers['anthropic-beta'], undefined)
      }
    }
    const log = proxy.api.state.requests.at(-1)
    assert.equal(log.providerId, 'opencode-free')
  } finally { await proxy.close() }
})
