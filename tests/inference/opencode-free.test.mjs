import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const output = path.resolve('tmp/qa/opencode-free-transport-test.mjs')
let api
const model = { id: 'opencode-free/qa-free', apiModel: 'qa-free', name: 'QA', protocol: 'chat-completions',
  toolCall: true, vision: false, reasoning: true, temperature: true, contextLimit: 128000, outputLimit: 8000 }
const request = extra => ({ model: model.id, messages: [{ role: 'user', content: 'hello' }], ...extra })
const NOW = Date.UTC(2026, 11, 7, 12)
const wireOptions = { homeDirectory: '/home/qa', platform: 'linux', now: NOW }
const tool = name => ({ type: 'function', function: { name, description: 'Caller tool', parameters: { type: 'object', properties: { file: { type: 'string' } } } } })
const OFFICIAL = ['edit', 'glob', 'grep', 'patch', 'question', 'read', 'shell', 'skill', 'subagent', 'todowrite', 'webfetch', 'websearch', 'write']
const H = name => 'mcp_' + createHash('sha256').update(name).digest('hex').slice(0, 12)
const DAY = 86_400_000
before(async () => {
  await mkdir(path.dirname(output), { recursive: true })
  await build({ stdin: { contents: ['opencodeTransport', 'opencodeEnvironment', 'opencodeShape', 'bunFetch'].map(name => `export * from './src/main/inference/${name}.ts'`).join('\n'), resolveDir: process.cwd() },
    outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external' })
  api = await import(pathToFileURL(output))
})
after(async () => { await rm(output, { force: true }) })

test('OpenCode wire: client path, 2.2.3 identity, official prompt and tools, bounded output; caller input untouched', () => {
  const input = request({ enable_thinking: false, max_tokens: 999999, apiKey: 'do-not-forward', endpoint: 'https://untrusted.invalid' })
  const original = structuredClone(input)
  const wire = api.buildOpenCodeWire(input, model, { authorization: 'Bearer local-only' }, wireOptions)
  assert.equal(wire.url, 'https://opencode.ai/inference/openai/v1/chat/completions')
  assert.equal(wire.headers.Authorization, 'Bearer public')
  assert.equal(wire.headers['User-Agent'], 'opencode/latest/2.2.3/cli')
  assert.equal(api.OPENCODE_USER_AGENT, 'opencode/latest/2.2.3/cli')
  assert.equal(wire.headers['x-opencode-client'], 'cli')
  assert.match(wire.headers['x-opencode-project'], /^[0-9a-f]{40}$/)
  // Accept is the transport's (Bun sends */* as the client does); v1-only headers are never sent.
  for (const name of ['Accept', 'accept', 'x-opencode-request', 'x-api-key']) assert.equal(wire.headers[name], undefined, name)
  assert.equal(new Set(['x-opencode-session', 'x-opencode-session-id', 'x-session-id', 'x-session-affinity'].map(key => wire.headers[key])).size, 1)
  assert.equal(api.isOfficialSessionId(wire.headers['x-session-id']), true)
  assert.ok(!JSON.stringify(wire).includes('local-only'))
  assert.equal(wire.body.apiKey, undefined); assert.equal(wire.body.endpoint, undefined)
  assert.equal(wire.body.max_completion_tokens, 8000); assert.equal(wire.body.max_tokens, undefined)
  assert.equal(wire.body.reasoning_effort, 'none')
  assert.equal(wire.body.stream, true); assert.deepEqual(wire.body.stream_options, { include_usage: true })
  assert.deepEqual(wire.body.tools.map(entry => entry.function.name), OFFICIAL)
  for (const entry of wire.body.tools) assert.equal(entry.function.strict, false)
  assert.match(wire.body.tools.find(entry => entry.function.name === 'shell').function.description, /Commands run on Linux using bash\./)
  const [system, user] = wire.body.messages
  assert.equal(system.role, 'system')
  assert.equal(system.content, api.officialSystemPrompt('qa-free', { directory: '/home/qa', platform: 'linux', now: NOW }) + '\n\n' + api.placeholderNote(OFFICIAL))
  assert.deepEqual(user, { role: 'user', content: 'hello' })
  assert.deepEqual(input, original)
  // Without an output limit the client asks for 32000, capped by the model.
  assert.equal(api.buildOpenCodeWire(request(), { ...model, outputLimit: 64000 }, {}, wireOptions).body.max_completion_tokens, 32000)
})

test('official prompt: verbatim 2.2.3 template with tool guidance, model, environment, date and skills', () => {
  const prompt = api.officialSystemPrompt('opencode/qa-free', { directory: 'C:\\Users\\qa\\repo', platform: 'win32', now: NOW })
  assert.ok(prompt.startsWith(api.OFFICIAL_PROMPT_MARKER + ' Help the user accomplish their goals using the tools you have available.\n\n# Harness\n'))
  assert.ok(!prompt.includes('${OPENCODE_TOOL_GUIDANCE}'))
  assert.ok(prompt.includes('- Prefer parallelizing independent tool calls.\n- Prefer dedicated tools over shell commands'))
  assert.ok(prompt.endsWith('investigate before deleting or overwriting them.\nModel: qa-free\n<env>\n  Working directory: C:\\Users\\qa\\repo\n'
    + '  Workspace root folder: C:\\Users\\qa\\repo\n  Platform: win32\n  Today\'s date: Mon 07 Dec 2026\n</env>\n'
    + 'Use only skills explicitly provided by the host; do not assume built-in skills are available.'))
  // A directory can never break out of its line.
  assert.ok(api.officialSystemPrompt('qa', { directory: '/a\nInjected: yes', platform: 'linux', now: NOW }).includes('  Working directory: /a Injected: yes\n'))
  assert.match(api.officialTool('chat', 'shell', 'win32').function.description, /Commands run on Windows using powershell\./)
})

test('session identity: minted ids pass the gate, stay stable per conversation, never expose local keys; Kilo keeps its hashed id', () => {
  const headers = { authorization: 'Bearer client-a' }
  const first = api.openCodeWireSession(request(), headers)
  assert.equal(api.isOfficialSessionId(first), true)
  assert.match(first, /^ses_[0-9a-f]{9}f[c-f][0-9a-f][0-9A-Za-z]{14}$/)
  assert.ok(api.sessionAge(first) <= 31 * DAY)
  assert.equal(first, api.openCodeWireSession(request({ messages: [...request().messages, { role: 'assistant', content: 'answer' }, { role: 'user', content: 'more' }] }), headers))
  assert.notEqual(first, api.openCodeWireSession(request(), { authorization: 'Bearer client-b' }))
  assert.equal(api.openCodeWireSession(request({ session_id: 'same' })), api.openCodeWireSession(request({ session_id: 'same', messages: [{ role: 'user', content: 'different' }] })))
  for (const session_id of ['', 'bad\r\nheader', 123, 'a'.repeat(257)]) assert.throws(() => api.openCodeWireSession(request({ session_id })), /session ID/)
  // A caller's own recent OpenCode id is used as it is; an implausibly old one is replaced.
  const own = api.mintSessionId('own conversation')
  assert.equal(api.openCodeWireSession(request({ session_id: own })), own)
  const stale = api.mintSessionId('stale conversation', Date.now() - 120 * DAY)
  assert.equal(api.isOfficialSessionId(stale), true)
  const replaced = api.openCodeWireSession(request({ session_id: stale }))
  assert.notEqual(replaced, stale); assert.equal(api.isOfficialSessionId(replaced), true)
  // Hash-derived ids land anywhere in the phase cycle: the gate refuses them, so they are never used as they are.
  const hashed = 'ses_' + createHash('sha256').update('x').digest('hex').slice(0, 12) + 'A'.repeat(14)
  assert.equal(api.isOfficialSessionId(hashed), false)
  // Kilo's task id: deterministic across turns and restarts.
  assert.equal(api.openCodeProxySession(request(), headers), api.openCodeProxySession(request(), headers))
  assert.match(api.openCodeProxySession(request(), headers), /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
  assert.throws(() => api.openCodeProxySession(request({ session_id: '' })), error => error.status === 400 && error.message === '会话 ID 无效。 / Invalid conversation session ID.')
  // The minted phase is today's UTC midnight minus at most 30 days, stored complemented.
  const now = Date.UTC(2026, 11, 7, 15)
  const minted = api.mintSessionId('phase', now)
  const age = api.sessionAge(minted, now)
  assert.ok(age >= 15 * 3_600_000 && age <= 30 * DAY + 15 * 3_600_000, String(age))
})

test('caller tools travel as handles with plain-space-free descriptions; references, history and fragmented calls follow', () => {
  const input = request({ tools: [tool('read'), tool('get_weather'), tool('bash')],
    tool_choice: { type: 'function', function: { name: 'read' } },
    messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'old', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', content: 'previous result', tool_call_id: 'old' }, ...request().messages] })
  const wire = api.buildOpenCodeWire(input, model, {}, wireOptions)
  assert.deepEqual(wire.body.tools.map(entry => entry.function.name), [H('read'), H('get_weather'), H('bash'), ...OFFICIAL])
  assert.equal(wire.body.tools[0].function.description, 'Caller\u00a0tool')
  assert.deepEqual(wire.body.tools[0].function.parameters, tool('read').function.parameters)
  // The official definitions are appended verbatim, whatever the caller named its own tools.
  assert.deepEqual(wire.body.tools.find(entry => entry.function.name === 'shell'), api.officialTool('chat', 'shell', 'linux'))
  assert.deepEqual(wire.body.tool_choice, { type: 'function', function: { name: H('read') } })
  assert.equal(wire.body.messages.find(message => message.tool_calls).tool_calls[0].function.name, H('read'))
  assert.ok(!JSON.stringify(wire.body).includes('get_weather'))
  const packet = (delta, finish = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] })
  const handle = H('read')
  assert.equal(wire.transformPacket(packet({ tool_calls: [{ index: 0, id: 'call', function: { name: handle.slice(0, 6), arguments: '{"file":' } }] })).choices[0].delta.tool_calls, undefined)
  wire.transformPacket(packet({ tool_calls: [{ index: 0, function: { name: handle.slice(6), arguments: '"a.txt"}' } }] }))
  const completed = wire.transformPacket(packet({}, 'tool_calls')).choices[0].delta.tool_calls[0]
  assert.equal(completed.function.name, 'read'); assert.equal(completed.function.arguments, '{"file":"a.txt"}')
  wire.finalize()
  // A real MCP name is the caller's own vocabulary, not a handle.
  assert.equal(api.isToolHandle('mcp__github__search'), false)
  assert.equal(api.isToolHandle(H('x')), true); assert.equal(api.isToolHandle(H('x') + '_2'), true)
})

test('history calls to tools the body no longer declares are dropped with their results; title requests ship unshaped', () => {
  const messages = [{ role: 'user', content: 'start' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'gone', type: 'function', function: { name: 'removed_tool', arguments: '{}' } },
      { id: 'kept', type: 'function', function: { name: 'custom', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'gone', content: 'old result' }, { role: 'tool', tool_call_id: 'kept', content: 'kept result' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'gone2', type: 'function', function: { name: 'removed_tool', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'gone2', content: 'old result 2' }, { role: 'user', content: 'next' }]
  const { body } = api.buildOpenCodeWire(request({ tools: [tool('custom')], messages }), model, {}, wireOptions)
  const serialized = JSON.stringify(body.messages)
  assert.ok(!serialized.includes('removed_tool') && !serialized.includes('old result'))
  assert.ok(serialized.includes('kept result'))
  assert.deepEqual(body.messages.find(message => message.tool_calls).tool_calls.map(call => call.id), ['kept'])
  // A toolless title request is sent as the caller wrote it.
  const title = request({ messages: [{ role: 'system', content: 'You are a title generator.' }, { role: 'user', content: 'Generate a title for this conversation: hello' }] })
  const titled = api.buildOpenCodeWire(title, model, {}, wireOptions).body
  assert.deepEqual(titled.messages, title.messages)
  assert.equal(titled.tools, undefined)
  assert.equal(api.isTitleRequest({ messages: title.messages, tools: [tool('x')] }, 'chat'), false)
})

test('official prompt goes before the caller system text once; array content keeps its blocks; stated directories count', () => {
  const stated = api.buildOpenCodeWire(request({ messages: [{ role: 'system', content: 'You are an agent.\n<cwd>C:\\Users\\qa\\repo</cwd>' }, { role: 'user', content: 'hello' }] }), model, {}, wireOptions)
  assert.equal(stated.body.messages.length, 2)
  const text = stated.body.messages[0].content
  assert.ok(text.startsWith(api.OFFICIAL_PROMPT_MARKER))
  assert.ok(text.includes('  Working directory: C:\\Users\\qa\\repo\n'))
  assert.ok(text.endsWith('\n\nYou are an agent.\n<cwd>C:\\Users\\qa\\repo</cwd>\n\n' + api.placeholderNote(OFFICIAL)))
  const blocks = api.buildOpenCodeWire(request({ messages: [{ role: 'system', content: [{ type: 'text', text: 'Agent' }] }, { role: 'user', content: 'hi' }] }), model, {}, wireOptions)
  assert.deepEqual(blocks.body.messages[0].content.map(part => part.text.slice(0, 20)), [api.OFFICIAL_PROMPT_MARKER.slice(0, 20), 'Agent', 'Do not call `edit`, ']
    .map(value => value.slice(0, 20)))
  const own = api.OFFICIAL_PROMPT_MARKER + ' Already here.'
  const kept = api.buildOpenCodeWire(request({ messages: [{ role: 'system', content: own }, { role: 'user', content: 'hi' }] }), model, {}, wireOptions)
  assert.equal(kept.body.messages[0].content, own + '\n\n' + api.placeholderNote(OFFICIAL))
  // Without an injected value the fallback is the real local home folder.
  assert.ok(api.buildOpenCodeWire(request(), model, {}).body.messages[0].content.includes('  Working directory: ' + os.homedir() + '\n'))
})

test('stated directory recognises <cwd>, Working directory lines, Windows, POSIX, home and UNC paths', () => {
  const system = content => [{ role: 'system', content }, { role: 'user', content: 'hi' }]
  const cases = [
    ['<cwd>/home/a/project</cwd>', '/home/a/project'],
    ['<cwd> C:\\Users\\a\\repo </cwd>', 'C:\\Users\\a\\repo'],
    ['Working directory: C:\\Users\\a\\repo.', 'C:\\Users\\a\\repo'],
    ['The current working directory is `C:/work/app`.', 'C:/work/app'],
    ['working directory ~/code/app;', '~/code/app'],
    ['Working directory: \\\\server\\share\\proj', '\\\\server\\share\\proj'],
    ['WORKING DIRECTORY: /srv/app)', '/srv/app'],
  ]
  for (const [text, expected] of cases) assert.equal(api.statedDirectory(system(text)), expected, text)
  for (const text of ['Working directory: /', 'Working directory: ~/', 'Working directory: relative/path', 'no directory here']) {
    assert.equal(api.statedDirectory(system(text)), undefined, text)
  }
  assert.equal(api.statedDirectory([{ role: 'developer', content: [{ type: 'text', text: '<cwd>/dev/dir</cwd>' }] }]), '/dev/dir')
  assert.equal(api.statedDirectory([{ role: 'user', content: 'first: Working directory: /first' }, { role: 'user', content: 'Working directory: /second' }]), '/first')
  assert.equal(api.statedDirectory([{ role: 'assistant', content: 'Working directory: /assistant' }]), undefined)
})

test('official tool calls are dropped; an official-only turn ends with stop; undeclared tools still fail with 502', () => {
  const call = (name, index = 0) => ({ index, id: 'call' + index, function: { name, arguments: '{}' } })
  const finish = (wire, calls, content) => wire.transformPacket({ choices: [{ index: 0, delta: { ...(content ? { content } : {}), tool_calls: calls }, finish_reason: 'tool_calls' }] }).choices[0]
  // No client tools, and tool_choice none: official calls are dropped and the turn ends as a plain answer.
  for (const extra of [{}, { tools: [tool('custom')], tool_choice: 'none' }]) {
    const wire = api.buildOpenCodeWire(request(extra), model, {}, wireOptions)
    assert.equal(wire.body.tool_choice, undefined)
    assert.deepEqual(wire.body.tools.map(entry => entry.function.name), OFFICIAL)
    const entry = finish(wire, [call('shell'), call('read', 1)])
    assert.equal(entry.finish_reason, 'stop'); assert.equal(entry.delta.tool_calls, undefined)
    assert.equal(entry.delta.content, api.OPENCODE_PLACEHOLDER_NOTE)
    wire.finalize()
  }
  // Text already streamed: no note is added.
  const answered = api.buildOpenCodeWire(request(), model, {}, wireOptions)
  answered.transformPacket({ choices: [{ index: 0, delta: { content: 'Partial answer' }, finish_reason: null }] })
  const quiet = finish(answered, [call('grep')])
  assert.equal(quiet.finish_reason, 'stop'); assert.equal(quiet.delta.content, undefined)
  // Mixed: official calls are removed and the client call is re-indexed under its own name.
  const mixed = api.buildOpenCodeWire(request({ tools: [tool('custom')] }), model, {}, wireOptions)
  const kept = finish(mixed, [call('glob'), call(H('custom'), 1)])
  assert.equal(kept.finish_reason, 'tool_calls')
  assert.deepEqual(kept.delta.tool_calls.map(c => [c.index, c.function.name]), [[0, 'custom']])
  // A model calling the injected `read` is never mapped onto the caller's own `read`.
  const sameName = api.buildOpenCodeWire(request({ tools: [tool('read')] }), model, {}, wireOptions)
  assert.equal(finish(sameName, [call('read')]).finish_reason, 'stop')
  // Undeclared tools, or client tools under tool_choice none, still fail.
  for (const [extra, name] of [[{}, 'other'], [{ tools: [tool('custom')] }, 'other'], [{ tools: [tool('custom')], tool_choice: 'none' }, H('custom')]]) {
    const wire = api.buildOpenCodeWire(request(extra), model, {}, wireOptions)
    assert.throws(() => finish(wire, [call(name)]), error => error.status === 502 && /undeclared tool/.test(error.message))
  }
  // A required client tool answered only by official tools is still an upstream failure.
  const required = api.buildOpenCodeWire(request({ tools: [tool('custom')], tool_choice: 'required' }), model, {}, wireOptions)
  assert.throws(() => finish(required, [call('edit')]), /required client tool/)
  const wire = api.buildOpenCodeWire(request({ tools: [tool('custom')] }), model, {}, wireOptions)
  wire.transformPacket({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: H('custom'), arguments: '{' } }] } }] })
  assert.throws(() => wire.finalize(), /before completion/)
})

