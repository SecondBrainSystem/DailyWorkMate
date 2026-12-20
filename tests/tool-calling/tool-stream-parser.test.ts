import test from 'node:test'
import assert from 'node:assert/strict'
import { ToolStreamParser } from '../../src/main/proxy/toolCalling/ToolStreamParser.ts'
import type { ToolCallingPlan } from '../../src/main/proxy/toolCalling/types.ts'

const tools = [
  { name: 'default_api:read_file', parameters: { type: 'object' }, source: 'openai' as const },
]

function plan(protocol: ToolCallingPlan['protocol'] = 'managed_xml'): ToolCallingPlan {
  return {
    mode: 'managed',
    protocol,
    clientAdapterId: 'standard-openai-tools',
    providerId: 'deepseek',
    tools,
    shouldInjectPrompt: true,
    shouldParseResponse: true,
    toolChoiceMode: 'auto',
    allowedToolNames: new Set(['default_api:read_file']),
    diagnostics: {
      clientAdapterId: 'standard-openai-tools',
      providerId: 'deepseek',
      model: 'deepseek-chat',
      actualModel: 'deepseek-chat',
      toolSource: 'openai',
      mode: 'managed',
      protocol,
      toolCount: 1,
      injected: true,
      reason: 'test',
    },
  }
}

const baseChunk = {
  id: 'chatcmpl_1',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'deepseek-chat',
}

test('bracket marker split across chunks emits a tool call', () => {
  const parser = new ToolStreamParser(plan('managed_bracket'))
  assert.deepEqual(parser.push('[fun', baseChunk), [])
  const chunks = parser.push('ction_calls][call:default_api:read_file]{"filePath":"/tmp/a"}[/call][/function_calls]', baseChunk)

  assert.equal(chunks.at(-1)?.choices[0].delta.tool_calls[0].function.name, 'default_api:read_file')
})

test('bracket output is text when XML protocol is selected', () => {
  const parser = new ToolStreamParser(plan('managed_xml'))
  const text = '[function_calls][call:default_api:read_file]{"filePath":"/tmp/a"}[/call][/function_calls]'
  const chunks = parser.push(text, baseChunk)

  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].choices[0].delta.content, text)
})

test('XML marker split across chunks emits a tool call', () => {
  const parser = new ToolStreamParser(plan('managed_xml'))
  assert.deepEqual(parser.push('<tool_', baseChunk), [])
  const chunks = parser.push('calls><invoke name="default_api:read_file"><parameter name="filePath">/tmp/a</parameter></invoke></tool_calls>', baseChunk)

  assert.equal(chunks.at(-1)?.choices[0].delta.tool_calls[0].function.name, 'default_api:read_file')
})

test('DailyWorkMate XML marker split across chunks emits a tool call', () => {
  const parser = new ToolStreamParser(plan('managed_xml'))
  assert.deepEqual(parser.push('<|DAILYWORKMATE|tool_', baseChunk), [])
  const chunks = parser.push('calls><|DAILYWORKMATE|invoke name="default_api:read_file"><|DAILYWORKMATE|parameter name="filePath">/tmp/a</|DAILYWORKMATE|parameter></|DAILYWORKMATE|invoke></|DAILYWORKMATE|tool_calls>', baseChunk)

  assert.equal(chunks.at(-1)?.choices[0].delta.tool_calls[0].function.name, 'default_api:read_file')
})

test('partial DailyWorkMate start marker is reported as buffered so stream handlers do not leak it', () => {
  const parser = new ToolStreamParser(plan('managed_xml'))
  const chunks = parser.push('<|DAILYWORKMATE|tool_calls', baseChunk)

  assert.deepEqual(chunks, [])
  assert.equal(parser.isBuffering(), true)
})

test('text before tool call is preserved only before tool calling begins', () => {
  const parser = new ToolStreamParser(plan('managed_xml'))
  const chunks = parser.push('before <tool_calls><invoke name="default_api:read_file"><parameter name="filePath">/tmp/a</parameter></invoke></tool_calls> after', baseChunk)

  assert.equal(chunks[0].choices[0].delta.content, 'before ')
  assert.equal(chunks.some((chunk) => chunk.choices[0].delta.content === ' after'), false)
})

test('invalid tool name is not emitted as a tool call', () => {
  const parser = new ToolStreamParser(plan('managed_xml'))
  const chunks = parser.push('<tool_calls><invoke name="missing"><parameter name="x">1</parameter></invoke></tool_calls>', baseChunk)

  assert.equal(chunks.some((chunk) => chunk.choices[0].delta.tool_calls), false)
})

test('fenced code block examples are emitted as text and never as tool calls', () => {
  const parser = new ToolStreamParser(plan('managed_xml'))
  const text = '```xml\n<tool_calls><invoke name="default_api:read_file"><parameter name="filePath">fake</parameter></invoke></tool_calls>\n```'
  const chunks = parser.push(text, baseChunk)

  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].choices[0].delta.content, text)
})

test('generated call IDs stay stable between emitted chunks and final state', () => {
  const parser = new ToolStreamParser(plan('managed_bracket'))
  const chunks = parser.push('[function_calls][call:default_api:read_file]{"filePath":"/tmp/a"}[/call][/function_calls]', baseChunk)
  const emittedId = chunks.at(-1)?.choices[0].delta.tool_calls[0].id

  assert.equal(parser.hasEmittedToolCall(), true)
  assert.equal(emittedId, 'call_0')
  assert.deepEqual(parser.flush(baseChunk), [])
})

