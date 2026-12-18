import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable, type Transform } from 'node:stream'
import {
  claudeRequestToOpenAI,
  createClaudeToOpenAIStream,
  createOpenAISseToClaudeStream,
  createOpenAISseToOllamaStream,
  ollamaRequestToOpenAI,
  openAIToClaudeRequest,
  unconvertibleClaudeContent,
} from '../../src/main/proxy/ollamaProtocol.ts'
import { normalizeFeatureRequest } from '../../src/main/proxy/modelFeatures.ts'
import { responsesRequestToChat } from '../../src/main/proxy/protocol/responses.ts'
import type { ChatCompletionRequest } from '../../src/main/proxy/types'

const sse = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`
const delta = (value: object, finish_reason: string | null = null) => sse({ choices: [{ index: 0, delta: value, finish_reason }] })
async function convert(frames: string[], transform: Transform): Promise<string> {
  let text = ''
  for await (const chunk of Readable.from(frames.map(frame => Buffer.from(frame))).pipe(transform)) text += chunk
  return text
}
const events = (text: string) => text.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)))

const chat: ChatCompletionRequest = { model: 'm', messages: [{ role: 'user', content: 'Hi' }], max_tokens: 8000, temperature: 0.3, top_p: 0.9 }

test('Claude requests use the thinking and sampling parameters each model version accepts', () => {
  const thinking = (model: string, fields: Partial<ChatCompletionRequest>) => openAIToClaudeRequest({ ...chat, ...fields }, model).thinking
  // Up to 4.5: a budget, and sampling without thinking.
  for (const model of ['claude-3-5-sonnet-20241022', 'claude-sonnet-4-20250514', 'claude-opus-4-1-20250805', 'claude-4.5-sonnet', 'claude-haiku-4-5']) {
    assert.deepEqual(thinking(model, { reasoning_effort: 'high' }), { type: 'enabled', budget_tokens: 1024 }, model)
    assert.equal(openAIToClaudeRequest(chat, model).temperature, 0.3, model)
  }
  // 4.6: adaptive, and still sampling.
  assert.deepEqual(thinking('claude-opus-4-6', { reasoning_effort: 'high' }), { type: 'adaptive' })
  assert.equal(openAIToClaudeRequest(chat, 'claude-sonnet-4-6').temperature, 0.3)
  // Later models, and names without a version, refuse a budget and sampling.
  for (const model of ['claude-opus-4-7', 'us.anthropic.claude-opus-4-8-v1:0', 'claude-sonnet-5', 'claude-opus-5-5', 'claude-haiku-5-5', 'claude-fable-5', 'claude-sonnet-latest']) {
    assert.deepEqual(thinking(model, { reasoning_effort: 'high' }), { type: 'adaptive' }, model)
    const body = openAIToClaudeRequest(chat, model)
    assert.equal(body.temperature, undefined, model)
    assert.equal(body.top_p, undefined, model)
  }
  // "disabled" is left out only where it is refused.
  for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5', 'claude-mythos-5']) assert.equal(thinking(model, { reasoning_effort: 'none' }), undefined, model)
  for (const model of ['claude-opus-4-5', 'claude-opus-4-8', 'claude-sonnet-5', 'claude-haiku-5-5']) assert.deepEqual(thinking(model, { reasoning_effort: 'none' }), { type: 'disabled' }, model)
  // Other models behind an Anthropic endpoint keep what they got before.
  assert.deepEqual(thinking('glm-5', { reasoning_effort: 'high' }), { type: 'enabled', budget_tokens: 1024 })
  assert.equal(openAIToClaudeRequest(chat, 'glm-5').top_p, 0.9)
})

test('a tool called without arguments streams {} and its history is accepted again', async () => {
  const stream = await convert([
    sse({ type: 'message_start', message: { usage: { input_tokens: 1 } } }),
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'list', input: {} } }),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '' } }),
    sse({ type: 'content_block_stop', index: 0 }),
    sse({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't2', name: 'read', input: {} } }),
    sse({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"p":1}' } }),
    sse({ type: 'content_block_stop', index: 1 }),
    sse({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } }),
    sse({ type: 'message_stop' }),
  ], createClaudeToOpenAIStream('claude'))
  const args = ['', '']
  for (const event of events(stream)) for (const call of event.choices[0].delta.tool_calls ?? []) args[call.index] += call.function.arguments
  assert.deepEqual(args, ['{}', '{"p":1}'])

  const history = { model: 'm', messages: [
    { role: 'user', content: 'Hi' },
    { role: 'assistant', content: null, reasoning_content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'list', arguments: '' } }] },
    { role: 'tool', tool_call_id: 't1', content: 'ok' },
  ] } as unknown as ChatCompletionRequest
  const original = structuredClone(history)
  const [, assistant] = normalizeFeatureRequest(history).messages
  assert.equal(assistant.tool_calls?.[0].function.arguments, '{}')
  assert.equal('reasoning_content' in assistant, false)
  assert.deepEqual(history, original)
  const invalid = structuredClone(history)
  invalid.messages[1].tool_calls![0].function.arguments = '{"p":'
  assert.throws(() => normalizeFeatureRequest(invalid), /JSON object/)
})

test('a streamed tool call reports tool_use even when the upstream ends with "stop"', async () => {
  const call = delta({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '{"p":1}' } }] })
  const stopReason = async (frames: string[]) => events(await convert(frames, createOpenAISseToClaudeStream('m'))).find(event => event.type === 'message_delta').delta.stop_reason
  assert.equal(await stopReason([call, delta({}, 'stop'), 'data: [DONE]\n\n']), 'tool_use')
  assert.equal(await stopReason([call, delta({}, 'length'), 'data: [DONE]\n\n']), 'max_tokens')
  assert.equal(await stopReason([delta({ content: 'Hi' }), delta({}, 'stop'), 'data: [DONE]\n\n']), 'end_turn')
})

test('a tool name repeated or split across deltas is kept once for Claude and Ollama clients', async () => {
  for (const names of [['read', 'read', 'read'], ['re', 'ad'], ['re', 'read']]) {
    const frames = [...names.map((name, index) => delta({ tool_calls: [{ index: 0, id: 'c1', function: { name, arguments: index ? '' : '{}' } }] })), delta({}, 'tool_calls'), 'data: [DONE]\n\n']
    assert.equal(events(await convert(frames, createOpenAISseToClaudeStream('m'))).find(event => event.content_block?.type === 'tool_use').content_block.name, 'read')
    const ollama = (await convert(frames, createOpenAISseToOllamaStream('m'))).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(ollama.at(-1).message.tool_calls[0].function.name, 'read')
  }
})

test('converted streaming requests ask the upstream for usage; other requests do not', () => {
  const messages = [{ role: 'user', content: 'Hi' }]
  const usage = { include_usage: true }
  assert.deepEqual(claudeRequestToOpenAI({ model: 'm', messages, stream: true }).stream_options, usage)
  assert.equal(claudeRequestToOpenAI({ model: 'm', messages }).stream_options, undefined)
  assert.deepEqual(ollamaRequestToOpenAI({ model: 'm', messages }).stream_options, usage)
  assert.equal(ollamaRequestToOpenAI({ model: 'm', messages, stream: false }).stream_options, undefined)
  assert.deepEqual(responsesRequestToChat({ model: 'm', input: 'Hi', stream: true }).stream_options, usage)
  assert.equal(responsesRequestToChat({ model: 'm', input: 'Hi' }).stream_options, undefined)
})

test('usage sent after the finish event reaches Claude and Ollama clients', async () => {
  const frames = [delta({ content: 'Hi' }), delta({}, 'stop'), sse({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } }), 'data: [DONE]\n\n']
  assert.deepEqual(events(await convert(frames, createOpenAISseToClaudeStream('m'))).find(event => event.type === 'message_delta').usage, { input_tokens: 7, output_tokens: 3 })
  const last = JSON.parse((await convert(frames, createOpenAISseToOllamaStream('m'))).trim().split('\n').at(-1)!)
  assert.deepEqual([last.prompt_eval_count, last.eval_count], [7, 3])
})

test('images and text documents in Claude tool results are kept', () => {
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }
  const { messages } = claudeRequestToOpenAI({ model: 'm', messages: [
    { role: 'user', content: 'Look' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { p: 1 } }, { type: 'tool_use', id: 't2', name: 'Read', input: { p: 2 } }] },
    { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 't1', content: [image] },
      { type: 'tool_result', tool_use_id: 't2', content: [{ type: 'text', text: 'Notes' }, { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'Body' } }] },
      { type: 'document', title: 'Plan', source: { type: 'content', content: [{ type: 'text', text: 'Step 1' }] } },
      { type: 'text', text: 'What now?' },
    ] },
  ] })
  // Both results directly follow their calls; the image comes in the user message after them.
  assert.deepEqual(messages.slice(2), [
    { role: 'tool', tool_call_id: 't1', content: '' },
    { role: 'tool', tool_call_id: 't2', content: 'Notes\nBody' },
    { role: 'user', content: [
      { type: 'text', text: 'Image from tool result t1:' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      { type: 'text', text: 'Plan\nStep 1' },
      { type: 'text', text: 'What now?' },
    ] },
  ])
  // Vision off removes the image without failing on an image-only message.
  assert.doesNotThrow(() => normalizeFeatureRequest({ model: 'm', messages, enable_vision: false }))
})

test('only documents without text are reported as unconvertible', () => {
  const body = (block: object) => ({ messages: [{ role: 'user', content: [block] }] })
  const pdf = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'AAAA' } }
  assert.match(unconvertibleClaudeContent(body(pdf)) ?? '', /PDF/)
  assert.match(unconvertibleClaudeContent(body({ type: 'tool_result', tool_use_id: 't1', content: [pdf] })) ?? '', /PDF/)
  assert.equal(unconvertibleClaudeContent(body({ type: 'document', source: { type: 'text', data: 'Body' } })), undefined)
  assert.equal(unconvertibleClaudeContent({ messages: [{ role: 'user', content: 'Hi' }] }), undefined)
})