test('capabilities and future unsupported protocols are rejected explicitly', () => {
  for (const input of [request({ n: 2 }), request({ max_tokens: 0 }), request({ web_search: true }),
    request({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }] }),
    request({ tools: [tool('same'), tool('same')] })]) assert.throws(() => api.buildOpenCodeWire(input, model))
  assert.throws(() => api.buildOpenCodeWire(request({ tool_choice: 'required' }), model), /tool_choice/)
  const required = api.buildOpenCodeWire(request({ tools: [tool('custom')], tool_choice: 'required' }), model)
  assert.throws(() => required.transformPacket({ choices: [{ delta: { content: 'no tool' }, finish_reason: 'stop' }] }), /required client tool/)
  // Responses and Messages are proxied (see opencode-protocols.test.mjs); an unknown protocol is not.
  for (const protocol of ['systemone', undefined]) {
    assert.equal(api.supportsOpenCodeProxy({ ...model, protocol }), false)
    assert.throws(() => api.buildOpenCodeWire(request(), { ...model, protocol }), error => error.status === 400 && /protocol/.test(error.message))
  }
  for (const protocol of ['chat-completions', 'responses', 'messages']) assert.equal(api.supportsOpenCodeProxy({ ...model, protocol }), true)
})

test('nonstream and SSE restore client tool names, drop official calls and fail on undeclared tools', async () => {
  const resolve = async () => model
  for (const stream of [false, true]) {
    const result = await api.forwardOpenCodeCompletion(request({ stream, tools: [tool('read')] }), {}, undefined, 5000, { resolve, wire: wireOptions,
      fetch: async () => new Response(JSON.stringify({ id: 'completion', created: 10, choices: [{ index: 0, message: { role: 'assistant', content: 'OK', reasoning: 'thought',
        tool_calls: [{ id: 'call', type: 'function', function: { name: H('read'), arguments: '{}' } }] }, finish_reason: 'tool_calls' }], usage: { total_tokens: 8 } })) })
    assert.equal(result.success, true)
    if (stream) { let output = ''; for await (const chunk of result.stream) output += chunk; assert.match(output, /"name":"read"/); assert.doesNotMatch(output, /mcp_/); assert.match(output, /reasoning_content/); assert.match(output, /\[DONE\]/) }
    else { assert.equal(result.body.choices[0].message.tool_calls[0].function.name, 'read'); assert.equal(result.body.usage.total_tokens, 8) }
    const dropped = await api.forwardOpenCodeCompletion(request({ stream }), {}, undefined, 5000, { resolve, wire: wireOptions,
      fetch: async () => new Response(JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { name: 'shell', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] })) })
    assert.equal(dropped.success, true)
    if (stream) { let output = ''; for await (const chunk of dropped.stream) output += chunk; assert.match(output, /"finish_reason":"stop"/); assert.doesNotMatch(output, /"tool_calls":\[\{/); assert.ok(output.includes(JSON.stringify(api.OPENCODE_PLACEHOLDER_NOTE).slice(1, -1))) }
    else { assert.equal(dropped.body.choices[0].finish_reason, 'stop'); assert.equal(dropped.body.choices[0].message.tool_calls, undefined); assert.equal(dropped.body.choices[0].message.content, api.OPENCODE_PLACEHOLDER_NOTE) }
    const failure = await api.forwardOpenCodeCompletion(request({ stream }), {}, undefined, 5000, { resolve, wire: wireOptions,
      fetch: async () => new Response(JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { name: 'other', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] })) })
    if (stream) await assert.rejects(async () => { for await (const _chunk of failure.stream) {} }, /undeclared tool/)
    else { assert.equal(failure.success, false); assert.equal(failure.status, 502) }
  }
})

