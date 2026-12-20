import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { BuiltinRunner, repair, trimHistory } from '../../src/main/agents/builtinRunner.ts'
import { ClaudeRunner, claudeRunArgs } from '../../src/main/agents/claudeRunner.ts'
import { CodexRunner, codexArgs, findCodex } from '../../src/main/agents/codexRunner.ts'
import { AgentToolServer } from '../../src/main/agents/toolServer.ts'
import { findClaudeCode } from '../../src/main/companion/claudeCode.ts'
import { workspaceTools } from '../../src/main/agents/workspaceTools.ts'

const setup = async t => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'dwm-runners-'))), project = path.join(home, 'project'), server = new AgentToolServer()
  await mkdir(project); await writeFile(path.join(project, 'a.txt'), 'needle 42\n')
  t.after(async () => { await server.close(); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) })
  const events = [], turn = { prompt: 'Read a.txt', instructions: 'Be brief.', directory: project, folders: [], native: 'none', account: 'app', model: 'qa-model', sessionId: '', signal: new AbortController().signal, onEvent: event => events.push(event), tools: workspaceTools([{ key: 'project', path: project, writable: true }]) }
  return { home, project, server, events, turn }
}
const listen = async (t, handle) => { const requests = [], http = createServer(async (request, response) => { let body = ''; for await (const chunk of request) body += chunk; let parsed; try { parsed = JSON.parse(body) } catch { parsed = body } requests.push({ url: request.url, method: request.method, headers: request.headers, body: parsed }); handle({ url: request.url, body: parsed }, response, requests) }); await new Promise(resolve => http.listen(0, '127.0.0.1', resolve)); t.after(() => { http.close(); http.closeAllConnections() }); return { requests, url: 'http://127.0.0.1:' + http.address().port } }
const sse = (response, events) => { response.writeHead(200, { 'Content-Type': 'text/event-stream' }); for (const event of events) response.write(typeof event === 'string' ? event : `data: ${JSON.stringify(event)}\n\n`); response.end() }
const delta = (delta, finish_reason = null) => ({ choices: [{ index: 0, delta, finish_reason }] })

test('the built-in agent calls tools, keeps its session and reports usage', async t => {
  const { home, turn, events } = await setup(t)
  const api = await listen(t, ({ body }, response, requests) => {
    if (requests.length === 1) { response.writeHead(503).end('{"error":{"message":"busy"}}'); return }
    if (body.messages.at(-1).role === 'user' && body.messages.length === 2) sse(response, [delta({ role: 'assistant', content: 'Let me look.' }), delta({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"pa' } }] }), delta({ tool_calls: [{ index: 0, function: { name: 'read_file', arguments: 'th":"a.txt"}' } }, { index: 1, id: 'c2', function: { name: 'nothing', arguments: '' } }] }, 'tool_calls'), { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } }, 'data: [DONE]\n\n'])
    else sse(response, [delta({ content: 'It says ' }), delta({ content: body.messages.at(-1).role === 'tool' ? '42.' : 'nothing new.' }, 'stop'), 'data: [DONE]\n\n'])
  })
  const runner = new BuiltinRunner({ home, connect: async model => ({ baseURL: api.url + '/v1', apiKey: 'key', model }) })
  const result = await runner.run(turn)
  assert.equal(result.text, 'It says 42.'); assert.equal(result.error, ''); assert.deepEqual(result.usage, { input: 7, output: 3, cached: 0 })
  assert.deepEqual(events.filter(event => event.type === 'tool').map(event => [event.name, event.title, event.status]), [['read_file', 'a.txt', 'running'], ['read_file', 'a.txt', 'completed'], ['nothing', '', 'running'], ['nothing', '', 'error']])
  assert.match(api.requests[2].body.messages.at(-2).content, /needle 42/); assert.equal(api.requests[1].headers.authorization, 'Bearer key')
  const next = await runner.run({ ...turn, prompt: 'Anything else?', sessionId: result.sessionId })
  assert.equal(next.text, 'It says nothing new.'); assert.equal(api.requests.at(-1).body.messages.length, 7)
})

test('a reply that breaks off is an error, long histories lose old tool output first, stopped calls get an answer', async t => {
  const { home, turn } = await setup(t)
  const api = await listen(t, (_request, response) => { response.writeHead(200, { 'Content-Type': 'text/event-stream' }); response.write(`data: ${JSON.stringify(delta({ content: 'half' }))}\n\n`); response.end() })
  await assert.rejects(new BuiltinRunner({ home, connect: async model => ({ baseURL: api.url, apiKey: 'key', model }) }).run(turn), /ended before/)
  const history = [{ role: 'system', content: 's' }, ...Array.from({ length: 6 }, (_, index) => ({ role: 'tool', tool_call_id: 'c' + index, content: 'x'.repeat(1000) }))]
  const trimmed = trimHistory(history, 4500)
  assert.deepEqual(trimmed.map(message => message.content.length > 500), [false, false, false, true, true, true, true])
  assert.deepEqual(repair([{ role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'x', arguments: '{}' } }] }]).map(message => message.role), ['assistant', 'tool'])
})

