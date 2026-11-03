// The assistant's terminal tools inside the actual project-local OpenCode 2.0.24 program, through the local MCP
// bridge. A deterministic OpenAI-compatible mock plays the model; a simulated PowerShell pane receives the input.
//   node scripts/check-terminal-brain-opencode.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const { buildSync } = require('esbuild')
const root = path.resolve(__dirname, '..')
const scratch = path.join(root, 'tmp', 'terminal-brain-opencode-' + process.pid)
fs.mkdirSync(scratch, { recursive: true })
buildSync({ stdin: { contents: [
  "export { OpenCodeService } from './src/main/companion/opencode'",
  "export { TerminalMcpBridge } from './src/main/supervisor/mcpBridge'",
  "export { TerminalSupervisor } from './src/main/supervisor/supervisor'",
  "export { TerminalRegistry } from './src/main/supervisor/registry'",
  "export { TerminalMirror } from './src/main/terminal/mirror'",
].join('\n'), resolveDir: root, loader: 'ts' }, outfile: path.join(scratch, 'bundle.cjs'), bundle: true, platform: 'node', format: 'cjs', packages: 'external' })
const { OpenCodeService, TerminalMcpBridge, TerminalSupervisor, TerminalRegistry, TerminalMirror } = require(path.join(scratch, 'bundle.cjs'))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// A PowerShell-like pane at its prompt: the tools type into it.
const PROMPT = '\x1b]133;A\x07PS C:\\work> '
const mirror = new TerminalMirror({ cols: 100, rows: 20, shellPrompts: true })
void mirror.write(PROMPT)
const writes = []
let line = ''
const session = { id: '11111111-6666-6666-6666-666666666666', kind: 'powershell', title: 'PowerShell', directory: 'C:\\work', cols: 100, rows: 20, status: 'running', error: '', createdAt: 1 }
const registry = new TerminalRegistry({
  connected: () => true, supportsEvents: () => true,
  state: async () => ({ sessions: [{ ...session, info: mirror.info() }] }),
  inspect: async (_id, options) => { await mirror.flushed(); return { ...mirror.read({ ...options, maxChars: options.maxChars || 12000 }), info: mirror.info() } },
  write: async (_id, data, command) => {
    writes.push(data); mirror.input(data, 'brain', command)
    for (const char of data) {
      if (char === '\r') { const ran = line; line = ''; await mirror.write('\r\nTERMINAL_RECEIVED:' + ran + '\r\n' + PROMPT) }
      else { line += char; await mirror.write(char) }
    }
  },
  dropMarkers: async prefix => mirror.dropMarkers(prefix),
}, [])
const supervisor = new TerminalSupervisor({ registry })
const bridge = new TerminalMcpBridge(supervisor)

const requests = []
const model = http.createServer(async (req, res) => {
  let raw = ''; for await (const chunk of req) raw += chunk
  if (req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return }
  const body = JSON.parse(raw)
  requests.push(body)
  const all = JSON.stringify(body.messages)
  const toolResult = body.messages.filter(message => message.role === 'tool').map(message => typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).join('\n')
  let call
  if (!toolResult && all.includes('SEND_HI_QA')) call = { name: 'dailyworkmate_send_to_terminal', arguments: JSON.stringify({ terminal: 'T1', text: 'hi', wait_seconds: 1 }) }
  if (!toolResult && all.includes('LIST_QA')) call = { name: 'dailyworkmate_list_terminals', arguments: '{}' }
  const choice = call ? { delta: { tool_calls: [{ index: 0, id: 'call_' + requests.length, type: 'function', function: call }] }, finish_reason: 'tool_calls' }
    : { delta: { content: toolResult ? 'TOOL_RESULT_SEEN ' + toolResult.slice(0, 600) : 'NO_TOOL_REPLY' }, finish_reason: 'stop' }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.write('data: ' + JSON.stringify({ id: 'qa', object: 'chat.completion.chunk', created: 1, model: 'qa-model', choices: [{ index: 0, ...choice }] }) + '\n\n')
  res.end('data: [DONE]\n\n')
})

let service
async function run(input) {
  let status = await service.start({ workspaceId: '', model: 'qa-model', newSession: true, ...input })
  for (let index = 0; index < 240 && status.running; index++) { await sleep(500); status = await service.poll() }
  assert.equal(status.running, false, 'agent timed out: ' + JSON.stringify(status))
  return status
}