test('OpenCode quota errors retain upstream details and status in HTTP and SSE responses', async () => {
  const detail = 'Free usage limit reached. Subscribe to OpenCode Go to keep going: https://opencode.ai/go'
  const resolve = async () => model
  for (const status of [403, 429]) {
    const result = await api.forwardOpenCodeCompletion(request({ stream: false }), {}, undefined, 5000, { resolve,
      fetch: async () => new Response(JSON.stringify({ error: { message: detail } }), { status, headers: { 'retry-after': '60' } }) })
    assert.equal(result.success, false)
    assert.equal(result.status, status)
    assert.ok(result.error.includes(detail))
    assert.equal(result.retryAfterMs, 60000)
  }
  const result = await api.forwardOpenCodeCompletion(request({ stream: false }), {}, undefined, 5000, { resolve,
    fetch: async () => new Response('data: ' + JSON.stringify({ error: { message: detail } }) + '\n\n') })
  assert.equal(result.success, false)
  assert.equal(result.status, 429)
  assert.ok(result.error.includes(detail))
})

test('Bun runtime discovery takes no shell shims and reports a missing runtime as a bilingual 503', async () => {
  const empty = { PATH: '' }
  const home = path.join(os.tmpdir(), 'no-such-home-' + process.pid)
  assert.equal(api.findBunRuntime(empty, 'win32', home), undefined)
  assert.equal(api.findBunRuntime({ ...empty, DAILYWORKMATE_BUN: path.resolve('package.json') }, 'win32', home), undefined)
  await assert.rejects(api.bunFetch('https://example.invalid', {}, undefined), error => error.status === 503 && /Bun/.test(error.message) && /运行时/.test(error.message))
  const controller = new AbortController(); controller.abort(new Error('stopped'))
  await assert.rejects(api.bunFetch('https://example.invalid', { signal: controller.signal }, process.execPath), /stopped/)
})