test('Claude Code gets permissions by removed tools and the token only through its environment', () => {
  const args = claudeRunArgs({ folders: ['/b'], native: 'read', instructions: 'Rules', model: '', tools: [{}] }, { id: 'id', resume: false }, 'http://127.0.0.1:1/mcp')
  assert.ok(args.join(' ').includes('--disallowedTools Edit,Write')); assert.ok(args.join(' ').includes('--add-dir /b')); assert.ok(args.includes('mcp__dailyworkmate')); assert.ok(!args.includes('--model')); assert.match(args.join(' '), /Bearer \$\{DAILYWORKMATE_AGENT_TOKEN\}/)
  const remote = claudeRunArgs({ folders: [], native: 'none', instructions: '', model: 'm', tools: [{}] }, { id: 'id', resume: true }, 'u')
  assert.equal(remote[remote.indexOf('--tools') + 1], ''); assert.ok(!remote.includes('Bash')); assert.ok(remote.includes('--resume'))
})

// Uses the Claude Code installed here, against a server of this test: no account and no other address is used.
const claude = process.env.DAILYWORKMATE_TEST_CLAUDE === '1' ? findClaudeCode() : null
test('the installed Claude Code reaches the project through the tools of one turn and resumes its session', { skip: !claude && 'set DAILYWORKMATE_TEST_CLAUDE=1 with Claude Code installed', timeout: 60000 }, async t => {
  const { home, server, turn, events } = await setup(t)
  const message = (content, stop_reason) => [`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'qa-model', content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: content.type === 'text' ? { type: 'text', text: '' } : { ...content, input: {} } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: content.type === 'text' ? { type: 'text_delta', text: content.text } : { type: 'input_json_delta', partial_json: JSON.stringify(content.input) } })}\n\n`,
    `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n`, `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 9 } })}\n\n`, 'event: message_stop\ndata: {"type":"message_stop"}\n\n']
  const api = await listen(t, ({ body, url }, response) => {
    if (!url.startsWith('/v1/messages') || url.includes('count_tokens') || !body.stream) { response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(url.includes('count_tokens') ? { input_tokens: 5 } : { id: 'm', type: 'message', role: 'assistant', model: 'qa-model', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } })); return }
    // Claude Code may append reminders of its own after the prompt or a tool result.
    const last = JSON.stringify(body.messages.slice(body.messages.findLastIndex(item => item.role === 'assistant') + 1))
    sse(response, last.includes('tool_result') ? message({ type: 'text', text: last.includes('needle 42') ? 'It says 42.' : 'No result: ' + last.slice(0, 300) }, 'end_turn') : last.includes('Read a.txt') ? message({ type: 'tool_use', id: 'toolu_1', name: 'mcp__dailyworkmate__read_file', input: { path: 'a.txt' } }, 'tool_use') : message({ type: 'text', text: 'Resumed with ' + body.messages.length }, 'end_turn'))
  })
  const runner = new ClaudeRunner({ home, server, locate: () => claude, connect: async model => ({ baseURL: api.url + '/v1', apiKey: 'key', model, protocol: 'anthropic', direct: true }) })
  const result = await runner.run(turn)
  assert.equal(result.error, ''); assert.equal(result.text, 'It says 42.')
  assert.deepEqual(events.filter(event => event.type === 'tool').map(event => [event.name, event.title, event.status]), [['read_file', 'a.txt', 'running'], ['read_file', '', 'completed']])
  const tools = api.requests.find(request => request.body?.stream)?.body.tools.map(tool => tool.name)
  assert.ok(!tools.some(name => /^(Bash|PowerShell|Read|Edit|Write|Glob|Grep|NotebookEdit|Task|Agent|WebFetch)$/.test(name)), 'no file or command tool of its own: ' + tools)
  const next = await runner.run({ ...turn, prompt: 'And now?', sessionId: result.sessionId })
  assert.match(next.text, /Resumed with [3-9]/)
})

