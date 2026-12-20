// OpenCode free models on the Responses and Messages protocols (WP2): wire shape, fake-fetch
// round trips for all three protocols, and the real public proxy routes in front of them.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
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
  'chat-completions': 'https://opencode.ai/inference/openai/v1/chat/completions',
  responses: 'https://opencode.ai/inference/openai/v1/responses',
  messages: 'https://opencode.ai/inference/anthropic/v1/messages?beta=true',
}
const NOW = Date.UTC(2026, 11, 7, 12)
const wireOptions = { homeDirectory: '/home/qa', platform: 'linux', now: NOW }
const tool = name => ({ type: 'function', function: { name, description: 'Caller tool', parameters: { type: 'object', properties: { file: { type: 'string' } } } } })
const request = (protocol, extra) => ({ model: models[protocol].id, messages: [{ role: 'user', content: 'hello' }], ...extra })
/** The official tools added to every shaped body, in wire order. */
const OFFICIAL = ['edit', 'glob', 'grep', 'patch', 'question', 'read', 'shell', 'skill', 'subagent', 'todowrite', 'webfetch', 'websearch', 'write']
/** The opaque handle a caller tool travels under. */
const H = name => 'mcp_' + createHash('sha256').update(name).digest('hex').slice(0, 12)
// The HTTP route test stubs the global fetch; the OpenCode lane would otherwise send through a real Bun child.
process.env.DAILYWORKMATE_OPENCODE_TRANSPORT = 'node'

