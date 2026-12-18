import test from 'node:test'
import assert from 'node:assert/strict'
import { managedBracketProtocol } from '../../src/main/proxy/toolCalling/protocols/managedBracket.ts'
import { managedXmlProtocol } from '../../src/main/proxy/toolCalling/protocols/managedXml.ts'
import { anthropicToolUseProtocol } from '../../src/main/proxy/toolCalling/protocols/anthropicToolUse.ts'
import { codexResponsesProtocol } from '../../src/main/proxy/toolCalling/protocols/codexResponses.ts'

const tools = [
  {
    name: 'default_api:read_file',
    description: 'Read a file',
    parameters: { type: 'object' },
    source: 'openai' as const,
  },
]

test('managed bracket parses valid tool call', () => {
  const result = managedBracketProtocol.parse(
    '[function_calls]\n[call:default_api:read_file]{"filePath":"/tmp/a"}[/call]\n[/function_calls]',
    { tools, protocol: 'managed_bracket' },
  )

  assert.equal(result.toolCalls.length, 1)
  assert.equal(result.toolCalls[0].function.name, 'default_api:read_file')
  assert.equal(result.content, '')
})

test('managed xml parses valid DailyWorkMate tool call', () => {
  const result = managedXmlProtocol.parse(
    '<|DAILYWORKMATE|tool_calls><|DAILYWORKMATE|invoke name="default_api:read_file"><|DAILYWORKMATE|parameter name="filePath"><![CDATA[/tmp/a]]></|DAILYWORKMATE|parameter></|DAILYWORKMATE|invoke></|DAILYWORKMATE|tool_calls>',
    { tools, protocol: 'managed_xml' },
  )

  assert.equal(result.toolCalls.length, 1)
  assert.equal(result.toolCalls[0].function.name, 'default_api:read_file')
})

test('managed xml parses canonical XML compatibility form', () => {
  const result = managedXmlProtocol.parse(
    '<tool_calls><invoke name="default_api:read_file"><parameter name="filePath">/tmp/a</parameter></invoke></tool_calls>',
    { tools, protocol: 'managed_xml' },
  )

  assert.equal(result.toolCalls.length, 1)
  assert.equal(JSON.parse(result.toolCalls[0].function.arguments).filePath, '/tmp/a')
})

test('managed xml ignores fenced tool examples', () => {
  const result = managedXmlProtocol.parse(
    '```xml\n<|DAILYWORKMATE|tool_calls><|DAILYWORKMATE|invoke name="default_api:read_file"><|DAILYWORKMATE|parameter name="filePath">fake</|DAILYWORKMATE|parameter></|DAILYWORKMATE|invoke></|DAILYWORKMATE|tool_calls>\n```',
    { tools, protocol: 'managed_xml' },
  )

  assert.equal(result.toolCalls.length, 0)
})

test('unknown tool name is rejected', () => {
  const result = managedBracketProtocol.parse(
    '[function_calls][call:missing_tool]{"x":1}[/call][/function_calls]',
    { tools, protocol: 'managed_bracket' },
  )

  assert.equal(result.toolCalls.length, 0)
  assert.deepEqual(result.invalidToolNames, ['missing_tool'])
})

test('managed XML parser rejects undeclared tool names and records invalid names', () => {
  const result = managedXmlProtocol.parse(
    '<|DAILYWORKMATE|tool_calls><|DAILYWORKMATE|invoke name="missing_tool">{}</|DAILYWORKMATE|invoke></|DAILYWORKMATE|tool_calls>',
    { tools, protocol: 'managed_xml' },
  )

  assert.equal(result.toolCalls.length, 0)
  assert.deepEqual(result.invalidToolNames, ['missing_tool'])
})

test('anthropic adapter parses antml function calls', () => {
  const result = anthropicToolUseProtocol.parse(
    '<antml:function_calls><antml:invoke name="default_api:read_file"><antml:parameters>{"filePath":"/tmp/a"}</antml:parameters></antml:invoke></antml:function_calls>',
    { tools, protocol: 'anthropic_tool_use' },
  )

  assert.equal(result.toolCalls.length, 1)
})