;(async () => {
  try {
    await new Promise(resolve => model.listen(0, '127.0.0.1', resolve))
    await bridge.start()
    const storage = { home: scratch, get: async () => ({ settings: { persona: '' }, workspaces: [], groups: [] }), grant: async () => { throw new Error('no grants') } }
    fs.symlinkSync(path.join(root, 'companion', 'runtime'), path.join(scratch, 'runtime'), process.platform === 'win32' ? 'junction' : 'dir')
    service = new OpenCodeService(storage, () => ({ proxyHost: '127.0.0.1', proxyPort: model.address().port, enableApiKey: true, apiKeys: [{ key: 'qa-secret', enabled: true }] }),
      undefined, undefined, { terminalTools: () => bridge.url() ? { url: bridge.url(), token: bridge.token } : undefined })
    assert.ok(service.available(), 'OpenCode runtime is installed')

    // Without terminal access the tools are not offered at all.
    const plain = await run({ prompt: 'PLAIN_QA: hello' })
    assert.equal(plain.error, '', plain.error)
    assert.ok(!requests.at(-1).tools?.some(tool => tool.function?.name?.startsWith('dailyworkmate_')), 'no terminal tools without terminal access')
    console.log('PASS: chat turns without terminal access get no terminal tools')

    const grant = supervisor.grant({ conversationId: 'qa', scope: 'all', mode: 'auto' })
    bridge.activate(grant)
    const listed = await run({ prompt: 'LIST_QA: which terminals are open?', terminalGrant: grant })
    assert.equal(listed.error, '', listed.error)
    const offered = requests.at(-1).tools.map(tool => tool.function?.name)
    assert.ok(['dailyworkmate_list_terminals', 'dailyworkmate_send_to_terminal', 'dailyworkmate_wait_for_terminal'].every(name => offered.includes(name)), 'tools offered: ' + offered.join(', '))
    assert.match(listed.text, /TOOL_RESULT_SEEN/)
    assert.match(listed.text, /T1/)
    assert.ok(listed.tools.some(tool => /list_terminals/.test(tool.name) && tool.status === 'completed'), JSON.stringify(listed.tools))
    console.log('PASS: OpenCode lists the terminals through the MCP bridge')

    const sent = await run({ prompt: 'SEND_HI_QA: send hi to the Codex in T1', terminalGrant: grant })
    assert.equal(sent.error, '', sent.error)
    assert.deepEqual(writes, ['hi\r'], 'the terminal received hi and Enter')
    assert.match(sent.text, /TERMINAL_RECEIVED:hi/)
    console.log('PASS: OpenCode typed "hi" into T1 through the terminal supervisor')

    // Confirm mode: the call waits for the user's approval; rejecting it types nothing.
    const confirm = supervisor.grant({ conversationId: 'qa', scope: 'all', mode: 'confirm' })
    bridge.activate(confirm)
    const pending = run({ prompt: 'SEND_HI_QA: send hi again', terminalGrant: confirm })
    const end = Date.now() + 60000
    while (!supervisor.pending().length && Date.now() < end) await sleep(100)
    assert.equal(supervisor.pending()[0]?.text, 'hi', 'an approval request reached the chat')
    await supervisor.approve(supervisor.pending()[0].id, { decision: 'reject', note: 'not now' })
    const rejected = await pending
    assert.deepEqual(writes, ['hi\r'], 'a rejected input is never typed')
    assert.match(rejected.text, /rejected|declined|not now/i)
    console.log('PASS: confirm mode waits for approval; a rejection types nothing')

    // Between turns the bridge refuses calls, even from the same OpenCode server.
    bridge.deactivate()
    const config = fs.readFileSync(path.join(scratch, 'data', 'opencode-v2', 'servers', fs.readdirSync(path.join(scratch, 'data', 'opencode-v2', 'servers')).find(name => fs.existsSync(path.join(scratch, 'data', 'opencode-v2', 'servers', name, 'opencode.json')) && fs.readFileSync(path.join(scratch, 'data', 'opencode-v2', 'servers', name, 'opencode.json'), 'utf8').includes('dailyworkmate')), 'opencode.json'), 'utf8')
    assert.ok(!config.includes(bridge.token), 'the bridge token is not written into the OpenCode config')
    console.log('PASS: the bridge token stays out of the written config')
    console.log('TERMINAL BRAIN OPENCODE CHECK PASSED')
    process.exitCode = 0
  } catch (error) {
    console.error('TERMINAL BRAIN OPENCODE CHECK FAILED:', error && error.stack || error)
    console.error('Model requests:', requests.length, 'last tools:', JSON.stringify(requests.at(-1)?.tools?.map(tool => tool.function?.name)))
    process.exitCode = 1
  } finally {
    service?.dispose(); supervisor.dispose(); await bridge.close(); model.close()
    setTimeout(() => process.exit(process.exitCode), 1500)
  }
})()
