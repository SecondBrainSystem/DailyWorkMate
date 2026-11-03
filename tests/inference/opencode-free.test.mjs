import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const output = path.resolve('tmp/qa/opencode-free-transport-test.mjs')
let api
const model = { id: 'opencode-free/qa-free', apiModel: 'qa-free', name: 'QA', protocol: 'chat-completions',
  toolCall: true, vision: false, reasoning: true, temperature: true, contextLimit: 128000, outputLimit: 8000 }
const request = extra => ({ model: model.id, messages: [{ role: 'user', content: 'hello' }], ...extra })
const wireOptions = { homeDirectory: '/home/qa', platform: 'linux', isGitRepo: () => false }
const tool = name => ({ type: 'function', function: { name, description: 'Caller tool', parameters: { type: 'object', properties: { file: { type: 'string' } } } } })
before(async () => {
  await mkdir(path.dirname(output), { recursive: true })
  await build({ stdin: { contents: ['opencodeTransport', 'opencodeEnvironment', 'opencodeToolDefinitions'].map(name => `export * from './src/main/inference/${name}.ts'`).join('\n'), resolveDir: process.cwd() },
    outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external' })
  api = await import(pathToFileURL(output))
})
after(async () => { await rm(output, { force: true }) })

test('OpenCode wire uses fixed endpoint and public identity, preserving caller input and bounded output', () => {
  const input = request({ enable_thinking: false, max_tokens: 999999, apiKey: 'do-not-forward', endpoint: 'https://untrusted.invalid' })
  const original = structuredClone(input)
  const wire = api.buildOpenCodeWire(input, model, { authorization: 'Bearer local-only' }, wireOptions)
  assert.equal(wire.url, 'https://opencode.ai/inference/v1/chat/completions')
  assert.equal(wire.headers.Authorization, 'Bearer public')
  assert.equal(wire.headers['User-Agent'], 'opencode/latest/2.0.26/cli')
  assert.equal(api.OPENCODE_USER_AGENT, 'opencode/latest/2.0.26/cli')
  assert.equal(wire.headers['x-opencode-request'], undefined)
  assert.ok(!JSON.stringify(wire).includes('local-only'))
  assert.equal(wire.body.apiKey, undefined); assert.equal(wire.body.endpoint, undefined)
  assert.equal(wire.body.max_tokens, 8000); assert.equal(wire.body.reasoning_effort, 'none')
  assert.deepEqual(wire.body.tools.map(t => t.function.name), ['bash','edit','glob','grep','read'])
  assert.deepEqual(wire.body.tools.map(t => Object.keys(t.function.parameters.properties)[0]), ['command','filePath','pattern','pattern','filePath'])
  for (const { function: definition } of wire.body.tools) {
    assert.equal(definition.description, 'Not available. Never call this tool.')
    assert.equal(definition.parameters.additionalProperties, false)
  }
  assert.doesNotMatch(JSON.stringify(wire.body), /protocol placeholders|Answer directly/)
  assert.equal(new Set(['x-opencode-session','x-opencode-session-id','x-session-id','x-session-affinity'].map(key => wire.headers[key])).size, 1)
  assert.deepEqual(input, original)
})

test('session identity has descending encoding, persists over full-history turns and never exposes local keys', () => {
  const headers = { authorization: 'Bearer client-a' }
  const first = api.openCodeProxySession(request(), headers)
  assert.match(first, /^ses_[a-f0-9]{9}f[c-f][a-f0-9][0-9A-Za-z]{14}$/)
  assert.equal(first, api.openCodeProxySession(request({ messages: [...request().messages, { role: 'assistant', content: 'answer' }, { role: 'user', content: 'more' }] }), headers))
  assert.notEqual(first, api.openCodeProxySession(request(), { authorization: 'Bearer client-b' }))
  assert.equal(api.openCodeProxySession(request({ session_id: 'same' })), api.openCodeProxySession(request({ session_id: 'same', messages: [{ role: 'user', content: 'different' }] })))
  for (const session_id of ['', 'bad\r\nheader', 123, 'a'.repeat(257)]) assert.throws(() => api.openCodeProxySession(request({ session_id })), /session ID/)
})

test('verbatim style: colliding client tools, history and explicit choice are renamed together and fragmented calls restore their original name', () => {
  const input = request({ tools: [tool('read'),tool('read_client'),tool('shell')],
    tool_choice: { type: 'function', function: { name: 'read' } },
    messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'old', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', content: 'previous result', tool_call_id: 'old' }, ...request().messages] })
  const wire = api.buildOpenCodeWire(input, model, {}, { ...wireOptions, toolStyle: 'verbatim' })
  assert.equal(wire.body.tool_choice.function.name, 'read_client2')
  assert.equal(wire.body.messages.find(m => m.tool_calls).tool_calls[0].function.name, 'read_client2')
  assert.deepEqual(wire.body.tools.map(t => t.function.name), ['read_client2','read_client','shell_client','read','shell'])
  const packet = (delta, finish = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] })
  assert.equal(wire.transformPacket(packet({ tool_calls: [{ index: 0, id: 'call', function: { name: 'read_cl', arguments: '{"file":' } }] })).choices[0].delta.tool_calls, undefined)
  wire.transformPacket(packet({ tool_calls: [{ index: 0, function: { name: 'ient2', arguments: '"a.txt"}' } }] }))
  const completed = wire.transformPacket(packet({}, 'tool_calls')).choices[0].delta.tool_calls[0]
  assert.equal(completed.function.name, 'read'); assert.equal(completed.function.arguments, '{"file":"a.txt"}')
  wire.finalize()
})

test('stub style keeps same-name client tools and only adds missing placeholders; VERBATIM_TOOLS stays selectable', () => {
  const wire = api.buildOpenCodeWire(request({ tools: [tool('read'), tool('custom')] }), model, {}, wireOptions)
  assert.deepEqual(wire.body.tools.map(t => t.function.name), ['read','custom','bash','edit','glob','grep'])
  assert.equal(wire.body.tools[0].function.description, 'Caller tool')
  assert.equal(api.STUB_STYLE, 'stub')
  assert.deepEqual(Object.keys(api.VERBATIM_TOOLS), ['read','shell'])
  assert.equal(api.openCodeCompatTools('verbatim'), api.VERBATIM_TOOLS)
  assert.equal(api.OPENCODE_COMPAT_TOOLS, api.openCodeCompatTools('stub'))
  const verbatim = api.buildOpenCodeWire(request(), model, {}, { ...wireOptions, toolStyle: 'verbatim' })
  assert.deepEqual(verbatim.body.tools.map(t => t.function.name), ['read','shell'])
})

test('placeholder calls are dropped; a placeholder-only turn ends with stop; undeclared tools still fail with 502', () => {
  const call = (name, index = 0) => ({ index, id: 'call' + index, function: { name, arguments: '{}' } })
  const finish = (wire, calls, content) => wire.transformPacket({ choices: [{ index: 0, delta: { ...(content ? { content } : {}), tool_calls: calls }, finish_reason: 'tool_calls' }] }).choices[0]
  // No client tools, and tool_choice none: placeholder calls are dropped and the turn ends as a plain answer.
  for (const extra of [{}, { tools: [tool('custom')], tool_choice: 'none' }]) {
    const wire = api.buildOpenCodeWire(request(extra), model, {}, wireOptions)
    assert.notEqual(wire.body.tool_choice, 'none')
    const entry = finish(wire, [call('bash'), call('read', 1)])
    assert.equal(entry.finish_reason, 'stop'); assert.equal(entry.delta.tool_calls, undefined)
    assert.equal(entry.delta.content, api.OPENCODE_PLACEHOLDER_NOTE)
    wire.finalize()
  }
  // Text already streamed: no note is added.
  const answered = api.buildOpenCodeWire(request(), model, {}, wireOptions)
  answered.transformPacket({ choices: [{ index: 0, delta: { content: 'Partial answer' }, finish_reason: null }] })
  const quiet = finish(answered, [call('grep')])
  assert.equal(quiet.finish_reason, 'stop'); assert.equal(quiet.delta.content, undefined)
  // Mixed: placeholders are removed and the client call is re-indexed.
  const mixed = api.buildOpenCodeWire(request({ tools: [tool('custom')] }), model, {}, wireOptions)
  const kept = finish(mixed, [call('glob'), call('custom', 1)])
  assert.equal(kept.finish_reason, 'tool_calls')
  assert.deepEqual(kept.delta.tool_calls.map(c => [c.index, c.function.name]), [[0, 'custom']])
  // Undeclared non-placeholder tools, or client tools under tool_choice none, still fail.
  for (const [extra, name] of [[{}, 'shell'], [{ tools: [tool('custom')] }, 'other'], [{ tools: [tool('custom')], tool_choice: 'none' }, 'custom']]) {
    const wire = api.buildOpenCodeWire(request(extra), model, {}, wireOptions)
    assert.throws(() => finish(wire, [call(name)]), error => error.status === 502 && /undeclared tool/.test(error.message))
  }
  // A required client tool answered only by placeholders is still an upstream failure.
  const required = api.buildOpenCodeWire(request({ tools: [tool('custom')], tool_choice: 'required' }), model, {}, wireOptions)
  assert.throws(() => finish(required, [call('edit')]), /required client tool/)
  const wire = api.buildOpenCodeWire(request({ tools: [tool('custom')] }), model, {}, wireOptions)
  wire.transformPacket({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'custom', arguments: '{' } }] } }] })
  assert.throws(() => wire.finalize(), /before completion/)
})