test('codex responses adapter parses response item function call', () => {
  const result = codexResponsesProtocol.parse(
    JSON.stringify({
      type: 'function_call',
      call_id: 'call_1',
      name: 'default_api:read_file',
      arguments: '{"filePath":"/tmp/a"}',
    }),
    { tools, protocol: 'codex_responses' },
  )

  assert.equal(result.toolCalls.length, 1)
  assert.equal(result.toolCalls[0].id, 'call_1')
})

const writeTool = {
  name: 'write',
  parameters: { type: 'object', properties: {
    content: { type: 'string' },
    mode: { enum: ['append', 'replace'] },
    note: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    limit: { type: 'number' },
    options: { type: 'object' },
  } },
  source: 'openai' as const,
}
const parameter = (name: string, value: string) => `<|DAILYWORKMATE|parameter name="${name}"><![CDATA[${value}]]></|DAILYWORKMATE|parameter>`
const writeBlock = (...parameters: string[]) => `<|DAILYWORKMATE|tool_calls><|DAILYWORKMATE|invoke name="write">${parameters.join('')}</|DAILYWORKMATE|invoke></|DAILYWORKMATE|tool_calls>`
const parseWrite = (content: string) => managedXmlProtocol.parse(content, { tools: [writeTool], protocol: 'managed_xml' })

test('string arguments in CDATA reach the tool exactly as written', () => {
  for (const content of [
    '# Setup\n\n```bash\nnpm install\n```\n\nDone\n',
    '{\n  "name": "demo"\n}\n',
    '1.10',
    '    return a\n',
    '&lt;b&gt; &amp;amp;',
    '<tool_calls><invoke name="write"><parameter name="content">quoted</parameter></invoke></tool_calls>',
    '',
  ]) {
    const result = parseWrite(`Writing it.\n${writeBlock(parameter('content', content))}`)
    assert.equal(result.toolCalls.length, 1, content)
    assert.deepEqual(JSON.parse(result.toolCalls[0].function.arguments), { content })
    assert.equal(result.content, 'Writing it.')
    // The same call in history is rendered back to the model without loss.
    const call = { id: 'c', index: 0, name: 'write', arguments: JSON.stringify({ content }), protocol: 'managed_xml' as const }
    assert.deepEqual(JSON.parse(parseWrite(managedXmlProtocol.formatAssistantToolCalls([call])).toolCalls[0].function.arguments), { content })
  }
})

test('XML arguments follow the type in the tool schema', () => {
  const result = parseWrite(writeBlock(parameter('mode', 'append'), parameter('note', 'null'), parameter('limit', '10'), parameter('options', '{"a":[1]}'), parameter('unlisted', '[2]')))
  assert.deepEqual(JSON.parse(result.toolCalls[0].function.arguments), { mode: 'append', note: null, limit: 10, options: { a: [1] }, unlisted: [2] })
  const plain = parseWrite('<tool_calls><invoke name="write"><parameter name="content"> 1 &lt; 2 </parameter></invoke></tool_calls>')
  assert.deepEqual(JSON.parse(plain.toolCalls[0].function.arguments), { content: '1 < 2' })
})

test('a fenced example beside a real call stays text and is not run', () => {
  const example = '```xml\n' + writeBlock(parameter('content', 'example')) + '\n```'
  const result = parseWrite(`${example}\n\n${writeBlock(parameter('content', 'real'))}`)
  assert.equal(result.toolCalls.length, 1)
  assert.deepEqual(JSON.parse(result.toolCalls[0].function.arguments), { content: 'real' })
  assert.equal(result.content, example)
})

test('managed bracket keeps fenced code inside arguments', () => {
  const content = 'Run:\n```bash\nnpm install\n```\n'
  const result = managedBracketProtocol.parse(`[function_calls]\n[call:write]${JSON.stringify({ content })}[/call]\n[/function_calls]`, { tools: [writeTool], protocol: 'managed_bracket' })
  assert.deepEqual(JSON.parse(result.toolCalls[0].function.arguments), { content })
})
