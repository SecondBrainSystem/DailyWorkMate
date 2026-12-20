// Inbound /v1/responses through the real proxy: middleware (auth), routes, dispatch, the Kilo free
// transport and the Responses converters; only the upstream HTTP call and the catalogue are mocked.
import test, { before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { startFreeProxy } from '../fixtures/free-proxy.cjs'

const transportFetch = globalThis.fetch
const KILO_URL = 'https://ai-gateway.kilo.ai/api/v1/chat/completions'
const model = { id: 'kilo-free/test/free', apiModel: 'test/free', name: 'Kilo Test', parameters: ['tools', 'max_tokens', 'reasoning'],
  contextLimit: 10000, outputLimit: 1000, toolCall: true, vision: false, reasoning: true }
const PATCH = '*** Begin Patch\n*** Update File: src/add.js\n@@\n-export const add = (a, b) => a - b\n+export const add = (a, b) => a + b\n*** End Patch\n'
const frame = data => 'data: ' + JSON.stringify(data) + '\n\n'
const choice = (delta, finish = null) => frame({ id: 'up', created: 1, model: 'test/free', choices: [{ index: 0, delta, finish_reason: finish }] })
const usage = frame({ id: 'up', created: 1, model: 'test/free', choices: [], usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 } })

/** Upstream Chat SSE bodies by mode. */
function upstreamBody(mode) {
  if (mode === 'reasoning') {
    return choice({ role: 'assistant', reasoning_content: 'Think ' }) + choice({ reasoning_content: 'first.' })
      + choice({ content: 'Hello ' }) + choice({ content: 'there.' }) + choice({}, 'stop') + usage + 'data: [DONE]\n\n'
  }
  if (mode === 'tools') {
    const args = JSON.stringify({ input: PATCH })
    return choice({ role: 'assistant', content: 'Fixing add().' })
      + choice({ tool_calls: [{ index: 0, id: 'call_patch', type: 'function', function: { name: 'apply_patch', arguments: args.slice(0, 12) } }] })
      + choice({ tool_calls: [{ index: 0, function: { arguments: args.slice(12, 60) } }] })
      + choice({ tool_calls: [{ index: 0, function: { arguments: args.slice(60) } }] })
      + choice({ tool_calls: [{ index: 1, id: 'call_test', type: 'function', function: { name: 'shell', arguments: '{"command":["npm","test"]}' } }] })
      + choice({}, 'tool_calls') + usage + 'data: [DONE]\n\n'
  }
  if (mode === 'burst') {
    return Array.from({ length: 5000 }, (_value, index) => choice({ content: String(index).padStart(20, '0') })).join('') + choice({}, 'stop') + usage + 'data: [DONE]\n\n'
  }
  if (mode === 'broken') return choice({ role: 'assistant', content: 'partial' }) + frame({ error: { message: 'upstream exploded', code: 'overloaded' } })
  return choice({ role: 'assistant', content: '回答 OK' }) + choice({}, 'stop') + usage + 'data: [DONE]\n\n'
}

let proxy, calls, mode
before(async () => {
  proxy = await startFreeProxy(path.resolve('tmp/qa/responses-route'))
  test.mock.method(proxy.api.KiloFreeModelCatalogue.prototype, 'get', async () => ({ models: [model], stale: false, updatedAt: 1000 }))
  test.mock.method(proxy.api.OpenCodeFreeModelCatalogue.prototype, 'get', async () => ({ models: [], stale: false, updatedAt: 1000 }))
  test.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, KILO_URL)
    calls.push({ url, body: JSON.parse(init.body), headers: init.headers })
    assert.ok(!JSON.stringify(init.headers).includes(proxy.key), 'Local API key must not reach upstream')
    if (mode === 'limited') return new Response(JSON.stringify({ error: { message: 'Limited' } }), { status: 429, headers: { 'Retry-After': '60' } })
    return new Response(upstreamBody(mode), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
  })
})
beforeEach(() => { calls = []; mode = 'text' })
after(async () => { await proxy?.close() })

const post = (body, headers = {}) => transportFetch(proxy.endpoint + '/v1/responses', {
  method: 'POST', headers: { Authorization: 'Bearer ' + proxy.key, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
})
/** Responses SSE → events, checking each `event:` line names its data's type. */
const events = text => text.split('\n\n').filter(Boolean).map(block => {
  const [eventLine, dataLine] = block.split('\n')
  const data = JSON.parse(dataLine.slice('data: '.length))
  assert.equal(eventLine, `event: ${data.type}`)
  return data
})

test('authentication and API key checks match /v1/chat/completions', async () => {
  for (const headers of [{}, { Authorization: 'Bearer wrong-key' }]) {
    const response = await transportFetch(proxy.endpoint + '/v1/responses', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ model: model.id, input: 'hi' }),
    })
    assert.equal(response.status, 401)
    assert.ok((await response.json()).error.code.endsWith('api_key'))
  }
  assert.equal(calls.length, 0)
  const before = proxy.api.state.keyUses.length
  const ok = await post({ model: model.id, input: 'hi' })
  assert.equal(ok.status, 200); await ok.text()
  assert.equal(proxy.api.state.keyUses.length, before + 1, 'a valid key records its use')
  const viaHeader = await transportFetch(proxy.endpoint + '/v1/responses', {
    method: 'POST', headers: { 'X-API-Key': proxy.key, 'Content-Type': 'application/json' }, body: JSON.stringify({ model: model.id, input: 'hi' }),
  })
  assert.equal(viaHeader.status, 200); await viaHeader.text()
})

