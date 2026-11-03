import test, { before } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

let m
before(async () => {
  await mkdir('tmp/qa', { recursive: true })
  const output = path.resolve('tmp/qa/terminal-mcp-bridge-tests.mjs')
  await build({ stdin: { contents: [
    "export { TerminalMirror } from './src/main/terminal/mirror'",
    "export { TerminalRegistry } from './src/main/supervisor/registry'",
    "export { TerminalSupervisor } from './src/main/supervisor/supervisor'",
    "export { TerminalMcpBridge, TERMINAL_MCP_TOOLS, terminalMcpServerConfig } from './src/main/supervisor/mcpBridge'",
  ].join('\n'), resolveDir: process.cwd(), loader: 'ts' }, outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external' })
  m = await import(pathToFileURL(output).href)
})

const PROMPT = '\x1b]133;A\x07PS C:\\work> '
function setup() {
  const mirror = new m.TerminalMirror({ cols: 100, rows: 20, shellPrompts: true })
  void mirror.write(PROMPT)
  const writes = []
  let line = ''
  const session = { id: '11111111-5555-5555-5555-555555555555', kind: 'powershell', title: 'PowerShell', directory: 'C:\\work', cols: 100, rows: 20, status: 'running', error: '', createdAt: 1 }
  const registry = new m.TerminalRegistry({
    connected: () => true, supportsEvents: () => true,
    state: async () => ({ sessions: [{ ...session, info: mirror.info() }] }),
    inspect: async (_id, options) => { await mirror.flushed(); return { ...mirror.read({ ...options, maxChars: options.maxChars || 12000 }), info: mirror.info() } },
    write: async (_id, data, command) => {
      writes.push(data); mirror.input(data, 'brain', command)
      for (const char of data) {
        if (char === '\r') { const ran = line; line = ''; await mirror.write('\r\nran ' + ran + '\r\n' + PROMPT) }
        else { line += char; await mirror.write(char) }
      }
    },
    dropMarkers: async prefix => mirror.dropMarkers(prefix),
  }, [])
  const supervisor = new m.TerminalSupervisor({ registry, approvalTimeout: 5000 })
  const bridge = new m.TerminalMcpBridge(supervisor)
  return { supervisor, bridge, writes }
}
async function connect(bridge, token = bridge.token) {
  const client = new Client({ name: 'qa', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(bridge.url()), { requestInit: { headers: { Authorization: 'Bearer ' + token } } }))
  return client
}

test('serves the terminal tools over MCP under the active chat turn grant', async t => {
  const { supervisor, bridge, writes } = setup()
  await bridge.start()
  t.after(() => { supervisor.dispose(); return bridge.close() })
  const client = await connect(bridge)
  t.after(() => client.close())
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(tool => tool.name), ['list_terminals', 'read_terminal', 'send_to_terminal', 'send_keys', 'wait_for_terminal'])
  assert.deepEqual(m.TERMINAL_MCP_TOOLS, tools.map(tool => 'dailyworkmate_' + tool.name), 'OpenCode exposes them as dailyworkmate_<tool>')

  const inactive = await client.callTool({ name: 'list_terminals', arguments: {} })
  assert.equal(inactive.isError, true, 'refused between chat turns')
  assert.match(inactive.content[0].text, /not turned on/)

  const grant = supervisor.grant({ conversationId: 'c1', scope: 'all', mode: 'confirm' })
  bridge.activate(grant)
  const listed = JSON.parse((await client.callTool({ name: 'list_terminals', arguments: {} })).content[0].text)
  assert.equal(listed.terminals[0].ref, 'T1')

  // Sending still needs the user's approval, exactly as in the chat's own tool loop.
  const sending = client.callTool({ name: 'send_to_terminal', arguments: { terminal: 'T1', text: 'hi', wait_seconds: 1 } })
  const end = Date.now() + 3000
  while (!supervisor.pending().length && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(supervisor.pending()[0].text, 'hi')
  assert.equal(writes.length, 0, 'nothing typed before approval')
  await supervisor.approve(supervisor.pending()[0].id, { decision: 'once' })
  const sent = JSON.parse((await sending).content[0].text)
  assert.equal(sent.sent, true)
  assert.deepEqual(writes, ['hi\r'])

  const bad = await client.callTool({ name: 'read_terminal', arguments: { terminal: 'T9' } })
  assert.equal(bad.isError, true)
  bridge.deactivate(grant)
  assert.equal((await client.callTool({ name: 'list_terminals', arguments: {} })).isError, true)
})

test('rejects missing tokens, other hosts and browser origins', async t => {
  const { supervisor, bridge } = setup()
  await bridge.start()
  t.after(() => { supervisor.dispose(); return bridge.close() })
  await assert.rejects(connect(bridge, 'wrong'), /401|Unauthorized/)
  const port = new URL(bridge.url()).port
  const post = headers => fetch(bridge.url(), { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + bridge.token, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
  assert.equal((await post({ Origin: 'https://evil.example' })).status, 403)
  assert.equal((await fetch('http://localhost:' + port + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + bridge.token } })).status, 403, 'DNS-rebinding host names are refused')
  const config = m.terminalMcpServerConfig(bridge.url())
  assert.deepEqual([config.type, config.codemode, config.oauth, config.headers.Authorization], ['remote', false, false, 'Bearer {env:DAILYWORKMATE_TERMINAL_TOOLS_TOKEN}'])
  assert.ok(!JSON.stringify(config).includes(bridge.token), 'the token is never part of the written config')
})
