import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Readable, type Transform } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { ModelFeatureError } from '../../src/main/proxy/modelFeatures.ts'
import { SEARCH_OFFERED } from '../../src/main/proxy/types.ts'
import { awaitFirstOutput } from '../../src/main/proxy/firstOutput.ts'
import {
  chatRequestToResponses,
  chatResponseToResponses,
  customToolInput,
  responsesCustomToolNames,
  responsesNamespacedTools,
  responsesRequestToChat,
  responsesResponseToChat,
  responsesToolSearch,
} from '../../src/main/proxy/protocol/responses.ts'
import { createCustomInputReader, createOpenAISseToResponsesStream, createResponsesToOpenAIStream } from '../../src/main/proxy/protocol/responsesStream.ts'

const fixtures = fileURLToPath(new URL('../fixtures/responses/', import.meta.url))
const fixture = (name: string) => readFileSync(fixtures + name, 'utf8')
const json = (name: string) => JSON.parse(fixture(name))

/** Feeds `input` through the transform in small byte chunks (splitting UTF-8 and SSE frames). */
async function run(transform: Transform, input: string, chunkSize = 7): Promise<string> {
  const bytes = Buffer.from(input, 'utf8')
  const chunks: Buffer[] = []
  for (let i = 0; i < bytes.length; i += chunkSize) chunks.push(bytes.subarray(i, i + chunkSize))
  const output: string[] = []
  transform.on('data', chunk => output.push(chunk.toString()))
  const done = new Promise<void>((resolve, reject) => {
    transform.on('end', resolve)
    transform.on('error', reject)
  })
  Readable.from(chunks).pipe(transform)
  await done
  return output.join('')
}

function sseData(text: string): any[] {
  return text.split(/\n\n/).map(block => block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n'))
    .filter(Boolean).map(data => (data === '[DONE]' ? '[DONE]' : JSON.parse(data)))
}

/** Folds Chat SSE into what a client would see. */
function foldChat(text: string) {
  const result = { content: '', reasoning: '', tools: [] as Array<{ id?: string; name: string; arguments: string }>, finish: '', usage: undefined as any, error: undefined as any, done: false }
  for (const data of sseData(text)) {
    if (data === '[DONE]') { result.done = true; continue }
    if (data.error) { result.error = data.error; continue }
    if (data.usage) result.usage = data.usage
    const choice = data.choices?.[0]
    if (!choice) continue
    const delta = choice.delta || {}
    if (delta.content) result.content += delta.content
    if (delta.reasoning_content) result.reasoning += delta.reasoning_content
    for (const call of delta.tool_calls || []) {
      const index = call.index || 0
      const previous = result.tools[index] || { name: '', arguments: '' }
      result.tools[index] = {
        ...(call.id || previous.id ? { id: call.id || previous.id } : {}),
        name: previous.name + (call.function?.name || ''),
        arguments: previous.arguments + (call.function?.arguments || ''),
      }
    }
    if (choice.finish_reason) result.finish = choice.finish_reason
  }
  return result
}

function assertBilingual400(fn: () => unknown, pattern: RegExp) {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ModelFeatureError)
    assert.equal(error.status, 400)
    assert.match(error.message, /不支持|必须|缺少|不能/)
    assert.match(error.message, / \/ /)
    assert.match(error.message, pattern)
    return true
  })
}

// ---------------------------------------------------------------------------
// Inbound requests
// ---------------------------------------------------------------------------

test('a typical Codex CLI request converts to a Chat request', () => {
  const body = json('codex-cli-request.json')
  const snapshot = structuredClone(body)
  const chat = responsesRequestToChat(body)
  assert.deepEqual(body, snapshot, 'input must not be mutated')

  assert.equal(chat.model, 'gpt-5-codex')
  assert.equal(chat.stream, true)
  assert.equal(chat.parallel_tool_calls, false)
  assert.equal(chat.reasoning_effort, 'medium')
  assert.equal(chat.tool_choice, 'auto')
  assert.equal(chat.web_search, true)
  assert.deepEqual(chat.tools?.map(tool => tool.function.name), ['shell', 'update_plan', 'apply_patch'])
  assert.equal((chat.tools?.[0].function as any).strict, false)

  assert.deepEqual(chat.messages.map(message => message.role), ['system', 'system', 'user', 'user', 'assistant', 'tool', 'assistant', 'tool'])
  assert.match(String(chat.messages[0].content), /^You are Codex/)
  assert.match(String(chat.messages[1].content), /permissions instructions/)
  const firstTurn = chat.messages[4]
  assert.equal(firstTurn.content, null)
  assert.equal(firstTurn.reasoning_content, '**Running tests**\n\nI should run the test suite first.')
  assert.deepEqual(firstTurn.tool_calls, [{ id: 'call_tests1', type: 'function', function: { name: 'shell', arguments: '{"command":["bash","-lc","npm test"],"workdir":"/home/dev/project","timeout_ms":120000}' } }])
  assert.equal(chat.messages[5].tool_call_id, 'call_tests1')
  assert.match(String(chat.messages[5].content), /1 failing/)
  assert.equal(chat.messages[6].content, 'One test fails in add(). Let me look at the source.')
  assert.equal(chat.messages[6].tool_calls?.[0].id, 'call_cat1')
  assert.doesNotMatch(JSON.stringify(chat), /encrypted|gAAAAAB|prompt_cache_key|verbosity/)
})