test('a long reply delivered in one burst is streamed to its completed event', async () => {
  mode = 'burst'
  const list = events(await (await post({ model: model.id, input: 'hi', stream: true })).text())
  assert.equal(list.at(-1).type, 'response.completed')
  assert.equal(list.filter(event => event.type === 'response.output_text.delta').map(event => event.delta).join('').length, 100_000)
  assert.deepEqual([list.at(-1).response.usage.input_tokens, list.at(-1).response.usage.output_tokens], [11, 4])
})

test('a WebSocket upgrade is answered 426 so the client falls back to HTTP', async () => {
  const response = await new Promise((resolve, reject) => {
    const request = http.request(proxy.endpoint + '/v1/responses', { method: 'GET', headers: {
      Authorization: 'Bearer ' + proxy.key, Connection: 'Upgrade', Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
    } })
    request.on('response', res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }))
    })
    request.on('upgrade', () => reject(new Error('the proxy must not accept a WebSocket upgrade')))
    request.on('error', reject)
    request.end()
  })
  assert.equal(response.status, 426)
  assert.equal(response.body.error.code, 'websocket_not_supported')
  assert.match(response.body.error.message, /WebSocket.* \/ /)
  assert.equal(calls.length, 0)
})

test('previous_response_id and other invalid requests are refused with a bilingual OpenAI 400', async () => {
  for (const [body, param] of [
    [{ model: model.id, input: 'hi', previous_response_id: 'resp_1' }, 'previous_response_id'],
    [{ model: model.id, input: 'hi', tools: [{ type: 'local_shell' }] }, 'tools[0]'],
    [{ input: 'hi' }, 'model'],
  ]) {
    const response = await post(body)
    assert.equal(response.status, 400)
    const { error } = await response.json()
    assert.equal(error.type, 'invalid_request_error')
    assert.equal(error.param, param)
    assert.match(error.message, / \/ /)
  }
  assert.equal(calls.length, 0)
})

test('non-streaming text returns a Responses object and logs the request as /v1/responses', async () => {
  const response = await post({ model: model.id, instructions: 'Be brief.', input: 'hello', store: false })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.object, 'response')
  assert.match(body.id, /^resp_/)
  assert.equal(body.status, 'completed')
  assert.deepEqual(body.output.map(item => item.type), ['message'])
  assert.equal(body.output[0].content[0].text, '回答 OK')
  assert.equal(body.usage.total_tokens, 15)
  assert.deepEqual(calls[0].body.messages.slice(0, 2), [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'hello' }])
  assert.equal(calls[0].body.model, model.apiModel)
  const log = proxy.api.state.requests.at(-1)
  assert.equal(log.url, '/v1/responses')
  assert.equal(log.status, 'success')
  assert.equal(log.providerId, 'kilo-free')
  assert.equal(log.actualModel, model.apiModel)
  assert.equal(log.userInput, 'hello')
  assert.equal(proxy.api.state.requests.filter(entry => entry.url === '/v1/responses').length >= 1, true)
})

test('streaming reasoning and text emit the Responses events in order', async () => {
  mode = 'reasoning'
  const response = await post({ model: model.id, input: 'hello', stream: true, reasoning: { effort: 'low' } })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /text\/event-stream/)
  const list = events(await response.text())
  assert.deepEqual(list.map(event => event.type), [
    'response.created', 'response.in_progress',
    'response.output_item.added', 'response.reasoning_summary_part.added',
    'response.reasoning_summary_text.delta', 'response.reasoning_summary_text.delta',
    'response.reasoning_summary_text.done', 'response.reasoning_summary_part.done', 'response.output_item.done',
    'response.output_item.added', 'response.content_part.added',
    'response.output_text.delta', 'response.output_text.delta',
    'response.output_text.done', 'response.content_part.done', 'response.output_item.done',
    'response.completed',
  ])
  assert.deepEqual(list.map(event => event.sequence_number), list.map((_, index) => index))
  const completed = list.at(-1).response
  assert.deepEqual(completed.output.map(item => item.type), ['reasoning', 'message'])
  assert.equal(completed.output[0].summary[0].text, 'Think first.')
  assert.equal(completed.output[1].content[0].text, 'Hello there.')
  assert.equal(completed.usage.total_tokens, 15)
  assert.equal(calls[0].body.stream, true)
  const log = proxy.api.state.requests.at(-1)
  assert.equal(log.url, '/v1/responses'); assert.equal(log.isStream, true); assert.equal(log.status, 'success')
  assert.equal(proxy.api.state.tokens.at(-1)[1], 15)
})

