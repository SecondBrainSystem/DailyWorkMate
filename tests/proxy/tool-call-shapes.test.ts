import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createClaudeToOpenAIStream, createOpenAISseToClaudeStream, createOpenAISseToOllamaStream } from '../../src/main/proxy/ollamaProtocol.ts'
import { validateChatRequest } from '../../src/main/proxy/modelFeatures.ts'
import { mergeToolName } from '../../src/main/proxy/protocol/toolName.ts'

const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const chat = (delta: unknown, finish: string | null = null) => 'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n'
async function through(input: string, transform: NodeJS.ReadWriteStream): Promise<string> {
  let text = ''
  for await (const chunk of Readable.from([input]).pipe(transform)) text += String(chunk)
  return text
}
const chatEvents = (text: string) => text.split('\n\n').filter(block => block.startsWith('data: {')).map(block => JSON.parse(block.slice(6)))

test('a Claude tool call without arguments reaches a Chat client as "{}", not as an empty string', async () => {
  const stream = sse('message_start', { type: 'message_start', message: { usage: { input_tokens: 3 } } })
    + sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'list_terminals', input: {} } })
    + sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '' } })
    + sse('content_block_stop', { type: 'content_block_stop', index: 0 })
    + sse('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_2', name: 'read', input: {} } })
    + sse('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":' } })
    + sse('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"a.ts"}' } })
    + sse('content_block_stop', { type: 'content_block_stop', index: 1 })
    + sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } })
    + sse('message_stop', { type: 'message_stop' })
  const calls = new Map<number, string>()
  for (const event of chatEvents(await through(stream, createClaudeToOpenAIStream('claude-test')))) {
    for (const call of event.choices?.[0]?.delta?.tool_calls || []) calls.set(call.index, (calls.get(call.index) || '') + (call.function?.arguments || ''))
  }
  assert.deepEqual([...calls.values()], ['{}', '{"path":"a.ts"}'])
})

test('a tool call echoed with empty arguments is accepted as an empty object', () => {
  const request = (args: string) => ({ model: 'm', messages: [
    { role: 'user', content: 'list' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'list_terminals', arguments: args } }] },
    { role: 'tool', tool_call_id: 'call_1', content: '[]' },
  ] })
  for (const args of ['', '  ', '{}', '{"a":1}']) assert.doesNotThrow(() => validateChatRequest(request(args) as never), JSON.stringify(args))
  for (const args of ['[]', '"text"', '{broken']) assert.throws(() => validateChatRequest(request(args) as never), /JSON object/, JSON.stringify(args))
})

test('a tool name repeated in every delta is not doubled in the Claude and Ollama streams', async () => {
  assert.equal(mergeToolName('Read', 'Read'), 'Read')
  assert.equal(mergeToolName('Re', 'ad'), 'Read')
  assert.equal(mergeToolName('Re', 'Read'), 'Read')
  const upstream = chat({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'Read', arguments: '{"pa' } }] })
    + chat({ tool_calls: [{ index: 0, function: { name: 'Read', arguments: 'th":"a"}' } }] })
    + chat({}, 'tool_calls') + 'data: [DONE]\n\n'
  const claude = await through(upstream, createOpenAISseToClaudeStream('m'))
  assert.match(claude, /"type":"tool_use"[^\n]*"name":"Read"/)
  assert.doesNotMatch(claude, /ReadRead/)
  const ollama = await through(upstream, createOpenAISseToOllamaStream('m', 'chat'))
  assert.match(ollama, /"name":"Read"/)
  assert.doesNotMatch(ollama, /ReadRead/)
})