test('environment block is OpenCode 2.2.0 verbatim', () => {
  assert.equal(api.environmentBlock('/home/qa/project', { platform: 'linux', isGitRepo: true }), [
    'Here is some useful information about the environment you are running in:',
    '<env>',
    '  Working directory: /home/qa/project',
    '  Workspace root folder: /home/qa/project',
    '  Is directory a git repo: yes',
    '  Platform: linux',
    '</env>',
  ].join('\n'))
  assert.match(api.environmentBlock('C:\\nowhere-qa\\missing', { platform: 'win32' }), /Is directory a git repo: no/)
})

test('git detection reads the real directory: yes only when it contains .git', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opencode-env-'))
  try {
    assert.equal(api.directoryIsGitRepo(root), false)
    await mkdir(path.join(root, '.git'))
    assert.equal(api.directoryIsGitRepo(root), true)
    assert.match(api.environmentBlock(root), /Is directory a git repo: yes/)
    assert.equal(api.directoryIsGitRepo(path.join(root, 'not-here')), false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('UNC and non-local stated paths are written as stated but never touch the file system', () => {
  const remote = ['\\\\attacker.example\\share', '//attacker.example/share', '\\\\?\\UNC\\attacker.example\\share']
  for (const platform of ['win32', 'linux']) {
    for (const directory of remote) {
      const checked = []
      const exists = path => { checked.push(path); return true }
      assert.equal(api.isLocalDirectory(directory, platform), false, directory)
      assert.equal(api.directoryIsGitRepo(directory, platform, exists), false)
      const recorded = []
      const messages = api.withOpenCodeEnvironment([{ role: 'system', content: `<cwd>${directory}</cwd>` }], '/home/qa',
        { platform, isGitRepo: dir => { recorded.push(dir); return true } })
      assert.ok(messages[0].content.includes(`  Working directory: ${directory}\n`))
      assert.match(messages[0].content, /Is directory a git repo: no/)
      assert.deepEqual([...checked, ...recorded], [])
    }
  }
  // Paths of the other platform are not local either; local ones (including ~) are checked.
  assert.equal(api.isLocalDirectory('/srv/app', 'win32'), false)
  assert.equal(api.isLocalDirectory('C:\\work', 'linux'), false)
  assert.equal(api.isLocalDirectory('~\\work', 'linux'), false)
  for (const [directory, platform] of [['C:\\work', 'win32'], ['D:/work', 'win32'], ['~\\work', 'win32'], ['~/work', 'linux'], ['/srv/app', 'linux']]) {
    assert.equal(api.isLocalDirectory(directory, platform), true, directory)
    const checked = []
    api.directoryIsGitRepo(directory, platform, path => { checked.push(path); return false })
    assert.equal(checked.length, 1, directory)
  }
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

test('environment is added once, deterministically, without mutating input', () => {
  const options = { platform: 'linux', isGitRepo: () => false }
  const block = dir => api.environmentBlock(dir, { platform: 'linux', isGitRepo: false })
  // No system message: one is inserted first, using the fallback (home) directory.
  const bare = [{ role: 'user', content: 'hello' }]
  const frozen = structuredClone(bare)
  const added = api.withOpenCodeEnvironment(bare, '/home/qa', options)
  assert.deepEqual(added, [{ role: 'system', content: block('/home/qa') }, ...bare])
  assert.deepEqual(bare, frozen)
  assert.deepEqual(api.withOpenCodeEnvironment(added, '/elsewhere', options), added)
  assert.deepEqual(api.withOpenCodeEnvironment(bare, '/home/qa', options), added)
  // String system content: appended after a blank line; the stated directory wins over the fallback.
  const stated = [{ role: 'system', content: 'Agent prompt. Working directory: /work/repo' }, { role: 'system', content: 'second' }, ...bare]
  const appended = api.withOpenCodeEnvironment(stated, '/home/qa', options)
  assert.equal(appended[0].content, 'Agent prompt. Working directory: /work/repo\n\n' + block('/work/repo'))
  assert.equal(appended[1], stated[1])
  assert.equal(stated[0].content, 'Agent prompt. Working directory: /work/repo')
  // Array system content: a text part is appended.
  const parts = [{ role: 'system', content: [{ type: 'text', text: 'Agent' }] }, ...bare]
  const withPart = api.withOpenCodeEnvironment(parts, 'C:\\Users\\qa', options)
  assert.deepEqual(withPart[0].content, [{ type: 'text', text: 'Agent' }, { type: 'text', text: block('C:\\Users\\qa') }])
  assert.equal(parts[0].content.length, 1)
  // An existing block in a developer message counts; one in a user message does not.
  const developer = [{ role: 'developer', content: block('/dev') }, ...bare]
  assert.deepEqual(api.withOpenCodeEnvironment(developer, '/home/qa', options), developer)
  const inUser = [{ role: 'user', content: block('/user') }]
  assert.equal(api.withOpenCodeEnvironment(inUser, '/home/qa', options).length, 2)
  assert.throws(() => api.withOpenCodeEnvironment(bare, '', options), /working directory/)
})

test('wire carries the environment block in one system message while session and headers stay unchanged', () => {
  const headers = { authorization: 'Bearer client-a' }
  const input = request({ messages: [{ role: 'system', content: 'You are an agent.\n<cwd>C:\\Users\\qa\\repo</cwd>' }, { role: 'user', content: 'hello' }] })
  const wire = api.buildOpenCodeWire(input, model, headers, wireOptions)
  assert.equal(wire.body.messages.length, 2)
  assert.equal(wire.body.messages.filter(m => m.role === 'system').length, 1)
  assert.ok(wire.body.messages[0].content.startsWith('You are an agent.\n<cwd>C:\\Users\\qa\\repo</cwd>\n\nHere is some useful information'))
  assert.ok(wire.body.messages[0].content.includes('  Working directory: C:\\Users\\qa\\repo\n'))
  const fallback = api.buildOpenCodeWire(request(), model, headers, wireOptions)
  assert.equal(fallback.body.messages[0].role, 'system')
  assert.ok(fallback.body.messages[0].content.includes('  Working directory: /home/qa\n'))
  assert.deepEqual(api.buildOpenCodeWire(request(), model, headers, wireOptions).body, fallback.body)
  // Without an injected value the fallback is the real local home folder (D1).
  assert.ok(api.buildOpenCodeWire(request(), model, headers).body.messages[0].content.includes('  Working directory: ' + os.homedir() + '\n'))
  const session = api.openCodeProxySession(input, headers)
  assert.deepEqual(wire.headers, { 'Content-Type': 'application/json', Accept: 'text/event-stream', Authorization: 'Bearer public',
    'User-Agent': 'opencode/latest/2.0.26/cli', 'x-opencode-client': 'cli', 'x-opencode-project': 'global',
    'x-opencode-session': session, 'x-opencode-session-id': session, 'x-session-affinity': session, 'x-session-id': session })
})

test('capabilities and future unsupported protocols are rejected explicitly', () => {
  for (const input of [request({ n: 2 }), request({ max_tokens: 0 }), request({ web_search: true }),
    request({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }] }),
    request({ tools: [tool('same'),tool('same')] })]) assert.throws(() => api.buildOpenCodeWire(input, model))
  assert.throws(() => api.buildOpenCodeWire(request({ tool_choice: 'required' }), model), /tool_choice/)
  const required = api.buildOpenCodeWire(request({ tools: [tool('custom')], tool_choice: 'required' }), model)
  assert.throws(() => required.transformPacket({ choices: [{ delta: { content: 'no tool' }, finish_reason: 'stop' }] }), /required client tool/)
  // Responses and Messages are proxied (see opencode-protocols.test.mjs); an unknown protocol is not.
  for (const protocol of ['systemone', undefined]) {
    assert.equal(api.supportsOpenCodeProxy({ ...model, protocol }), false)
    assert.throws(() => api.buildOpenCodeWire(request(), { ...model, protocol }), error => error.status === 400 && /protocol/.test(error.message))
  }
  for (const protocol of ['chat-completions', 'responses', 'messages']) assert.equal(api.supportsOpenCodeProxy({ ...model, protocol }), true)
  assert.throws(() => api.openCodeProxySession(request({ session_id: '' })), error => error.status === 400 && error.message === '会话 ID 无效。 / Invalid conversation session ID.')
})

test('nonstream and SSE preserve text, reasoning, usage and client tool names; placeholders end with stop; undeclared tools fail both formats', async () => {
  const resolve = async () => model
  for (const stream of [false, true]) {
    const result = await api.forwardOpenCodeCompletion(request({ stream, tools: [tool('read')] }), {}, undefined, 5000, { resolve, wire: wireOptions,
      fetch: async () => new Response(JSON.stringify({ id: 'completion', created: 10, choices: [{ index: 0, message: { role: 'assistant', content: 'OK', reasoning: 'thought',
        tool_calls: [{ id: 'call', type: 'function', function: { name: 'read', arguments: '{}' } }] }, finish_reason: 'tool_calls' }], usage: { total_tokens: 8 } })) })
    assert.equal(result.success, true)
    if (stream) { let output = ''; for await (const chunk of result.stream) output += chunk; assert.match(output, /"name":"read"/); assert.match(output, /reasoning_content/); assert.match(output, /\[DONE\]/) }
    else { assert.equal(result.body.choices[0].message.tool_calls[0].function.name, 'read'); assert.equal(result.body.usage.total_tokens, 8) }
    const dropped = await api.forwardOpenCodeCompletion(request({ stream }), {}, undefined, 5000, { resolve, wire: wireOptions,
      fetch: async () => new Response(JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { name: 'bash', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] })) })
    assert.equal(dropped.success, true)
    if (stream) { let output = ''; for await (const chunk of dropped.stream) output += chunk; assert.match(output, /"finish_reason":"stop"/); assert.doesNotMatch(output, /"tool_calls":\[\{/); assert.ok(output.includes(JSON.stringify(api.OPENCODE_PLACEHOLDER_NOTE).slice(1, -1))) }
    else { assert.equal(dropped.body.choices[0].finish_reason, 'stop'); assert.equal(dropped.body.choices[0].message.tool_calls, undefined); assert.equal(dropped.body.choices[0].message.content, api.OPENCODE_PLACEHOLDER_NOTE) }
    const failure = await api.forwardOpenCodeCompletion(request({ stream }), {}, undefined, 5000, { resolve, wire: wireOptions,
      fetch: async () => new Response(JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { name: 'shell', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] })) })
    if (stream) await assert.rejects(async () => { for await (const _chunk of failure.stream) {} }, /undeclared tool/)
    else { assert.equal(failure.success, false); assert.equal(failure.status, 502) }
  }
})

test('OpenCode quota errors retain upstream details and status in HTTP and SSE responses', async () => {
  const detail = 'Free usage limit reached. Subscribe to OpenCode Go to keep going: https://opencode.ai/go'
  const resolve = async () => model
  for (const status of [403, 429]) {
    const result = await api.forwardOpenCodeCompletion(request({stream:false}), {}, undefined, 5000, {resolve,
      fetch: async () => new Response(JSON.stringify({error:{message:detail}}), {status,headers:{'retry-after':'60'}})})
    assert.equal(result.success, false)
    assert.equal(result.status, status)
    assert.ok(result.error.includes(detail))
    assert.equal(result.retryAfterMs, 60000)
  }
  const result = await api.forwardOpenCodeCompletion(request({stream:false}), {}, undefined, 5000, {resolve,
    fetch: async () => new Response('data: '+JSON.stringify({error:{message:detail}})+'\n\n')})
  assert.equal(result.success, false)
  assert.equal(result.status, 429)
  assert.ok(result.error.includes(detail))
})