const contentOf = (chunks: any[]) => chunks.map(chunk => chunk.choices[0].delta.content || '').join('')

test('a chunk that ends like the start of a marker does not hold back the rest of the reply', () => {
  for (const [protocol, pieces] of [
    ['managed_xml', ['if (a <', ' b) return\n', 'const list: Array<', 'string> = []\n', 'done']],
    ['managed_bracket', ['items[', '0] and more [', 'text] here']],
    ['codex_responses', ['function run() {', '\n  return 1\n}', ' end']],
  ] as const) {
    const parser = new ToolStreamParser(plan(protocol))
    let shown = ''
    for (const [index, piece] of pieces.entries()) {
      shown += contentOf(parser.push(piece, baseChunk))
      // Everything but a possible marker beginning at the very end has reached the client.
      const sent = pieces.slice(0, index + 1).join('')
      assert.ok(sent.startsWith(shown) && sent.length - shown.length <= 2, `${protocol}: "${shown}" of "${sent}"`)
    }
    shown += contentOf(parser.flush(baseChunk))
    assert.equal(shown, pieces.join(''), protocol)
    assert.equal(parser.isBuffering(), false)
    assert.equal(parser.hasEmittedToolCall(), false)
  }
})

test('a tool call after such a false start is still recognized, and the text before it is kept', () => {
  const parser = new ToolStreamParser(plan('managed_xml'))
  let shown = contentOf(parser.push('compare a <', baseChunk))
  shown += contentOf(parser.push(' b first. ', baseChunk))
  const chunks = [...parser.push('<tool_', baseChunk), ...parser.push('calls><invoke name="default_api:read_file"><parameter name="filePath">/tmp/a</parameter></invoke></tool_calls>', baseChunk)]
  shown += contentOf(chunks)
  assert.equal(shown, 'compare a < b first. ')
  assert.equal(chunks.at(-1)?.choices[0].delta.tool_calls[0].function.name, 'default_api:read_file')
  assert.equal(parser.isBuffering(), false)
})

test('a marker quoted in a code block is text, and a real call after the block is found', () => {
  const parser = new ToolStreamParser(plan('managed_xml'))
  const quoted = 'Example:\n```xml\n<tool_calls><invoke name="default_api:read_file"></invoke></tool_calls>\n```\nNow for real: '
  const chunks = parser.push(quoted + '<tool_calls><invoke name="default_api:read_file"><parameter name="filePath">/tmp/a</parameter></invoke></tool_calls>', baseChunk)
  assert.equal(contentOf(chunks), quoted)
  assert.equal(chunks.filter(chunk => chunk.choices[0].delta.tool_calls).length, 1)
})

test('one large chunk is searched in linear time', () => {
  const parser = new ToolStreamParser(plan('managed_xml'))
  // 400 KB of text full of angle brackets: this size used to block the main process for minutes.
  const text = 'a < b && c > d; '.repeat(25_000)
  const started = performance.now()
  const chunks = parser.push(text, baseChunk)
  const elapsed = performance.now() - started
  assert.equal(contentOf(chunks), text)
  assert.ok(elapsed < 500, `took ${Math.round(elapsed)} ms`)
})

const call = '<tool_calls><invoke name="default_api:read_file"><parameter name="filePath">/tmp/a</parameter></invoke></tool_calls>'

test('text held for a possible marker is released as soon as the marker is ruled out', () => {
  for (const [protocol, marker] of [['managed_xml', '<'], ['managed_bracket', '[']] as const) {
    const parser = new ToolStreamParser(plan(protocol))
    assert.equal(contentOf(parser.push(`Sizes: a ${marker}`, baseChunk)), 'Sizes: a ')
    assert.equal(parser.isBuffering(), true)
    assert.equal(contentOf(parser.push(' b. ', baseChunk)), `${marker} b. `)
    assert.equal(parser.isBuffering(), false)
    assert.equal(contentOf(parser.push('Next.', baseChunk)), 'Next.')
  }
})

test('text between a ruled-out marker and a tool call is not lost, at any chunk size', () => {
  const text = 'Sizes: a < b, <tool> and <tool_. I will now write the file. '
  for (let size = 1; size <= 20; size += 1) {
    const parser = new ToolStreamParser(plan('managed_xml'))
    const chunks: any[] = []
    for (let index = 0; index < (text + call).length; index += size) chunks.push(...parser.push((text + call).slice(index, index + size), baseChunk))
    chunks.push(...parser.flush(baseChunk))
    assert.equal(contentOf(chunks), text, `chunk size ${size}`)
    const calls = chunks.flatMap((chunk) => chunk.choices[0].delta.tool_calls ?? [])
    assert.deepEqual(calls.map((item) => JSON.parse(item.function.arguments)), [{ filePath: '/tmp/a' }], `chunk size ${size}`)
  }
})

test('tags quoted in an unfinished call are not run while the call is still streaming', () => {
  const parser = new ToolStreamParser(plan('managed_xml'))
  const open = '<|DAILYWORKMATE|tool_calls><|DAILYWORKMATE|invoke name="default_api:read_file"><|DAILYWORKMATE|parameter name="filePath"><![CDATA['
  assert.deepEqual(parser.push(`${open}${call}`, baseChunk), [])
  const chunks = parser.push(']]></|DAILYWORKMATE|parameter></|DAILYWORKMATE|invoke></|DAILYWORKMATE|tool_calls>', baseChunk)
  assert.deepEqual(chunks.map((chunk) => JSON.parse(chunk.choices[0].delta.tool_calls[0].function.arguments)), [{ filePath: call }])
})
