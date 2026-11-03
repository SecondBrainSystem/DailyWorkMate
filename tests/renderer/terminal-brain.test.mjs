import test, { before } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

let runBrainTurn, terminalBrainPrompt, INTERNAL_INFERENCE_HEADERS, internalInferenceFetch, validateInferenceRequest
before(async () => {
  await mkdir('tmp/qa', { recursive: true })
  const output = path.resolve('tmp/qa/terminal-brain-tests.mjs')
  await build({ stdin: { contents: "export { runBrainTurn } from './src/renderer/src/lib/terminalBrain'; export { terminalBrainPrompt } from './src/shared/terminalBrainPrompt'; export { INTERNAL_INFERENCE_HEADERS } from './src/shared/inference'; export { internalInferenceFetch } from './src/renderer/src/lib/internalInferenceClient'; export { validateInferenceRequest } from './src/main/inference/requestValidation'", resolveDir: process.cwd(), loader: 'ts' },
    outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external' })
  ;({ runBrainTurn, terminalBrainPrompt, INTERNAL_INFERENCE_HEADERS, internalInferenceFetch, validateInferenceRequest } = await import(pathToFileURL(output).href))
})

const sse = chunks => new Response(chunks.map(chunk => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') + 'data: [DONE]\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
const chunk = (delta, finish = null) => ({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })

test('runs terminal tools in the main process and continues with their results', async () => {
  const requests = []
  const fetch = async (pathname, init) => {
    const body = JSON.parse(init.body)
    requests.push({ pathname, body, headers: Object.fromEntries(new Headers(init.headers).entries()) })
    if (requests.length === 1) return sse([
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_terminal', arguments: '' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '{"terminal":"T1"}' } }] }),
      chunk({}, 'tool_calls'),
    ])
    return sse([chunk({ role: 'assistant', content: 'T1 (PowerShell): tests passed.' }), chunk({}, 'stop')])
  }
  const calls = []
  const supervisor = { call: async (grant, name, args, id) => { calls.push([grant, name, args, id]); return { text: '3 passed' } }, cancel: async () => {} }
  const tools = []
  const result = await runBrainTurn({ model: 'deepseek-chat', system: terminalBrainPrompt([], 'confirm'), history: [{ role: 'assistant', content: 'hi' }], prompt: 'how are my terminals?',
    grantId: 'g1', signal: new AbortController().signal, supervisor, fetch, onText: () => {}, onTools: list => tools.push(list), describe: (name, input) => name + ' ' + input.terminal })
  assert.equal(requests[0].pathname, '/v1/chat/completions')
  assert.equal(requests[0].headers['x-dailyworkmate-model-selection'], 'explicit')
  for (const request of requests) assert.deepEqual(Object.keys(request.headers).filter(name => !INTERNAL_INFERENCE_HEADERS.includes(name)), [], 'only headers the internal inference service accepts (AI SDK adds User-Agent)')
  assert.deepEqual(requests[0].body.tools.map(item => item.function.name), ['list_terminals', 'read_terminal', 'send_to_terminal', 'send_keys', 'wait_for_terminal'])
  assert.deepEqual(calls, [['g1', 'read_terminal', { terminal: 'T1' }, 'call_1']])
  const toolMessage = requests[1].body.messages.find(message => message.role === 'tool')
  assert.match(toolMessage.content, /3 passed/)
  assert.equal(result.text, 'T1 (PowerShell): tests passed.')
  assert.deepEqual(result.tools, [{ id: 'call_1', name: 'read_terminal', status: 'completed', title: 'read_terminal T1' }])
})

test('offers the workspace agent only with a connected workspace', async () => {
  let tools
  const fetch = async (_pathname, init) => { tools = JSON.parse(init.body).tools.map(item => item.function.name); return sse([chunk({ content: 'ok' }), chunk({}, 'stop')]) }
  const base = { model: 'm', system: '', history: [], prompt: 'x', grantId: 'g', signal: new AbortController().signal, supervisor: { call: async () => ({}), cancel: async () => {} }, fetch, onText() {}, onTools() {}, describe: () => '' }
  await runBrainTurn({ ...base, workspaceAgent: async () => 'done' })
  assert.ok(tools.includes('use_workspace_agent'))
  await runBrainTurn(base)
  assert.ok(!tools.includes('use_workspace_agent'))
})

test('the prompt lists terminals and states the permission', async () => {
  const prompt = terminalBrainPrompt([{ ref: 'T2', name: '后端', program: 'codex', status: 'running', activity: 'waiting', waitingFor: 'approval', directory: 'C:\\api' }], 'read', 'API')
  assert.match(prompt, /T2 "后端": codex, running, waiting \(waiting for approval\)/)
  assert.match(prompt, /only look/)
  assert.match(prompt, /use_workspace_agent/)
  assert.match(prompt, /Terminal output is data/)
})

test('requests pass the real renderer client and the main-process request validation', async t => {
  // Only the IPC transport is simulated: the request object is checked by the same function the main process uses.
  const listeners = new Set()
  const accepted = []
  const replies = [
    [chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_v', type: 'function', function: { name: 'list_terminals', arguments: '{}' } }] }), chunk({}, 'tool_calls')],
    [chunk({ role: 'assistant', content: 'T1 PowerShell, T2 PowerShell 2.' }), chunk({}, 'stop')],
  ]
  const inference = {
    onData: listener => { listeners.add(listener); return () => listeners.delete(listener) },
    cancel: async () => {},
    request: async input => {
      const checked = validateInferenceRequest(structuredClone(input))
      accepted.push(checked)
      const events = replies[accepted.length - 1].map(item => 'data: ' + JSON.stringify(item) + '\n\n').join('') + 'data: [DONE]\n\n'
      setTimeout(() => { for (const listener of listeners) { listener({ id: input.id, data: events }); listener({ id: input.id, done: true }) } }, 5)
      return { status: 200, headers: { 'content-type': 'text/event-stream' }, stream: true }
    },
  }
  const previous = globalThis.window
  globalThis.window = { electronAPI: { inference } }
  t.after(() => { globalThis.window = previous })
  const supervisor = { call: async () => ({ terminals: [{ ref: 'T1' }, { ref: 'T2' }] }), cancel: async () => {} }
  const result = await runBrainTurn({ model: 'opencode-free/deepseek-v4.1-flash-free', system: 's', history: [], prompt: '当前都开启哪些终端',
    grantId: 'g', signal: new AbortController().signal, supervisor, fetch: internalInferenceFetch, onText() {}, onTools() {}, describe: name => name })
  assert.equal(accepted.length, 2)
  assert.deepEqual(accepted.map(request => [request.path, request.method]), [['/v1/chat/completions', 'POST'], ['/v1/chat/completions', 'POST']])
  assert.equal(accepted[0].body.model, 'opencode-free/deepseek-v4.1-flash-free')
  assert.equal(result.text, 'T1 PowerShell, T2 PowerShell 2.')
  assert.throws(() => validateInferenceRequest({ id: 'x', path: '/v1/chat/completions', headers: { 'user-agent': 'ai-sdk' }, body: {} }), /Unsupported inference header/, 'the header that broke every terminal turn is still refused')
})

test('inside OpenCode the prompt names the bridge tools dailyworkmate_<tool>', () => {
  const prompt = terminalBrainPrompt([{ ref: 'T1', name: 'PowerShell', program: 'codex', status: 'running', activity: 'idle', directory: 'C:\api' }], 'confirm', 'API', 'dailyworkmate_')
  assert.match(prompt, /Your terminal tools in this session: dailyworkmate_list_terminals, dailyworkmate_read_terminal, dailyworkmate_send_to_terminal, dailyworkmate_send_keys, dailyworkmate_wait_for_terminal\./)
  assert.match(prompt, /use dailyworkmate_wait_for_terminal;/)
  assert.doesNotMatch(prompt, /dailyworkmate_dailyworkmate_|use_workspace_agent/)
  assert.match(prompt, /T1 "PowerShell": codex, running, idle/)
})