before(async () => {
  await mkdir(path.dirname(output), { recursive: true })
  await build({ stdin: { contents: ['opencodeTransport', 'opencodeEnvironment', 'opencodeShape'].map(name => `export * from './src/main/inference/${name}.ts'`).join('\n'), resolveDir: process.cwd() },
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

test('each protocol is proxied at its client path with the 2.2.3 identity; Messages adds the client beta flag', () => {
  const headers = { authorization: 'Bearer local-only', 'anthropic-beta': 'caller-beta', 'anthropic-version': '2023-01-01' }
  const session = api.openCodeWireSession(request('responses'), headers)
  assert.equal(api.isOfficialSessionId(session), true)
  for (const protocol of PROTOCOLS) {
    assert.equal(api.supportsOpenCodeProxy(models[protocol]), true)
    const wire = api.buildOpenCodeWire(request(protocol), models[protocol], headers, wireOptions)
    assert.equal(wire.url, URLS[protocol])
    assert.ok(!JSON.stringify(wire).includes('local-only'))
    assert.ok(!JSON.stringify(wire).includes('caller-beta'))
    assert.equal(typeof wire.transformPacket, 'function'); assert.equal(typeof wire.finalize, 'function')
    assert.equal(typeof wire.responseTransform, protocol === 'chat-completions' ? 'undefined' : 'function')
    const { b3, traceparent, ...fixed } = wire.headers
    assert.match(traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
    assert.equal(b3.split('-')[0], traceparent.split('-')[1])
    assert.deepEqual(fixed, { Authorization: 'Bearer public', 'Content-Type': 'application/json', 'User-Agent': 'opencode/latest/2.2.3/cli',
      ...(protocol === 'messages' ? { 'anthropic-beta': 'interleaved-thinking-2025-05-14' } : {}),
      'x-opencode-client': 'cli', 'x-opencode-project': api.projectIdFor(session),
      'x-opencode-session': session, 'x-opencode-session-id': session, 'x-session-affinity': session, 'x-session-id': session })
  }
})

test('Responses body: official prompt before the caller instructions, caller tools as handles, official tools appended, bounded output', () => {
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
  assert.ok(body.instructions.startsWith(api.OFFICIAL_PROMPT_MARKER))
  assert.ok(body.instructions.includes('Model: qa-free\n<env>\n  Working directory: /work/repo\n  Workspace root folder: /work/repo\n  Platform: linux\n'))
  assert.ok(body.instructions.endsWith('\n\nYou are an agent.\n<cwd>/work/repo</cwd>\n\n' + api.placeholderNote(OFFICIAL)))
  assert.deepEqual(body.input, [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
    { type: 'function_call', call_id: 'old', name: H('read_file'), arguments: '{"file":"a"}' },
    { type: 'function_call_output', call_id: 'old', output: 'contents' },
  ])
  assert.deepEqual(body.tools.map(entry => entry.name), [H('read_file'), ...OFFICIAL])
  assert.equal(body.tools[0].description, 'Caller\u00a0tool')
  assert.deepEqual(body.tools[0].parameters, tool('read_file').function.parameters)
  for (const entry of body.tools.slice(1)) { assert.equal(entry.type, 'function'); assert.equal(entry.function, undefined); assert.equal(entry.strict, undefined) }
  assert.deepEqual(body.tools.find(entry => entry.name === 'shell'), api.officialTool('flat', 'shell', 'linux'))
  assert.match(body.tools.find(entry => entry.name === 'shell').description, /Commands run on Linux using bash\./)
  assert.ok(!JSON.stringify(body).includes('read_file'), 'the caller vocabulary never reaches the wire')
  // Deterministic for the same input, so prompt caching still hits.
  assert.deepEqual(api.buildOpenCodeWire(input, models.responses, {}, wireOptions).body, body)
})

test('Responses instructions: prompt and note added once, an existing official prompt kept, later system turns stay in input', () => {
  const bare = api.buildOpenCodeWire(request('responses'), models.responses, {}, wireOptions).body
  assert.equal(bare.instructions, api.officialSystemPrompt('qa-free', { directory: '/home/qa', platform: 'linux', now: NOW }) + '\n\n' + api.placeholderNote(OFFICIAL))
  assert.equal(bare.reasoning, undefined)
  // Already present (OpenCode's own prompt): not prepended again.
  const own = api.OFFICIAL_PROMPT_MARKER + ' Own prompt.'
  const kept = api.buildOpenCodeWire(request('responses', { messages: [{ role: 'system', content: own }, { role: 'user', content: 'hi' }] }), models.responses, {}, wireOptions).body.instructions
  assert.ok(kept.startsWith(own + '\n\n'))
  // A system turn after the conversation began stays a developer item; the stated directory still counts.
  const late = api.buildOpenCodeWire(request('responses', { messages: [{ role: 'user', content: 'Working directory: /stated/dir' }, { role: 'system', content: 'late note' }] }), models.responses, {}, wireOptions).body
  assert.ok(late.instructions.includes('  Working directory: /stated/dir\n'))
  assert.deepEqual(late.input[1], { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'late note' }] })
  // Thinking disabled: effort none and no summary request.
  assert.deepEqual(api.buildOpenCodeWire(request('responses', { enable_thinking: false }), models.responses, {}, wireOptions).body.reasoning, { effort: 'none' })
  // Responses has no stop sequences: refused with a bilingual 400, before any upstream call.
  assert.throws(() => api.buildOpenCodeWire(request('responses', { stop: ['END'] }), models.responses, {}, wireOptions), error => error.status === 400 && /stop/.test(error.message))
})

test('Messages body: system carries the prompt, caller system and note; Anthropic-shaped handles and official tools, thinking and choice', () => {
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
  const prompt = api.officialSystemPrompt('qa-free', { directory: '/home/qa', platform: 'linux', now: NOW })
  assert.equal(body.system, prompt + '\n\nYou are an agent.\n\n' + api.placeholderNote(OFFICIAL))
  assert.deepEqual(body.messages, [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'old', name: H('read_file'), input: { file: 'a' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'old', content: 'contents' }] },
  ])
  assert.deepEqual(body.tools.map(entry => entry.name), [H('read_file'), ...OFFICIAL])
  for (const entry of body.tools.slice(1)) assert.deepEqual(Object.keys(entry).sort(), ['description', 'input_schema', 'name'])
  // No system message: the prompt and note alone are the system prompt.
  const bare = api.buildOpenCodeWire(request('messages', { enable_thinking: false, temperature: 0.3 }), models.messages, {}, wireOptions).body
  assert.equal(bare.system, prompt + '\n\n' + api.placeholderNote(OFFICIAL))
  assert.deepEqual(bare.thinking, { type: 'disabled' }); assert.equal(bare.temperature, 0.3); assert.equal(bare.tool_choice, undefined)
  // An explicit tool is named by its handle (tool_choice none is covered below).
  assert.deepEqual(api.buildOpenCodeWire(request('messages', { tools: [tool('read_file')], tool_choice: { type: 'function', function: { name: 'read_file' } } }), models.messages, {}, wireOptions).body.tool_choice, { type: 'tool', name: H('read_file') })
  // A non-reasoning model sends no thinking field at all.
  assert.equal(api.buildOpenCodeWire(request('messages', { enable_thinking: false }), { ...models.messages, reasoning: false }, {}, wireOptions).body.thinking, undefined)
})

test('tool_choice none withholds client tools on every protocol, offers only the official set and keeps history', async () => {
  const names = (protocol, body) => protocol === 'chat-completions' ? body.tools.map(entry => entry.function.name) : body.tools.map(entry => entry.name)
  const history = [{ role: 'user', content: 'hello' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'old', type: 'function', function: { name: 'read_file', arguments: '{"file":"a"}' } }] },
    { role: 'tool', tool_call_id: 'old', content: 'contents' }, { role: 'user', content: 'now answer' }]
  for (const protocol of PROTOCOLS) {
    const input = request(protocol, { tools: [tool('read_file'), tool('read')], tool_choice: 'none', messages: history })
    const { body } = api.buildOpenCodeWire(input, models[protocol], {}, wireOptions)
    assert.deepEqual(names(protocol, body), OFFICIAL, protocol)
    // The Responses wire always names a choice, as the client does.
    assert.equal(body.tool_choice, protocol === 'responses' ? 'auto' : undefined, protocol)
    assert.ok(!JSON.stringify(body.tools).includes('Caller'), protocol)
    const serialized = JSON.stringify(body)
    assert.ok(serialized.includes('contents'), `${protocol}: history kept`)
    // The model answers: a normal reply, not a 502.
    const answered = await forward(protocol, { stream: false, tools: [tool('read_file')], tool_choice: 'none', messages: history }, turn(protocol, { text: 'answer' }))
    assert.equal(answered.result.success, true, answered.result.error)
    assert.equal(answered.result.body.choices[0].message.content, 'answer')
    assert.deepEqual(names(protocol, answered.seen[0].body), OFFICIAL, protocol)
    // A call to an official tool is dropped and ends with stop.
    const dropped = await forward(protocol, { stream: true, tools: [tool('read_file')], tool_choice: 'none' }, turn(protocol, { calls: [{ name: 'read', arguments: '{"filePath":"x"}' }] }))
    const completion = await collect(dropped.result)
    assert.equal(completion.choices[0].finish_reason, 'stop', protocol)
    assert.equal(completion.choices[0].message.content, api.OPENCODE_PLACEHOLDER_NOTE, protocol)
  }
  // Without tool_choice none, client tools are offered (as handles) before the official set.
  assert.deepEqual(names('responses', api.buildOpenCodeWire(request('responses', { tools: [tool('read_file')] }), models.responses, {}, wireOptions).body), [H('read_file'), ...OFFICIAL])
})