test('request round trip keeps text, multi-turn tools, parallel tools, images and json_schema', () => {
  const body = {
    model: 'gpt-5',
    instructions: 'Be brief.',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'Weather in Paris and Tokyo?' }, { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'low' }] },
      { type: 'function_call', call_id: 'call_a', name: 'get_weather', arguments: '{"city":"Paris"}' },
      { type: 'function_call', call_id: 'call_b', name: 'get_weather', arguments: '{"city":"Tokyo"}' },
      { type: 'function_call_output', call_id: 'call_a', output: 'sunny' },
      { type: 'function_call_output', call_id: 'call_b', output: [{ type: 'input_text', text: 'rain' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Paris is sunny, Tokyo rainy.' }] },
      { type: 'message', role: 'developer', content: 'Answer in JSON from now on.' },
      { type: 'message', role: 'user', content: 'Summarize.' },
    ],
    tools: [{ type: 'function', name: 'get_weather', description: 'Weather', parameters: { type: 'object', properties: { city: { type: 'string' } } }, strict: true }],
    tool_choice: { type: 'function', name: 'get_weather' },
    reasoning: { effort: 'minimal' },
    max_output_tokens: 256,
    temperature: 0.2,
    top_p: 0.9,
    text: { format: { type: 'json_schema', name: 'summary', schema: { type: 'object', properties: { text: { type: 'string' } } }, strict: true } },
    stream: false,
  }
  const chat = responsesRequestToChat(body)
  assert.equal(chat.reasoning_effort, 'low', 'minimal maps to low')
  assert.equal(chat.max_tokens, 256)
  assert.deepEqual(chat.tool_choice, { type: 'function', function: { name: 'get_weather' } })
  assert.deepEqual(chat.response_format, { type: 'json_schema', json_schema: { name: 'summary', schema: { type: 'object', properties: { text: { type: 'string' } } }, strict: true } })
  assert.equal(chat.messages[2].tool_calls?.length, 2, 'consecutive function_call items merge into one assistant message')
  assert.equal(chat.messages[4].content, 'rain')
  assert.deepEqual(chat.messages[1].content, [
    { type: 'text', text: 'Weather in Paris and Tokyo?' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'low' } },
  ])

  const upstream = chatRequestToResponses(chat, 'gpt-5-upstream')
  assert.equal(upstream.model, 'gpt-5-upstream')
  assert.equal(upstream.instructions, 'Be brief.')
  assert.equal(upstream.store, false)
  assert.equal(upstream.max_output_tokens, 256)
  assert.deepEqual(upstream.reasoning, { effort: 'low' })
  assert.deepEqual(upstream.tool_choice, { type: 'function', name: 'get_weather' })
  assert.deepEqual((upstream.input as any[]).map(item => item.type + ':' + (item.role || '')), [
    'message:user', 'function_call:', 'function_call:', 'function_call_output:', 'function_call_output:', 'message:assistant', 'message:developer', 'message:user',
  ])

  assert.deepEqual(responsesRequestToChat(upstream), { ...chat, model: 'gpt-5-upstream' })
})

test('Chat reasoning effort, web search and json_object map to Responses fields', () => {
  const upstream = chatRequestToResponses({
    model: 'x', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'max', web_search: true, response_format: { type: 'json_object' }, max_completion_tokens: 9,
  }, 'gpt-5')
  assert.deepEqual(upstream.reasoning, { effort: 'xhigh' })
  assert.deepEqual(upstream.tools, [{ type: 'web_search' }])
  assert.deepEqual(upstream.text, { format: { type: 'json_object' } })
  assert.equal(upstream.max_output_tokens, 9)
  assert.equal(upstream.instructions, undefined)
  assert.throws(() => chatRequestToResponses({ model: 'x', messages: [{ role: 'user', content: 'hi' }], stop: ['END'] }, 'gpt-5'), ModelFeatureError)
})

test('stateful and unsupported Responses features are refused with a bilingual 400', () => {
  const base = { model: 'gpt-5', input: 'hi' }
  assertBilingual400(() => responsesRequestToChat({ ...base, previous_response_id: 'resp_1' }), /previous_response_id/)
  assertBilingual400(() => responsesRequestToChat({ ...base, input: [{ type: 'item_reference', id: 'msg_1' }] }), /item_reference/)
  assertBilingual400(() => responsesRequestToChat({ ...base, conversation: 'conv_1' }), /conversation/)
  assertBilingual400(() => responsesRequestToChat({ ...base, tools: [{ type: 'file_search', vector_store_ids: ['vs'] }] }), /file_search/)
  assertBilingual400(() => responsesRequestToChat({ ...base, tools: [{ type: 'local_shell' }] }), /local_shell/)
  assertBilingual400(() => responsesRequestToChat({ ...base, tools: [{ type: 'custom' }] }), /name/)
  assertBilingual400(() => responsesRequestToChat({ ...base, input: [{ type: 'local_shell_call', call_id: 'c' }] }), /local_shell_call/)
  assertBilingual400(() => responsesRequestToChat({ ...base, reasoning: { effort: 'extreme' } }), /reasoning\.effort/)
  assertBilingual400(() => responsesRequestToChat({ model: 'gpt-5', input: [] }), /input/)
  assertBilingual400(() => responsesRequestToChat({ input: 'hi' }), /model/)
  assertBilingual400(() => responsesRequestToChat('nope'), /JSON/)
})

test('a plain string input becomes one user message and web_search alone is not a function tool', () => {
  const chat = responsesRequestToChat({ model: 'gpt-5', input: 'hello', tools: [{ type: 'web_search_preview' }], tool_choice: 'auto' })
  assert.deepEqual(chat.messages, [{ role: 'user', content: 'hello' }])
  assert.equal(chat.web_search, true)
  assert.equal(chat.tools, undefined)
  assert.equal(chat.tool_choice, undefined)
})

// ---------------------------------------------------------------------------
// Non-streaming responses
// ---------------------------------------------------------------------------