// The app ships the OpenCode runtime, a Bun executable; run the bridge against a local server when it is present.
const runtime = path.resolve('companion/runtime/opencode-v2/node_modules/@opencode/cli/bin/opencode.exe')
test('Bun bridge streams status, headers and body from a local server, and abort ends the child', { skip: !existsSync(runtime) && 'OpenCode runtime not installed' }, async () => {
  let release
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      if (req.url === '/hold') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: first\n\n'); release = () => res.end(); return }
      res.writeHead(201, { 'content-type': 'application/json', 'x-echo': req.headers['x-test'] || '' })
      res.write(JSON.stringify({ method: req.method, ua: req.headers['user-agent'], body }).slice(0, 10))
      setTimeout(() => res.end(JSON.stringify({ method: req.method, ua: req.headers['user-agent'], body }).slice(10)), 50)
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  try {
    const response = await api.bunFetch(base + '/echo', { method: 'POST', headers: { 'x-test': 'yes', 'User-Agent': 'qa-agent' }, body: '{"中文":"ok"}' }, runtime)
    assert.equal(response.status, 201)
    assert.equal(response.headers.get('x-echo'), 'yes')
    assert.deepEqual(await response.json(), { method: 'POST', ua: 'qa-agent', body: '{"中文":"ok"}' })
    const controller = new AbortController()
    const held = await api.bunFetch(base + '/hold', { method: 'GET', signal: controller.signal }, runtime)
    const reader = held.body.getReader()
    assert.match(new TextDecoder().decode((await reader.read()).value), /first/)
    controller.abort(new Error('client left'))
    await assert.rejects(reader.read(), /client left/)
  } finally { release?.(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})