test('Codex gets its sandbox, tools and session on the command line; its events become the same as the others\'', async t => {
  const { home, server, turn, events } = await setup(t), fake = path.join(home, 'codex.js'), log = path.join(home, 'log.json')
  await writeFile(fake, `
const fs = require('node:fs'), args = process.argv.slice(2); let input = ''
process.stdin.on('data', chunk => input += chunk).on('end', async () => {
  const value = key => { const item = args.find(arg => arg.startsWith('mcp_servers.dailyworkmate.' + key + '=')); return item && JSON.parse(item.slice(item.indexOf('=') + 1)) }
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + process.env[value('bearer_token_env_var')] }
  const answer = await fetch(value('url'), { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'a.txt' } } }) }).then(response => response.json())
  const refused = await fetch(value('url'), { method: 'POST', headers: { ...headers, Authorization: 'Bearer wrong' }, body: '{}' })
  fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args, input, answer, refused: refused.status, home: process.env.CODEX_HOME, key: process.env.DAILYWORKMATE_MODEL_KEY }))
  const say = value => console.log(JSON.stringify(value))
  say({ type: 'thread.started', thread_id: '0199a213-81c0-7800-8aa1-bbab2a035a53' }); say({ type: 'turn.started' })
  say({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: 'ls', status: 'in_progress' } }); say({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'ls', exit_code: 0, status: 'completed' } })
  say({ type: 'error', message: 'reconnecting 1/5' }); say({ type: 'item.completed', item: { id: 'item_3', type: 'agent_message', text: 'Done' } })
  if (input.includes('fail')) { say({ type: 'turn.failed', error: { message: 'limit reached' } }); process.exit(1) }
  say({ type: 'turn.completed', usage: { input_tokens: 8, cached_input_tokens: 2, output_tokens: 4 } })
})`)
  const launch = { file: process.execPath, prefix: [fake], display: fake }
  const runner = new CodexRunner({ home, server, locate: () => launch, connect: async () => ({ baseURL: 'http://127.0.0.1:1/v1', apiKey: 'app-key' }) })
  const result = await runner.run(turn), seen = JSON.parse(await readFile(log, 'utf8'))
  assert.deepEqual(result, { sessionId: '0199a213-81c0-7800-8aa1-bbab2a035a53', text: 'Done', error: '', usage: { input: 8, output: 4, cached: 2 } })
  assert.match(seen.answer.result.content[0].text, /needle 42/); assert.equal(seen.refused, 401); assert.equal(seen.key, 'app-key'); assert.match(seen.home, /orchestration/); assert.match(seen.input, /^Be brief\.[\s\S]*Read a\.txt$/)
  assert.ok(!seen.args.join(' ').includes('app-key')); assert.ok(seen.args.includes('features.shell_tool=false')); assert.equal(seen.args.at(-1), '-')
  assert.deepEqual(events.filter(event => event.type === 'tool').map(event => [event.name, event.title, event.status]), [['command', 'ls', 'running'], ['command', 'ls', 'completed']])
  const failed = await runner.run({ ...turn, prompt: 'fail', sessionId: result.sessionId })
  assert.equal(failed.error, 'limit reached')
  assert.deepEqual(codexArgs({ directory: '/p', folders: ['/q'], native: 'write', tools: [], sessionId: 'S' }, { url: '', output: '/o', model: 'gpt' }), ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write', '--cd', '/p', '--add-dir', '/q', '--model', 'gpt', '--output-last-message', '/o', '-c', 'approval_policy="never"', 'resume', 'S', '-'])
})

test('Codex on the global local model asks for that account and runs under the model it is given', async t => {
  const { home, server, turn } = await setup(t), fake = path.join(home, 'codex.js'), log = path.join(home, 'log.json')
  await writeFile(fake, `
const fs = require('node:fs'); process.stdin.resume().on('end', () => {
  fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), key: process.env.DAILYWORKMATE_MODEL_KEY }))
  for (const value of [{ type: 'thread.started', thread_id: 't' }, { type: 'item.completed', item: { id: 'i', type: 'agent_message', text: 'Done' } }, { type: 'turn.completed' }]) console.log(JSON.stringify(value))
})`)
  const accounts = []
  const runner = new CodexRunner({ home, server, locate: () => ({ file: process.execPath, prefix: [fake], display: fake }), connect: async account => { accounts.push(account); return { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'local-key', model: 'gpt-5.5' } } })
  const result = await runner.run({ ...turn, account: 'global', model: '' }), seen = JSON.parse(await readFile(log, 'utf8'))
  assert.equal(result.text, 'Done'); assert.deepEqual(accounts, ['global']); assert.equal(seen.key, 'local-key')
  assert.equal(seen.args[seen.args.indexOf('--model') + 1], 'gpt-5.5'); assert.ok(seen.args.includes('model_providers.dailyworkmate.base_url="http://127.0.0.1:1/v1"'))
})

test('Codex is found as a program or as npm\'s script, never through a batch file', () => {
  const found = new Set(['C:\\npm\\codex.cmd', 'C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js'])
  assert.deepEqual(findCodex({ PATH: 'C:\\npm' }, 'win32', file => found.has(file), () => [])?.prefix, ['C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js'])
  assert.equal(findCodex({ PATH: 'C:\\npm' }, 'win32', file => file.endsWith('.cmd'), () => []), null)
  assert.equal(findCodex({ PATH: '/usr/bin', HOME: '/home/a' }, 'linux', file => file === '/opt/homebrew/bin/codex', () => [])?.file, '/opt/homebrew/bin/codex')
})

test('a stopped agent ends its process and is reported as cancelled', async t => {
  const { home, server, turn } = await setup(t), fake = path.join(home, 'slow.js'), abort = new AbortController()
  await writeFile(fake, 'console.log(JSON.stringify({ type: "thread.started", thread_id: "x" })); setTimeout(() => {}, 60000)')
  const runner = new CodexRunner({ home, server, locate: () => ({ file: process.execPath, prefix: [fake], display: fake }), connect: async () => ({ baseURL: 'http://127.0.0.1:1', apiKey: 'k' }) })
  const started = Date.now()
  await assert.rejects(runner.run({ ...turn, signal: abort.signal, onEvent: () => abort.abort(new Error('Cancelled')) }), /Cancelled/)
  assert.ok(Date.now() - started < 20000)
})