test('non-streaming round trip keeps reasoning, text, tool calls and usage', () => {
  const chat = {
    id: 'chatcmpl-1', object: 'chat.completion', created: 100, model: 'm',
    choices: [{ index: 0, finish_reason: 'tool_calls', message: {
      role: 'assistant', content: 'Checking.', reasoning_content: 'Think.',
      tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }, { id: 'call_b', type: 'function', function: { name: 'g', arguments: '{}' } }],
    } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 3 } },
  }
  const response = chatResponseToResponses(chat, 'm', 'resp_abc')
  assert.equal(response.id, 'resp_abc')
  assert.equal(response.object, 'response')
  assert.equal(response.status, 'completed')
  assert.deepEqual((response.output as any[]).map(item => item.type), ['reasoning', 'message', 'function_call', 'function_call'])
  assert.deepEqual(response.usage, { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 2 }, output_tokens_details: { reasoning_tokens: 3 } })

  const back = responsesResponseToChat(response, 'm') as any
  assert.deepEqual(back.choices[0], chat.choices[0])
  assert.deepEqual(back.usage, chat.usage)
})

test('non-streaming length and error map to incomplete and failed', () => {
  const truncated = chatResponseToResponses({ choices: [{ message: { content: 'abc' }, finish_reason: 'length' }] }, 'm', 'resp_1')
  assert.equal(truncated.status, 'incomplete')
  assert.deepEqual(truncated.incomplete_details, { reason: 'max_output_tokens' })
  assert.equal((responsesResponseToChat(truncated, 'm') as any).choices[0].finish_reason, 'length')

  const failed = chatResponseToResponses({ error: { message: 'boom' } }, 'm', 'resp_2')
  assert.equal(failed.status, 'failed')
  assert.deepEqual(failed.error, { code: 'server_error', message: 'boom' })
  assert.throws(() => responsesResponseToChat(failed, 'm'), /boom/)
})

// ---------------------------------------------------------------------------
// Upstream decoder: Responses SSE → Chat SSE
// ---------------------------------------------------------------------------

test('decoder turns a Responses text stream into Chat chunks with usage', async () => {
  const folded = foldChat(await run(createResponsesToOpenAIStream('gpt-5'), fixture('upstream-text.sse')))
  assert.equal(folded.content, 'Hello, 世界!')
  assert.equal(folded.finish, 'stop')
  assert.equal(folded.done, true)
  assert.deepEqual(folded.usage, { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17, prompt_tokens_details: { cached_tokens: 4 } })
})

test('decoder streams reasoning summaries and parallel function calls', async () => {
  const folded = foldChat(await run(createResponsesToOpenAIStream('gpt-5'), fixture('upstream-reasoning-tools.sse')))
  assert.equal(folded.reasoning, 'Need weather\n\nfor two cities.')
  assert.deepEqual(folded.tools, [
    { id: 'call_a', name: 'get_weather', arguments: '{"city":"Paris"}' },
    { id: 'call_b', name: 'get_weather', arguments: '{"city":"Tokyo"}' },
  ], 'arguments given only by the done event are still delivered, without duplication')
  assert.equal(folded.finish, 'tool_calls')
  assert.equal(folded.usage.completion_tokens_details.reasoning_tokens, 12)
})

test('decoder maps response.incomplete to length', async () => {
  const folded = foldChat(await run(createResponsesToOpenAIStream('gpt-5'), fixture('upstream-incomplete.sse')))
  assert.equal(folded.content, 'Truncated')
  assert.equal(folded.finish, 'length')
})

test('decoder turns response.failed and error events into error chunks that firstOutput rejects', async () => {
  const output = await run(createResponsesToOpenAIStream('gpt-5'), fixture('upstream-failed.sse'))
  const folded = foldChat(output)
  assert.deepEqual(folded.error, { message: 'Rate limit reached for gpt-5', type: 'upstream_error', code: 'rate_limit_exceeded' })
  assert.equal(folded.done, true)

  const first = await awaitFirstOutput(Readable.from([output]), 1000)
  assert.equal(first.ok, false)
  assert.equal(first.ok ? '' : first.reason, 'upstream_error')

  const errorEvent = foldChat(await run(createResponsesToOpenAIStream('gpt-5'), 'event: error\ndata: {"type":"error","code":"server_error","message":"Internal"}\n\n'))
  assert.equal(errorEvent.error.message, 'Internal')
})

test('decoder fails a stream that ends before response.completed', async () => {
  const input = fixture('upstream-text.sse').split('event: response.completed')[0]
  await assert.rejects(run(createResponsesToOpenAIStream('gpt-5'), input), /response\.completed/)
})

// ---------------------------------------------------------------------------
// Client encoder: Chat SSE → Responses SSE
// ---------------------------------------------------------------------------

function responsesEvents(text: string): any[] {
  const blocks = text.split('\n\n').filter(Boolean)
  return blocks.map(block => {
    const [eventLine, dataLine] = block.split('\n')
    const data = JSON.parse(dataLine.slice('data: '.length))
    assert.equal(eventLine, `event: ${data.type}`)
    return data
  })
}

test('encoder emits the Responses event sequence for reasoning and text', async () => {
  const events = responsesEvents(await run(createOpenAISseToResponsesStream('m', 'resp_test'), fixture('chat-reasoning-text.sse')))
  assert.deepEqual(events.map(event => event.type), [
    'response.created', 'response.in_progress',
    'response.output_item.added', 'response.reasoning_summary_part.added',
    'response.reasoning_summary_text.delta', 'response.reasoning_summary_text.delta',
    'response.reasoning_summary_text.done', 'response.reasoning_summary_part.done', 'response.output_item.done',
    'response.output_item.added', 'response.content_part.added',
    'response.output_text.delta', 'response.output_text.delta',
    'response.output_text.done', 'response.content_part.done', 'response.output_item.done',
    'response.completed',
  ])
  assert.deepEqual(events.map(event => event.sequence_number), events.map((_, index) => index))
  assert.equal(events[0].response.id, 'resp_test')
  assert.deepEqual(events[0].response.output, [])
  const completed = events.at(-1).response
  assert.equal(completed.status, 'completed')
  assert.deepEqual(completed.usage, { input_tokens: 20, output_tokens: 9, total_tokens: 29, input_tokens_details: { cached_tokens: 8 }, output_tokens_details: { reasoning_tokens: 3 } })
  assert.deepEqual(completed.output.map((item: any) => item.type), ['reasoning', 'message'])
  assert.equal(completed.output[1].content[0].text, 'The answer is 42.')
  assert.equal(events[13].text, 'The answer is 42.')
})