test('a caller tool named like an official one travels as a handle on every protocol and is restored in the reply', async () => {
  const input = { tools: [tool('read')], tool_choice: { type: 'function', function: { name: 'read' } },
    messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'old', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', content: 'previous', tool_call_id: 'old' }, { role: 'user', content: 'hello' }] }
  const responses = api.buildOpenCodeWire(request('responses', input), models.responses, {}, wireOptions).body
  assert.deepEqual(responses.tools.map(entry => entry.name), [H('read'), ...OFFICIAL])
  assert.deepEqual(responses.tool_choice, { type: 'function', name: H('read') })
  assert.equal(responses.input.find(item => item.type === 'function_call').name, H('read'))
  const messages = api.buildOpenCodeWire(request('messages', input), models.messages, {}, wireOptions).body
  assert.deepEqual(messages.tools.map(entry => entry.name), [H('read'), ...OFFICIAL])
  assert.deepEqual(messages.tool_choice, { type: 'tool', name: H('read') })
  for (const protocol of PROTOCOLS) {
    const result = await api.forwardOpenCodeCompletion(request(protocol, { ...input, stream: false }), {}, undefined, 5000, {
      resolve: async () => models[protocol], wire: wireOptions,
      fetch: async () => new Response(turn(protocol, { calls: [{ name: H('read'), arguments: '{"file":"a.txt"}' }] })) })
    assert.equal(result.success, true, result.error)
    assert.equal(result.body.choices[0].message.tool_calls[0].function.name, 'read', protocol)
  }
  // A declaration that is exactly the official definition keeps the official name and is not added twice.
  const official = api.buildOpenCodeWire(request('chat-completions', { tools: [api.officialTool('chat', 'read', 'linux')] }), models['chat-completions'], {}, wireOptions).body
  assert.deepEqual(official.tools.map(entry => entry.function.name), ['read', ...OFFICIAL.filter(name => name !== 'read')])
  assert.ok(official.messages[0].content.endsWith(api.placeholderNote(OFFICIAL.filter(name => name !== 'read'))))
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

test('client tool calls are restored; official-only turns end with stop and a note; undeclared tools fail with 502', async () => {
  for (const protocol of PROTOCOLS) for (const stream of [false, true]) {
    const label = `${protocol} stream=${stream}`
    const called = await forward(protocol, { stream, tools: [tool('read_file')] }, turn(protocol, { calls: [{ name: H('read_file'), arguments: '{"file":"a.txt"}' }] }))
    assert.equal(called.result.success, true, label)
    const completion = await collect(called.result)
    assert.equal(completion.choices[0].finish_reason, 'tool_calls', label)
    assert.deepEqual(completion.choices[0].message.tool_calls.map(call => [call.function.name, call.function.arguments]), [['read_file', '{"file":"a.txt"}']], label)
    assert.ok(completion.choices[0].message.tool_calls[0].id, label)
    // Mixed official and client calls: only the client call survives.
    const mixed = await collect((await forward(protocol, { stream, tools: [tool('read_file')] },
      turn(protocol, { calls: [{ name: 'shell', arguments: '{"command":"ls"}' }, { name: H('read_file'), arguments: '{"file":"b"}' }] }))).result)
    assert.deepEqual(mixed.choices[0].message.tool_calls.map(call => call.function.name), ['read_file'], label)
    // Official tools only, no text: finish becomes stop with the bilingual note.
    const dropped = await collect((await forward(protocol, { stream }, turn(protocol, { calls: [{ name: 'shell', arguments: '{"command":"ls"}' }] }))).result)
    assert.equal(dropped.choices[0].finish_reason, 'stop', label)
    assert.equal(dropped.choices[0].message.tool_calls, undefined, label)
    assert.equal(dropped.choices[0].message.content, api.OPENCODE_PLACEHOLDER_NOTE, label)
    // Placeholder after text: stop without the note.
    const quiet = await collect((await forward(protocol, { stream }, turn(protocol, { text: 'Partial', calls: [{ name: 'grep', arguments: '{"pattern":"x"}' }] }))).result)
    assert.equal(quiet.choices[0].finish_reason, 'stop', label); assert.equal(quiet.choices[0].message.content, 'Partial', label)
    // A tool neither the caller nor the official set declares: 502, no tool executed.
    const failure = await forward(protocol, { stream, tools: [tool('read_file')] }, turn(protocol, { calls: [{ name: 'other_tool', arguments: '{"command":"rm"}' }] }))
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
      const wantsTool = JSON.stringify(body.tools || []).includes(H('read_file'))
      return new Response(chunked(turn(protocol, wantsTool ? { calls: [{ name: H('read_file'), arguments: '{"file":"x"}' }] } : { text: '回答 OK', reasoning: 'thought' })))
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
        const system = protocol === 'responses' ? upstream.body.instructions : upstream.body.system
        assert.ok(system.startsWith('You are an AI agent running in OpenCode'), protocol); assert.ok(system.includes('\n\nAgent\n\n'), protocol)
        assert.equal(upstream.headers.Authorization, 'Bearer public'); assert.equal(upstream.headers['x-api-key'], undefined)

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
        // The client's own beta flag, never the caller's.
        assert.equal(sent.headers['anthropic-beta'], protocol === 'messages' ? 'interleaved-thinking-2025-05-14' : undefined)
        assert.equal(sent.headers['anthropic-version'], undefined)
      }
    }
    const log = proxy.api.state.requests.at(-1)
    assert.equal(log.providerId, 'opencode-free')
  } finally { await proxy.close() }
})