test('a Codex tool turn: history and custom tools reach upstream as Chat, calls come back as custom_tool_call and function_call', async () => {
  mode = 'tools'
  const codex = JSON.parse(readFileSync(new URL('../fixtures/responses/codex-cli-request.json', import.meta.url), 'utf8'))
  const body = {
    ...codex,
    model: model.id,
    stream: true,
    // Under GPT-5 Codex offers apply_patch as a custom tool instead of the fixture's function one.
    // The fixture's web_search tool is left out: Kilo free models refuse search.
    tools: [...codex.tools.filter(tool => tool.name !== 'apply_patch' && tool.type !== 'web_search'), { type: 'custom', name: 'apply_patch', description: 'Edit files with a patch.', format: { type: 'grammar', syntax: 'lark', definition: 'start: begin_patch hunk+ end_patch' } }],
    input: [
      ...codex.input,
      { type: 'custom_tool_call', call_id: 'call_old_patch', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch\n' },
      { type: 'custom_tool_call_output', call_id: 'call_old_patch', output: 'Success.' },
    ],
  }
  const response = await post(body)
  assert.equal(response.status, 200)
  const list = events(await response.text())

  const sent = calls[0].body
  const patchTool = sent.tools.find(tool => tool.function.name === 'apply_patch')
  assert.deepEqual(Object.keys(patchTool.function.parameters.properties), ['input'])
  assert.match(patchTool.function.description, /lark grammar/)
  const toolMessages = sent.messages.filter(message => message.role === 'tool').map(message => message.tool_call_id)
  assert.deepEqual(toolMessages, ['call_tests1', 'call_cat1', 'call_old_patch'])
  const oldPatch = sent.messages.find(message => message.tool_calls?.some(call => call.id === 'call_old_patch'))
  assert.deepEqual(JSON.parse(oldPatch.tool_calls[0].function.arguments), { input: '*** Begin Patch\n*** End Patch\n' })
  assert.ok(!JSON.stringify(sent).includes('encrypted_content'))

  assert.deepEqual(list.map(event => event.type).filter((type, index, all) => type !== all[index - 1]), [
    'response.created', 'response.in_progress',
    'response.output_item.added', 'response.content_part.added', 'response.output_text.delta',
    'response.output_text.done', 'response.content_part.done', 'response.output_item.done',
    'response.output_item.added', 'response.custom_tool_call_input.delta', 'response.custom_tool_call_input.done', 'response.output_item.done',
    'response.output_item.added', 'response.function_call_arguments.delta', 'response.function_call_arguments.done', 'response.output_item.done',
    'response.completed',
  ])
  assert.equal(list.filter(event => event.type === 'response.custom_tool_call_input.delta').map(event => event.delta).join(''), PATCH)
  const output = list.at(-1).response.output
  assert.deepEqual(output.map(item => [item.type, item.call_id, item.name]), [
    ['message', undefined, undefined], ['custom_tool_call', 'call_patch', 'apply_patch'], ['function_call', 'call_test', 'shell'],
  ])
  assert.equal(output[1].input, PATCH)
  assert.equal(output[2].arguments, '{"command":["npm","test"]}')

  // Same turn without streaming.
  calls = []
  const plain = await (await post({ ...body, stream: false })).json()
  assert.deepEqual(plain.output.map(item => item.type), ['message', 'custom_tool_call', 'function_call'])
  assert.equal(plain.output[1].input, PATCH)
})

test('an upstream 429 keeps its status and Retry-After, as on /v1/chat/completions', async () => {
  mode = 'limited'
  for (const stream of [false, true]) {
    const response = await post({ model: model.id, input: 'hi', stream })
    assert.equal(response.status, 429)
    assert.equal(response.headers.get('retry-after'), '60')
    assert.match((await response.json()).error.message, /Limited/)
    assert.equal(proxy.api.state.requests.at(-1).url, '/v1/responses')
    assert.equal(proxy.api.state.requests.at(-1).status, 'error')
  }
})

test('an error in the middle of a stream ends it with response.failed', async () => {
  mode = 'broken'
  const response = await post({ model: model.id, input: 'hi', stream: true })
  const list = events(await response.text())
  assert.equal(list[0].type, 'response.created')
  const last = list.at(-1)
  assert.equal(last.type, 'response.failed')
  assert.match(last.response.error.message, /upstream exploded/)
  assert.equal(list.filter(event => event.type === 'response.failed').length, 1)
  const log = proxy.api.state.requests.at(-1)
  assert.equal(log.url, '/v1/responses')
  assert.equal(log.status, 'error')
})