test('encoder emits one function_call item per parallel tool call', async () => {
  const events = responsesEvents(await run(createOpenAISseToResponsesStream('m', 'resp_tools'), fixture('chat-parallel-tools.sse')))
  const done = events.filter(event => event.type === 'response.output_item.done').map(event => event.item)
  assert.deepEqual(done.map((item: any) => [item.type, item.call_id, item.arguments]), [
    ['message', undefined, undefined],
    ['function_call', 'call_a', '{"city":"Paris"}'],
    ['function_call', 'call_b', '{"city":"Tokyo"}'],
  ])
  const argsDone = events.filter(event => event.type === 'response.function_call_arguments.done')
  assert.deepEqual(argsDone.map(event => [event.output_index, event.name, event.arguments]), [[1, 'get_weather', '{"city":"Paris"}'], [2, 'get_weather', '{"city":"Tokyo"}']])
  assert.equal(events.at(-1).type, 'response.completed')
  assert.equal(events.at(-1).response.output.length, 3)
})

test('encoder turns an upstream error into response.failed and length into response.incomplete', async () => {
  const failed = responsesEvents(await run(createOpenAISseToResponsesStream('m', 'resp_err'), fixture('chat-error.sse')))
  const last = failed.at(-1)
  assert.equal(last.type, 'response.failed')
  assert.deepEqual(last.response.error, { code: 'overloaded', message: 'upstream overloaded' })
  assert.ok(failed.some(event => event.type === 'response.output_item.done'), 'the partial message is closed before failing')

  const truncated = responsesEvents(await run(createOpenAISseToResponsesStream('m', 'resp_len'),
    'data: {"choices":[{"index":0,"delta":{"content":"abc"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n'))
  assert.equal(truncated.at(-1).type, 'response.incomplete')
  assert.deepEqual(truncated.at(-1).response.incomplete_details, { reason: 'max_output_tokens' })
})

test('encoder refuses interleaved parallel tool arguments with response.failed', async () => {
  const chunk = (call: object) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: null }] })}\n\n`
  const events = responsesEvents(await run(createOpenAISseToResponsesStream('m', 'resp_x'),
    chunk({ index: 0, id: 'a', function: { name: 'f', arguments: '{' } })
    + chunk({ index: 1, id: 'b', function: { name: 'g', arguments: '{}' } })
    + chunk({ index: 0, function: { arguments: '}' } })))
  assert.equal(events.at(-1).type, 'response.failed')
  assert.match(events.at(-1).response.error.message, /不支持|无法/)
})

test('encoder keeps a tool name repeated in every delta once and joins a name sent in pieces', async () => {
  const chunk = (call: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: finish }] })}\n\n`
  const names = async (input: string) => responsesEvents(await run(createOpenAISseToResponsesStream('m', 'resp_n'), input + 'data: [DONE]\n\n'))
    .filter(event => event.type === 'response.output_item.done').map(event => [event.item.name, event.item.arguments])

  assert.deepEqual(await names(
    chunk({ index: 0, id: 'a', type: 'function', function: { name: 'get_weather', arguments: '{"city":' } })
    + chunk({ index: 0, type: 'function', function: { name: 'get_weather', arguments: '"Paris"}' } })
    + chunk({ index: 0, function: { name: 'get_weather' } }, 'tool_calls'),
  ), [['get_weather', '{"city":"Paris"}']])

  assert.deepEqual(await names(
    chunk({ index: 0, id: 'a', function: { name: 'get', arguments: '' } })
    + chunk({ index: 0, function: { name: '_weather', arguments: '{}' } }, 'tool_calls'),
  ), [['get_weather', '{}']])

  assert.deepEqual(await names(
    chunk({ index: 0, id: 'a', function: { name: 'get' } })
    + chunk({ index: 0, function: { name: 'get_weather', arguments: '{}' } }, 'tool_calls'),
  ), [['get_weather', '{}']], 'a cumulative name replaces its prefix')
})

test('decoder sends the tool name once even when the upstream repeats it', async () => {
  const sse = (event: object) => `data: ${JSON.stringify(event)}\n\n`
  const item = { id: 'fc_1', type: 'function_call', call_id: 'call_a', name: 'get_weather', arguments: '' }
  const output = await run(createResponsesToOpenAIStream('m'),
    sse({ type: 'response.created', response: { id: 'r' } })
    + sse({ type: 'response.output_item.added', output_index: 0, item })
    + sse({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{}' })
    + sse({ type: 'response.output_item.done', output_index: 0, item: { ...item, arguments: '{}', status: 'completed' } })
    + sse({ type: 'response.completed', response: { status: 'completed', output: [] } }))
  assert.deepEqual(foldChat(output).tools, [{ id: 'call_a', name: 'get_weather', arguments: '{}' }])
})

// ---------------------------------------------------------------------------
// Stream round trips: Chat SSE → Responses SSE → Chat SSE
// ---------------------------------------------------------------------------

for (const name of ['chat-reasoning-text.sse', 'chat-parallel-tools.sse']) {
  test(`stream round trip preserves ${name}`, async () => {
    const original = foldChat(fixture(name))
    const responses = await run(createOpenAISseToResponsesStream('m', 'resp_rt'), fixture(name))
    const back = foldChat(await run(createResponsesToOpenAIStream('m'), responses, 11))
    assert.equal(back.content, original.content)
    assert.equal(back.reasoning, original.reasoning)
    assert.deepEqual(back.tools, original.tools)
    assert.equal(back.finish, original.finish)
    assert.equal(back.usage.prompt_tokens, original.usage.prompt_tokens)
    assert.equal(back.usage.completion_tokens, original.usage.completion_tokens)
    assert.deepEqual(back.usage.prompt_tokens_details, original.usage.prompt_tokens_details)
    assert.deepEqual(back.usage.completion_tokens_details, original.usage.completion_tokens_details)
  })
}

// ---------------------------------------------------------------------------
// Custom (freeform) tools, e.g. Codex's apply_patch
// ---------------------------------------------------------------------------

const PATCH = '*** Begin Patch\n*** Update File: src/add.js\n@@\n-export const add = (a, b) => a - b\n+export const add = (a, b) => a + b\n*** End Patch\n'

test('custom tools are offered as functions taking one input string, with their grammar described', () => {
  const body = {
    model: 'gpt-5',
    input: 'fix it',
    tools: [
      { type: 'custom', name: 'apply_patch', description: 'Use the `apply_patch` tool to edit files.', format: { type: 'grammar', syntax: 'lark', definition: 'start: begin_patch hunk+ end_patch' } },
      { type: 'custom', name: 'note' },
      { type: 'function', name: 'shell', parameters: { type: 'object', properties: {} } },
    ],
    tool_choice: { type: 'custom', name: 'apply_patch' },
  }
  const chat = responsesRequestToChat(body)
  const [patch, note, shell] = chat.tools!
  assert.equal(patch.type, 'function')
  assert.equal(patch.function.name, 'apply_patch')
  assert.deepEqual(patch.function.parameters, {
    type: 'object',
    properties: { input: { type: 'string', description: "The tool's free-form input, the whole of it, exactly as it is to be run." } },
    required: ['input'],
    additionalProperties: false,
  })
  assert.match(patch.function.description!, /^Use the `apply_patch` tool to edit files\./)
  assert.match(patch.function.description!, /verbatim as raw text/)
  assert.match(patch.function.description!, /lark grammar:\nstart: begin_patch hunk\+ end_patch$/)
  assert.doesNotMatch(note.function.description!, /grammar/)
  assert.equal(shell.function.name, 'shell')
  assert.deepEqual(chat.tool_choice, { type: 'function', function: { name: 'apply_patch' } })
  assert.deepEqual([...responsesCustomToolNames(body)], ['apply_patch', 'note'])
  assert.deepEqual([...responsesCustomToolNames({ tools: 'nope' })], [])
  assert.equal(body.tools[0].type, 'custom', 'the request is not mutated')
  assertBilingual400(() => responsesRequestToChat({ ...body, tools: [...body.tools, { type: 'function', name: 'note' }] }), /note/)
})

test('custom_tool_call history becomes tool_calls with {"input"} arguments and its output a tool message', () => {
  const chat = responsesRequestToChat({
    model: 'gpt-5',
    tools: [{ type: 'custom', name: 'apply_patch' }],
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix add' }] },
      { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_patch', name: 'apply_patch', input: PATCH },
      { type: 'custom_tool_call_output', call_id: 'call_patch', output: 'Success. Updated the following files:\nM src/add.js\n' },
    ],
  })
  assert.deepEqual(chat.messages.slice(1), [
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_patch', type: 'function', function: { name: 'apply_patch', arguments: JSON.stringify({ input: PATCH }) } }] },
    { role: 'tool', tool_call_id: 'call_patch', content: 'Success. Updated the following files:\nM src/add.js\n' },
  ])
  assertBilingual400(() => responsesRequestToChat({ model: 'm', input: [{ type: 'custom_tool_call', call_id: 'c', name: 'x', input: 1 }] }), /input/)
  assertBilingual400(() => responsesRequestToChat({ model: 'm', input: [{ type: 'custom_tool_call_output', output: 'x' }] }), /call_id/)
})

test('customToolInput reads the input argument, a lone string, and otherwise the arguments as written', () => {
  assert.equal(customToolInput(JSON.stringify({ input: PATCH })), PATCH)
  assert.equal(customToolInput(JSON.stringify(PATCH)), PATCH)
  assert.equal(customToolInput('{"input":"a\nb"}'), 'a\nb', 'raw newlines inside the string are repaired')
  assert.equal(customToolInput('*** Begin Patch'), '*** Begin Patch', 'invalid JSON is the input itself')
  assert.equal(customToolInput('{"patch":"x"}'), '{"patch":"x"}', 'no input key: the whole arguments')
  assert.equal(customToolInput('{"input":5}'), '{"input":5}')
})

test('custom input reader streams the unescaped input across arbitrary splits', () => {
  const args = JSON.stringify({ input: 'é😀 "quoted"\\path\n' + PATCH })
  for (const size of [1, 2, 3, 5, 13]) {
    const read = createCustomInputReader()
    let text = ''
    for (let i = 0; i < args.length; i += size) text += read(args.slice(i, i + size))
    assert.equal(text, JSON.parse(args).input, `split ${size}`)
  }
  const escaped = createCustomInputReader()
  assert.equal(escaped('{"input":"\\ud83d'), '', 'half of a surrogate pair waits')
  assert.equal(escaped('\\ude00!"}'), '😀!')
  const other = createCustomInputReader()
  assert.equal(other('{"other":"x","input":"y"}'), 'y', 'only the input key is read')
  const plain = createCustomInputReader()
  assert.equal(plain('*** Begin Patch'), '', 'not JSON streams nothing')
})

test('non-streaming: a call to a custom tool becomes custom_tool_call, other calls stay function_call', () => {
  const chat = {
    id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'm',
    choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [
      { id: 'call_p', type: 'function', function: { name: 'apply_patch', arguments: JSON.stringify({ input: PATCH }) } },
      { id: 'call_s', type: 'function', function: { name: 'shell', arguments: '{"command":["ls"]}' } },
      { id: 'call_bad', type: 'function', function: { name: 'apply_patch', arguments: '*** Begin Patch' } },
    ] } }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }
  const response: any = chatResponseToResponses(chat, 'm', 'resp_c', { customTools: ['apply_patch'] })
  assert.deepEqual(response.output.map((item: any) => [item.type, item.call_id, item.name, item.input ?? item.arguments]), [
    ['custom_tool_call', 'call_p', 'apply_patch', PATCH],
    ['function_call', 'call_s', 'shell', '{"command":["ls"]}'],
    ['custom_tool_call', 'call_bad', 'apply_patch', '*** Begin Patch'],
  ])
  assert.ok(!('arguments' in response.output[0]))
  const legacy: any = chatResponseToResponses(chat, 'm', 'resp_c')
  assert.ok(legacy.output.every((item: any) => item.type === 'function_call'), 'without custom tools the output is unchanged')
})

test('streaming: a custom tool call streams custom_tool_call_input deltas and ends as custom_tool_call', async () => {
  const args = JSON.stringify({ input: PATCH })
  const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const pieces = [args.slice(0, 4), args.slice(4, 15), args.slice(15, 40), args.slice(40)]
  const input = chunk({ content: 'Patching.' })
    + chunk({ tool_calls: [{ index: 0, id: 'call_p', type: 'function', function: { name: 'apply_patch', arguments: pieces[0] } }] })
    + pieces.slice(1).map(piece => chunk({ tool_calls: [{ index: 0, function: { arguments: piece } }] })).join('')
    + chunk({ tool_calls: [{ index: 1, id: 'call_s', type: 'function', function: { name: 'shell', arguments: '{}' } }] })
    + chunk({}, 'tool_calls') + 'data: [DONE]\n\n'
  const events = responsesEvents(await run(createOpenAISseToResponsesStream('m', 'resp_s', { customTools: new Set(['apply_patch']) }), input))
  const custom = events.filter(event => event.output_index === 1 || event.item?.type === 'custom_tool_call')
  assert.deepEqual([...new Set(custom.map(event => event.type))], [
    'response.output_item.added', 'response.custom_tool_call_input.delta', 'response.custom_tool_call_input.done', 'response.output_item.done',
  ])
  assert.deepEqual(events.find(event => event.type === 'response.output_item.added' && event.output_index === 1).item,
    { id: events.find(event => event.type === 'response.custom_tool_call_input.done').item_id, type: 'custom_tool_call', status: 'in_progress', call_id: 'call_p', name: 'apply_patch', input: '' })
  const deltas = events.filter(event => event.type === 'response.custom_tool_call_input.delta').map(event => event.delta).join('')
  assert.equal(deltas, PATCH)
  assert.equal(events.find(event => event.type === 'response.custom_tool_call_input.done').input, PATCH)
  assert.ok(!events.some(event => event.type.startsWith('response.function_call_arguments') && event.output_index === 1))
  const completed = events.at(-1)
  assert.equal(completed.type, 'response.completed')
  assert.deepEqual(completed.response.output.map((item: any) => [item.type, item.name]), [['message', undefined], ['custom_tool_call', 'apply_patch'], ['function_call', 'shell']])
  assert.match(completed.response.output[1].id, /^ctc_/)
  assert.equal(completed.response.output[1].input, PATCH)
  assert.deepEqual(events.map(event => event.sequence_number), events.map((_, index) => index))

  // Arguments that are not JSON: nothing streams, the finished item carries the text as written.
  const raw = responsesEvents(await run(createOpenAISseToResponsesStream('m', 'resp_r', { customTools: ['apply_patch'] }),
    chunk({ tool_calls: [{ index: 0, id: 'c', function: { name: 'apply_patch', arguments: '*** Begin Patch' } }] }, 'tool_calls') + 'data: [DONE]\n\n'))
  assert.equal(raw.filter(event => event.type === 'response.custom_tool_call_input.delta').length, 0)
  assert.equal(raw.find(event => event.type === 'response.custom_tool_call_input.done').input, '*** Begin Patch')
})

// Codex 0.179 groups its sub-agent, goal and question tools (and MCP servers) in namespaces; a call names its namespace.
const CODEX_NAMESPACES = [
  { type: 'function', name: 'exec_command', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
  { type: 'namespace', name: 'multi_agent_v1', description: 'Tools for spawning and managing sub-agents.', tools: [
    { type: 'function', name: 'spawn_agent', description: 'Spawn a sub-agent.', parameters: { type: 'object', properties: { message: { type: 'string' } } } },
    { type: 'function', name: 'wait_agent', description: 'Wait for agents.', parameters: { type: 'object', properties: {} } }] },
  { type: 'namespace', name: 'mcp__dailyworkmate', tools: [{ type: 'function', name: 'mcp__dailyworkmate__read_file', description: 'Read a file.', parameters: { type: 'object' } }] },
  { type: 'namespace', name: 'tools', tools: [{ type: 'custom', name: 'apply_patch', description: 'Patch files.' }] },
]

test('tools inside namespaces are offered as flat functions; MCP tools keep their already prefixed name', () => {
  const chat = responsesRequestToChat({ model: 'm', input: 'hi', tools: CODEX_NAMESPACES })
  assert.deepEqual(chat.tools!.map(tool => tool.function.name), ['exec_command', 'multi_agent_v1__spawn_agent', 'multi_agent_v1__wait_agent', 'mcp__dailyworkmate__read_file', 'tools__apply_patch'])
  assert.equal(chat.tools![1].function.description, 'Tools for spawning and managing sub-agents.\n\nSpawn a sub-agent.')
  assert.deepEqual((chat.tools![4].function.parameters as any).required, ['input'], 'a custom tool inside a namespace takes one input string')
  assert.deepEqual([...responsesNamespacedTools({ tools: CODEX_NAMESPACES })], [
    ['multi_agent_v1__spawn_agent', { namespace: 'multi_agent_v1', name: 'spawn_agent' }], ['multi_agent_v1__wait_agent', { namespace: 'multi_agent_v1', name: 'wait_agent' }],
    ['mcp__dailyworkmate__read_file', { namespace: 'mcp__dailyworkmate', name: 'mcp__dailyworkmate__read_file' }], ['tools__apply_patch', { namespace: 'tools', name: 'apply_patch' }]])
  assert.deepEqual([...responsesCustomToolNames({ tools: CODEX_NAMESPACES })], ['tools__apply_patch'])
  // History and tool_choice name a namespaced tool by namespace and name.
  const history = responsesRequestToChat({ model: 'm', tools: CODEX_NAMESPACES, tool_choice: { type: 'function', namespace: 'multi_agent_v1', name: 'wait_agent' }, input: [
    { type: 'message', role: 'user', content: 'go' },
    { type: 'function_call', namespace: 'multi_agent_v1', name: 'spawn_agent', call_id: 'c1', arguments: '{"message":"x"}' },
    { type: 'function_call_output', call_id: 'c1', output: 'started' }] })
  assert.equal((history.messages[1] as any).tool_calls[0].function.name, 'multi_agent_v1__spawn_agent')
  assert.deepEqual(history.tool_choice, { type: 'function', function: { name: 'multi_agent_v1__wait_agent' } })
  assertBilingual400(() => responsesRequestToChat({ model: 'm', input: 'hi', tools: [{ type: 'namespace', name: 'n', tools: [{ type: 'local_shell' }] }] }), /namespace/)
  assertBilingual400(() => responsesRequestToChat({ model: 'm', input: 'hi', tools: [{ type: 'function', name: 'n__a' }, { type: 'namespace', name: 'n', tools: [{ type: 'function', name: 'a' }] }] }), /n__a/)
})

test('calls to namespaced tools get their namespace back, streamed and not', async () => {
  const body = { tools: CODEX_NAMESPACES }, options = { customTools: responsesCustomToolNames(body), namespaces: responsesNamespacedTools(body) }
  const plain = chatResponseToResponses({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [
    { id: 'c1', type: 'function', function: { name: 'multi_agent_v1__spawn_agent', arguments: '{"message":"x"}' } },
    { id: 'c2', type: 'function', function: { name: 'exec_command', arguments: '{}' } },
    { id: 'c3', type: 'function', function: { name: 'tools__apply_patch', arguments: '{"input":"*** Begin Patch"}' } }] }, finish_reason: 'tool_calls' }] }, 'm', 'resp_ns', options)
  assert.deepEqual((plain.output as any[]).map(item => [item.type, item.namespace, item.name]), [
    ['function_call', 'multi_agent_v1', 'spawn_agent'], ['function_call', undefined, 'exec_command'], ['custom_tool_call', 'tools', 'apply_patch']])
  assert.equal((plain.output as any[])[2].input, '*** Begin Patch')
  const chunk = (call: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: finish }] })}\n\n`
  const events = responsesEvents(await run(createOpenAISseToResponsesStream('m', 'resp_ns', options),
    chunk({ index: 0, id: 'c1', function: { name: 'mcp__dailyworkmate__read_file', arguments: '{"path":' } }) + chunk({ index: 0, function: { arguments: '"a.txt"}' } }, 'tool_calls') + 'data: [DONE]\n\n'))
  const added = events.find(event => event.type === 'response.output_item.added').item, done = events.find(event => event.type === 'response.output_item.done').item
  assert.deepEqual([added.namespace, added.name], ['mcp__dailyworkmate', 'mcp__dailyworkmate__read_file'])
  assert.deepEqual([done.type, done.namespace, done.name, done.arguments], ['function_call', 'mcp__dailyworkmate', 'mcp__dailyworkmate__read_file', '{"path":"a.txt"}'])
  assert.equal(events.find(event => event.type === 'response.function_call_arguments.done').namespace, 'mcp__dailyworkmate')
})

test('a hosted web_search tool is an offer an upstream that cannot search may leave out; a tool_choice naming it requires it', () => {
  const offered = responsesRequestToChat({ model: 'm', input: 'hi', tools: [{ type: 'web_search' }] })
  assert.equal(offered.web_search, true)
  assert.equal(offered[SEARCH_OFFERED], true)
  assert.equal(JSON.stringify(offered).includes('searchOffered'), false, 'never serialized')
  const required = responsesRequestToChat({ model: 'm', input: 'hi', tools: [{ type: 'web_search' }], tool_choice: { type: 'web_search' } })
  assert.equal(required.web_search, true)
  assert.equal(required[SEARCH_OFFERED], undefined)
})

// Codex's recent models ("Responses lite") send their tools in an additional_tools input item, grouped in namespaces;
// `functions` is its default namespace, so its tools keep their own names.
const LITE_TOOLS = { type: 'additional_tools', id: 'at_1', role: 'developer', tools: [
  { type: 'namespace', name: 'functions', description: '', tools: [
    { type: 'custom', name: 'exec', description: 'Run JavaScript code.', format: { type: 'grammar', syntax: 'lark', definition: 'start: /[\\s\\S]+/' } },
    { type: 'function', name: 'wait', description: 'Wait for exec.', parameters: { type: 'object', properties: {} } }] },
  { type: 'namespace', name: 'clock', description: 'Tools for time.', tools: [{ type: 'function', name: 'sleep', parameters: { type: 'object', properties: {} } }] }] }

test('Responses lite: the tools of an additional_tools item are offered, the default namespace by plain names', async () => {
  const body = { model: 'gpt-6.3-astra', input: [LITE_TOOLS, { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are Codex.' }] }, { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Print notes.txt' }] }] }
  const chat = responsesRequestToChat(body)
  assert.deepEqual(chat.tools!.map(tool => tool.function.name), ['exec', 'wait', 'clock__sleep'])
  assert.deepEqual(chat.messages.map(message => message.role), ['system', 'user'], 'the declarations are not a message')
  assert.deepEqual([...responsesCustomToolNames(body)], ['exec'])
  assert.deepEqual([...responsesNamespacedTools(body)], [['clock__sleep', { namespace: 'clock', name: 'sleep' }]])
  const options = { customTools: responsesCustomToolNames(body), namespaces: responsesNamespacedTools(body) }
  const reply = chatResponseToResponses({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'exec', arguments: '{"input":"text(1)"}' } }] }, finish_reason: 'tool_calls' }] }, 'm', 'resp_l', options)
  assert.deepEqual((reply.output as any[]).map(item => [item.type, item.namespace, item.name, item.input]), [['custom_tool_call', undefined, 'exec', 'text(1)']])
  // A later turn names the call's namespace; it is the default one.
  const next = responsesRequestToChat({ ...body, input: [...body.input, { type: 'custom_tool_call', namespace: 'functions', name: 'exec', call_id: 'c1', input: 'text(1)' }, { type: 'custom_tool_call_output', call_id: 'c1', output: '1' }] })
  assert.equal((next.messages[2] as any).tool_calls[0].function.name, 'exec')
})

const TOOL_SEARCH_TOOL = { type: 'tool_search', execution: 'client', description: 'Searches deferred tools.', parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } }, required: ['query'] } }

test('a client tool search is a function; its call becomes a tool_search_call and the tools it found are offered next', async () => {
  const body = { model: 'gpt-5.5', input: 'Find the agent tools', tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }, TOOL_SEARCH_TOOL, { type: 'web_search' }] }
  const chat = responsesRequestToChat(body)
  assert.deepEqual(chat.tools!.map(tool => tool.function.name), ['exec_command', 'tool_search'])
  assert.deepEqual((chat.tools![1].function.parameters as any).required, ['query'])
  assert.equal(responsesToolSearch(body), true)
  assert.equal(responsesToolSearch({ tools: [{ type: 'tool_search' }] }), false, 'a hosted search is not offered')
  assert.deepEqual(responsesRequestToChat({ model: 'm', input: 'hi', tools: [{ type: 'tool_search' }, { type: 'function', name: 'later', defer_loading: true }] }).tools!.map(tool => tool.function.name), ['later'], 'the deferred tools of a hosted search are offered directly')

  const options = { customTools: responsesCustomToolNames(body), namespaces: responsesNamespacedTools(body), toolSearch: responsesToolSearch(body) }
  const call = { id: 'c1', type: 'function', function: { name: 'tool_search', arguments: '{"query":"agents","limit":4}' } }
  const plain = chatResponseToResponses({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }] }, 'm', 'resp_s', options)
  const item = (plain.output as any[])[0]
  assert.deepEqual([item.type, item.call_id, item.execution, item.arguments], ['tool_search_call', 'c1', 'client', { query: 'agents', limit: 4 }])
  const loose = chatResponseToResponses({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ ...call, function: { name: 'tool_search', arguments: 'agents' } }] }, finish_reason: 'tool_calls' }] }, 'm', 'resp_s', options)
  assert.deepEqual((loose.output as any[])[0].arguments, { query: 'agents' }, 'text that is not an object is the query')
  const unoffered = chatResponseToResponses({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }] }, 'm', 'resp_s', { ...options, toolSearch: false })
  assert.equal((unoffered.output as any[])[0].type, 'function_call', 'only an offered search becomes a search call')

  const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [delta] }, finish_reason: finish }] })}\n\n`
  const events = responsesEvents(await run(createOpenAISseToResponsesStream('m', 'resp_s', options),
    chunk({ index: 0, id: 'c1', function: { name: 'tool_search', arguments: '{"query":' } }) + chunk({ index: 0, function: { arguments: '"agents"}' } }, 'tool_calls') + 'data: [DONE]\n\n'))
  assert.deepEqual(events.find(event => event.type === 'response.output_item.added').item.type, 'tool_search_call')
  assert.deepEqual(events.find(event => event.type === 'response.output_item.done').item, { id: events.find(event => event.type === 'response.output_item.done').item.id, type: 'tool_search_call', status: 'completed', call_id: 'c1', execution: 'client', arguments: { query: 'agents' } })
  assert.equal(events.filter(event => /function_call_arguments/.test(event.type)).length, 0, 'a search call sends its arguments whole')

  // The next request replays the search; the tools it found can be called, a tool found twice is offered once.
  const found = { type: 'namespace', name: 'multi_agent_v1', description: 'Sub-agents.', tools: [{ type: 'function', name: 'spawn_agent', parameters: { type: 'object' } }] }
  const next = { ...body, input: [{ type: 'message', role: 'user', content: 'Find the agent tools' },
    { type: 'tool_search_call', call_id: 'c1', execution: 'client', status: 'completed', arguments: { query: 'agents' } },
    { type: 'tool_search_output', call_id: 'c1', execution: 'client', status: 'completed', tools: [found] },
    { type: 'tool_search_call', call_id: 'c2', execution: 'client', status: 'completed', arguments: { query: 'spawn' } },
    { type: 'tool_search_output', call_id: 'c2', execution: 'client', status: 'completed', tools: [found] }] }
  const replay = responsesRequestToChat(next)
  assert.deepEqual(replay.tools!.map(tool => tool.function.name), ['exec_command', 'tool_search', 'multi_agent_v1__spawn_agent'])
  assert.deepEqual((replay.messages[1] as any).tool_calls[0], { id: 'c1', type: 'function', function: { name: 'tool_search', arguments: '{"query":"agents"}' } })
  assert.deepEqual(replay.messages[2], { role: 'tool', tool_call_id: 'c1', content: 'These tools are now available: multi_agent_v1__spawn_agent' })
  assert.equal(responsesNamespacedTools(next).get('multi_agent_v1__spawn_agent')?.namespace, 'multi_agent_v1', 'a call to a found tool gets its namespace back')
  assert.equal(responsesRequestToChat({ ...next, input: [{ type: 'message', role: 'user', content: 'x' }, { type: 'tool_search_call', call_id: 'c1', execution: 'client', arguments: { query: 'q' } }, { type: 'tool_search_output', call_id: 'c1', execution: 'client', tools: [] }] }).messages[2].content, 'No matching tools found.')
  assertBilingual400(() => responsesRequestToChat({ ...body, input: [{ type: 'tool_search_call', execution: 'client', arguments: {} }] }), /call_id/)
})
