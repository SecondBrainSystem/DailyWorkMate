// Commander tabs in Work: Claude Code (a stand-in that calls the real agent tools over MCP) starts agents in visible
// terminals and in the background, and their reports are typed back into its terminal. The real storage, Work terminal
// service, agent tool server, commander hub, terminal runner, board and terminals; only the programs are stand-ins.
// Run with Electron after a build; --out=<folder> picks another build, --zh the language.
const { app, BrowserWindow, ipcMain } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const assert = require('node:assert/strict')
const { build } = require('esbuild')
const root = path.resolve(__dirname, '..')
const argument = process.argv.find(item => item.startsWith('--out='))
const out = path.resolve(root, argument ? argument.slice(6) : 'out')
const language = process.argv.includes('--zh') ? 'zh-CN' : 'en-US'
const strings = JSON.parse(fs.readFileSync(path.join(root, 'src/renderer/src/i18n/locales', language + '.json'), 'utf8'))
const text = (key, values = {}) => key.split('.').reduce((value, part) => value[part], strings).replace(/\{\{(\w+)\}\}/g, (_, name) => values[name])
fs.mkdirSync(path.join(root, 'tmp'), { recursive: true })
const scratch = fs.mkdtempSync(path.join(root, 'tmp', 'commander-ui-'))
app.setPath('userData', path.join(scratch, 'profile')); app.disableHardwareAcceleration()
process.env.DAILYWORKMATE_COMPANION_HOME = path.join(scratch, 'home')

let window
const errors = [], cleanups = [], checks = []
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const js = async code => { try { return await window.webContents.executeJavaScript(code, true) } catch (error) { throw new Error(error.message + '\nRenderer command: ' + code.slice(0, 200)) } }
const dialog = `document.querySelector('[role=dialog][data-state=open]')`
const button = (name, within = 'document') => `[...(${within}?.querySelectorAll('button') || [])].find(el => el.textContent.trim() === ${JSON.stringify(name)})`
const labelled = name => `document.querySelector('[aria-label=${JSON.stringify(name)}]')`
const workTab = `[...document.querySelectorAll('.companion-tabs [role=tab]')].find(el => el.title.startsWith(${JSON.stringify(text('companion.agent'))}))`
const commanderScreen = `(document.querySelector('.commander-body > section.companion-terminal .xterm-rows')?.textContent || '')`
const workerScreen = `(document.querySelector('.commander-worker .command-task-terminal .xterm-rows')?.textContent || '')`
const view = id => `document.querySelector('[data-commander-view=${JSON.stringify(id)}]')`
const worker = id => `document.querySelector('[data-commander-worker=${JSON.stringify(id)}]')`
async function wait(code, label, timeout = 15000) { const end = Date.now() + timeout; while (!(await js(code))) { if (Date.now() > end) throw new Error('Timed out: ' + label); await sleep(60) } }
async function click(code) { await wait(`!!(${code}) && !(${code}).disabled`, 'clickable: ' + code.slice(0, 160)); await js(`(${code}).click()`); await sleep(60) }
async function type(code, value) { await wait(`!!(${code})`, 'field: ' + code.slice(0, 140)); await js(`(() => { const el = ${code}; el.focus(); const type = el.tagName === 'SELECT' ? HTMLSelectElement : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement : HTMLInputElement; Object.getOwnPropertyDescriptor(type.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })) })()`); await sleep(40) }
/** Types a line into a terminal and presses Enter, as the user would. */
async function typeInto(terminal, line) {
  await js(`document.querySelector(${JSON.stringify(terminal + ' .xterm-helper-textarea')}).focus()`); await window.webContents.insertText(line); await sleep(150)
  await window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' }); await window.webContents.sendInputEvent({ type: 'char', keyCode: '\r' }); await window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
}
const COMMANDER_TERMINAL = '.commander-body > section.companion-terminal', WORKER_TERMINAL = '.commander-worker .command-task-terminal'
async function screenshot(name) { await sleep(300); fs.writeFileSync(path.join(scratch, name + '.png'), (await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG()) }
const done = message => { checks.push(message); console.log('ok  ' + message) }

// A stand-in for Claude Code: it reads the agent tools from --mcp-config like Claude Code does, and runs the commands
// typed into it as tool calls. Pasted agent reports are acknowledged like messages.
const FAKE_CLAUDE = `const args = process.argv.slice(2), value = name => { const index = args.indexOf(name); return index < 0 ? '' : args[index + 1] }
const server = JSON.parse(value('--mcp-config') || '{}').mcpServers?.dailyworkmate
const out = data => process.stdout.write(data.replace(/\\r?\\n/g, '\\r\\n'))
let serial = 0
async function call(method, params) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...Object.fromEntries(Object.entries(server.headers).map(([name, value]) => [name, value.replace(/\\$\\{(\\w+)\\}/g, (_, key) => process.env[key] || '')])) }
  const body = await fetch(server.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: ++serial, method, params }) }).then(response => response.json())
  if (body.error) throw new Error(body.error.message)
  return body.result
}
const tool = async (name, input = {}) => { const result = await call('tools/call', { name, arguments: input }); return (result.isError ? 'ERROR ' : '') + result.content.map(item => item.text).join('\\n') }
async function run(line) {
  const [command, ...rest] = line.trim().split(/\\s+/)
  if (command === 'list') return tool('list_agents')
  if (command === 'start') {
    const ids = [...(await tool('list_agents')).matchAll(/^- ([^\\s:]+): /gm)].map(match => match[1]), title = rest.slice(1).join(' ')
    return tool('start_agent', { agent: ids[Number(rest[0]) - 1], title, task: 'QA task: ' + title + '. Report what you changed.' })
  }
  if (command === 'wait') return tool('wait_agents', { timeout_seconds: 60 })
  if (command === 'status') return tool('agent_status', rest[0] ? { agent_id: rest[0], screen: true } : {})
  if (command === 'stop') return tool('stop_agent', { agent_id: rest[0] })
  if (command === 'msg') return tool('message_agent', { agent_id: rest[0], message: rest.slice(1).join(' ') })
  return 'Unknown command: ' + command
}
const prompt = () => out('\\n> ')
const queue = []
let busy = false
async function next() {
  if (busy || !queue.length) return
  busy = true
  const line = queue.shift()
  out('\\r\\x1b[2K')
  if (line.startsWith('<agent-report')) {
    for (const match of line.matchAll(/<agent-report id="([^"]+)"[^>]*?event="([^"]+)"/g)) out('* Report from ' + match[1] + ': ' + match[2] + '\\n')
  } else {
    out('> ' + line + '\\n* Working... (esc to interrupt)')
    let answer
    try { answer = await run(line) } catch (error) { answer = 'ERROR ' + error.message }
    out('\\r\\x1b[2K' + answer.split('\\n').slice(0, 14).map(item => '  ' + item.slice(0, 110)).join('\\n') + '\\n')
  }
  prompt(); busy = false; void next()
}
let line = '', paste = null, pasted = ''
process.stdin.setRawMode?.(true)
process.stdin.on('data', data => {
  let rest = data.toString()
  while (rest) {
    if (paste !== null) {
      const end = rest.indexOf('\\x1b[201~')
      if (end < 0) { paste += rest; break }
      pasted = paste + rest.slice(0, end); paste = null; rest = rest.slice(end + 6)
      out('[Pasted text #1 +' + pasted.split(/\\r\\n|\\r|\\n/).length + ' lines]')
      continue
    }
    const start = rest.indexOf('\\x1b[200~'), typed = start < 0 ? rest : rest.slice(0, start)
    for (const char of typed) {
      if (char === '\\r') { queue.push(pasted ? pasted.replace(/\\r\\n?/g, '\\n') : line); pasted = ''; line = ''; void next() }
      else if (char === '\\x7f') { if (line) { line = line.slice(0, -1); out('\\b \\b') } }
      else if (char >= ' ') { line += char; out(char) }
    }
    if (start < 0) break
    paste = ''; rest = rest.slice(start + 6)
  }
})
out('\\x1b[?2004hQA Claude Code (' + value('--model') + ')\\n')
out((value('--append-system-prompt').includes('start_agent') ? 'commander instructions: yes' : 'commander instructions: no') + ', allowed: ' + value('--allowedTools') + '\\n')
call('tools/list', {}).then(result => { out('tools: ' + result.tools.map(item => item.name).join(', ') + '\\n'); prompt() }, error => { out('tools failed: ' + error.message + '\\n'); prompt() })
`
// A stand-in for an interactive Codex: it writes a conversation log as Codex does and works on its first task until the
// check lets it go (a task that says "forever" never ends); later lines typed or pasted into it are new turns.
const FAKE_CODEX = `const fs = require('fs'), path = require('path'), crypto = require('crypto')
const prompt = process.argv[process.argv.length - 1], cwd = process.cwd(), id = crypto.randomUUID(), now = new Date(), two = v => String(v).padStart(2, '0')
const day = path.join(process.env.CODEX_HOME, 'sessions', String(now.getFullYear()), two(now.getMonth() + 1), two(now.getDate()))
fs.mkdirSync(day, { recursive: true })
const file = path.join(day, 'rollout-' + now.getFullYear() + '-' + two(now.getMonth() + 1) + '-' + two(now.getDate()) + 'T' + two(now.getHours()) + '-' + two(now.getMinutes()) + '-' + two(now.getSeconds()) + '-' + id + '.jsonl')
const log = item => fs.appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), ...item }) + '\\n')
const event = payload => log({ type: 'event_msg', payload })
const out = data => process.stdout.write(data)
let turns = 0, working = false
const begin = message => { working = true; event({ type: 'task_started', turn_id: 't' + ++turns }); event({ type: 'user_message', message }) }
const finish = reply => { log({ type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: reply }] } }); event({ type: 'task_complete' }); working = false; out(reply + '\\r\\n> ') }
const task = prompt.split('\\n---\\n').pop().trim()
log({ type: 'session_meta', payload: { id, cwd, source: 'cli' } }); begin(prompt)
out('\\x1b[1mCodex QA\\x1b[0m in ' + path.basename(cwd) + '\\r\\n> ' + task.split('\\n')[0].slice(0, 70) + '\\r\\nRunning node --test\\r\\n')
const timer = setInterval(() => {
  if (/forever/.test(task) || !fs.existsSync(process.env.QA_CODEX_RELEASE)) return
  clearInterval(timer); fs.writeFileSync(path.join(cwd, 'login.test.js'), 'test("login", () => {})\\n'); finish('Fixed the login form and added a test. All tests pass.')
}, 100)
let line = '', pasting = false
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.on('data', data => {
  const input = data.toString().replace(/\\x1b\\[200~/g, () => { pasting = true; return '' })
  for (const part of input.split('\\x1b[201~').flatMap((piece, index) => index ? [null, piece] : [piece])) {
    if (part === null) { pasting = false; continue }
    for (const char of part) {
      if (char === '\\r' && !pasting) {
        out('\\r\\nYou typed: ' + line + '\\r\\n')
        if (!working) { const message = line; begin(message); setTimeout(() => finish('Done: ' + message.slice(0, 60)), 400) }
        line = ''
      } else { line += char === '\\r' || char === '\\n' ? ' ' : char; out(char) }
    }
  }
})
`
fs.writeFileSync(path.join(scratch, 'claude.js'), FAKE_CLAUDE); fs.writeFileSync(path.join(scratch, 'codex.js'), FAKE_CODEX)
Object.assign(process.env, { DAILYWORKMATE_CODEX_PATH: path.join(scratch, 'codex.js'), CODEX_HOME: path.join(scratch, 'codex-home'), QA_CODEX_RELEASE: path.join(scratch, 'codex-release') })
// Electron as Node gets no console in a Windows pseudo console: the stand-in runs under the Node on PATH.
const node = process.platform === 'win32' ? (process.env.PATH || '').split(';').map(dir => path.join(dir, 'node.exe')).find(file => fs.existsSync(file)) : 'node'
if (!node) { console.error('Node.js is needed on PATH'); process.exit(1) }

// Background agents: what each one does is decided by its task alone.
const runner = kind => class { constructor() { this.kind = kind } async program() { return { kind, available: true, path: kind } } async run(turn) {
  const sessionId = turn.sessionId || kind + '-' + Math.random().toString(16).slice(2)
  turn.onEvent({ type: 'session', id: sessionId })
  turn.onEvent({ type: 'tool', id: 'r1', name: 'read_file', title: 'page.html', status: 'running' }); await sleep(400)
  turn.onEvent({ type: 'tool', id: 'r1', name: 'read_file', title: 'page.html', status: 'completed' })
  const reply = /Review/.test(turn.prompt) ? 'The page posts to /login; the labels are fine.' : 'Noted.'
  turn.onEvent({ type: 'text', text: reply })
  return { sessionId, text: reply, error: '', usage: { input: 1200, output: 80, cached: 0 } }
} }
globalThis.qaRunners = {
  storeManager: { getConfig: () => ({}) }, ClaudeRunner: runner('claude'), CodexRunner: runner('codex'), BuiltinRunner: runner('builtin') }

const web = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Headers', '*')
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return }
  let body = ''
  req.on('data', chunk => { body += chunk }).on('end', () => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/v1/models') { res.end(JSON.stringify({ data: [{ id: 'qa-model' }] })); return }
    if (req.url === '/v1/models/verify') { res.end(JSON.stringify({ model: JSON.parse(body || '{}').model, verified: true })); return }
    res.end('{}')
  })
})
app.whenReady().then(async () => {
  const stubs = { './claudeRunner': 'ClaudeRunner', './codexRunner': 'CodexRunner', './builtinRunner': 'BuiltinRunner', '../inference/bridge': 'internalInferenceBridge', '../inference/modelConnection': 'resolveModelConnection', '../store/store': 'storeManager' }
  await build({ stdin: { contents: "export { CompanionStorage } from './src/main/companion/storage.ts'; export { registerOrchestrationHandlers } from './src/main/agents/ipc.ts'; export { AgentTerminals } from './src/main/agents/agentTerminals.ts'; export { terminalSpawner } from './src/main/companion/terminalProcess.ts'; export { registerAgentBoardHandlers } from './src/main/agentBoard/ipc.ts'; export { ClaudeCodeTerminalService } from './src/main/companion/claudeCode.ts'; export { TerminalRegistry } from './src/main/supervisor/registry.ts'; export { submitText } from './src/main/supervisor/submit.ts'; export { promptState } from './src/main/agents/commanderHub.ts';", resolveDir: root },
    outfile: path.join(scratch, 'main.cjs'), bundle: true, platform: 'node', format: 'cjs', packages: 'external', logLevel: 'error', plugins: [{ name: 'agents', setup(builder) {
      builder.onResolve({ filter: /Runner$|inference\/|store\/store$/ }, ({ path: request }) => stubs[request] ? { path: request, namespace: 'qa' } : undefined)
      builder.onLoad({ filter: /.*/, namespace: 'qa' }, ({ path: request }) => ({ contents: `module.exports = { ${stubs[request]}: globalThis.qaRunners.${stubs[request]} }` }))
    } }] })
  const main = require(path.join(scratch, 'main.cjs'))
  await new Promise(resolve => web.listen(0, '127.0.0.1', resolve))
  const port = web.address().port
  const folders = Object.fromEntries(['api', 'web'].map(name => [name, path.join(scratch, 'projects', name)]))
  for (const folder of Object.values(folders)) fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folders.api, 'server.js'), 'const routes = {}\n'); fs.writeFileSync(path.join(folders.web, 'page.html'), '<form action="/login">\n')

  window = new BrowserWindow({ show: false, width: 1360, height: 900, webPreferences: { offscreen: true, preload: path.join(root, 'tests/renderer/fixtures/companion-preload.cjs'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    additionalArguments: ['--command-ui', '--commander-ui', '--agent-board', '--companion-qa-language=' + language, '--companion-qa-port=' + port] } })
  window.webContents.on('console-message', (_event, level, message) => { if (level === 3) errors.push(message) })
  const storage = new main.CompanionStorage()
  assert.equal(storage.home, path.join(scratch, 'home'), 'an isolated home')
  const spawner = () => main.terminalSpawner(path.join(root, 'scripts/companion-pty-host.cjs'), path.join(root, 'node_modules/node-pty'))
  const terminals = new main.AgentTerminals(spawner)
  const agents = main.registerOrchestrationHandlers(window, { home: storage.home, workspaces: () => storage.get(), hosts: async () => [], ssh: async () => { throw new Error('No servers in this check') }, terminals })
  // The commander's Claude Code is the Work tab service of the application, with the stand-in as its program.
  const claude = new main.ClaudeCodeTerminalService(storage, () => ({ proxyHost: '127.0.0.1', proxyPort: port, apiKeys: [], enableApiKey: false }), spawner,
    () => ({ file: node, prefix: [path.join(scratch, 'claude.js')], display: 'QA Claude Code' }),
    async model => ({ baseURL: 'http://127.0.0.1:' + port + '/v1', apiKey: 'qa-key', model, protocol: 'anthropic', direct: false }))
  const registry = new main.TerminalRegistry(undefined, [
    { source: 'claude', mirrors: claude.mirrors, write: (id, data, source, command) => claude.write(id, data, source, command) },
    { source: 'claude', mirrors: terminals.mirrors, write: (id, data, source, command) => terminals.write(id, data, source, command) }])
  const board = main.registerAgentBoardHandlers(window, { registry, runs: agents.runs, home: storage.home, chinese: () => language === 'zh-CN',
    claudeConfigDir: claude.configDir, workspaces: async () => (await storage.get()).workspaces })
  claude.hookUrl = board.hookUrl
  // As in companion/ipc.ts: reports are typed in when the commander is idle and nobody is typing.
  claude.commander = agents.commander
  const target = id => ({ info: async () => { const info = await registry.get(id); if (!info) throw new Error('The commander terminal was closed'); return info },
    screen: async () => (await registry.inspect(id, { mode: 'screen', lines: 60 })).text, write: (data, command) => registry.write(id, data, command),
    sleep, now: Date.now, platform: process.platform })
  agents.commander.setDelivery({
    ready: async id => {
      const info = claude.has(id) ? await registry.get(id) : undefined
      if (!info || info.status !== 'running') return null
      if (info.activity === 'working' || info.activity === 'waiting' || info.waitingFor || Date.now() - info.lastUserInputAt < 5000) return false
      return main.promptState((await registry.inspect(id, { mode: 'screen', lines: 60 })).text) === 'empty'
    },
    type: async (id, value) => (await main.submitText(target(id), value, true)).started,
    screen: async (id, lines) => (await registry.inspect(id, { mode: 'screen', lines })).text,
  })
  cleanups.push(async () => { await claude.close(); await agents.close(); await terminals.closeAll(); board.dispose(); registry.dispose() })
  const terminalFor = id => claude.has(id) ? claude : terminals
  const part = async () => { const { workspaces, remoteWorkspaces, groups } = await storage.get(); return { workspaces, remoteWorkspaces, groups, claudeCode: { available: true, path: 'QA Claude Code' } } }
  const companion = {
    get: part, updateWorkspace: async (id, writable) => { await storage.updateWorkspace(id, writable); return part() }, saveWorkspaceGroup: async input => { await storage.saveWorkspaceGroup(input); return part() },
    listFiles: async () => [], readFile: async () => '',
    openTerminal: async input => claude.open(input),
    pollTerminal: async (id, cursor) => terminalFor(id).poll(id, cursor),
    reconnectTerminal: async (id, cols, rows) => { if (terminals.has(id)) { if (terminals.running(id)) terminals.resize(id, cols, rows); return terminals.poll(id, 0) } claude.resize(id, cols, rows); return claude.poll(id, 0) },
    writeTerminal: async (id, data) => terminalFor(id).write(id, data), resizeTerminal: async (id, cols, rows) => terminalFor(id).resize(id, cols, rows),
    closeTerminal: async id => { if (!terminals.has(id)) await claude.close(id) }, labelTerminal: async (id, label) => terminalFor(id).label(id, label),
  }
  for (const [name, operation] of Object.entries(companion)) ipcMain.handle('qa:companion:' + name, (_event, ...args) => operation(...args))
  await storage.importWorkspaces({ folders: Object.values(folders).map(folder => ({ path: folder, writable: true })), newGroupName: 'Shop' })

  await window.loadFile(path.join(out, 'renderer/index.html'))
  window.webContents.debugger.attach('1.3')
  await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
  await wait(`!!document.querySelector('[data-companion-ready="true"]')`, 'companion', 30000)

  // Work → New session → Commander: the model of the commander and the agents it may start.
  await click(workTab); await click(labelled(text('companion.newWorkSession')))
  await click(`${dialog}?.querySelector('[role=radio][data-kind=commander]')`)
  await wait(`${dialog}?.querySelectorAll('[data-roster-agent]').length === 3`, 'Codex, Claude Code and the built-in agent are offered')
  // Without Claude Code as an agent, and the commander itself on a model of this app instead of its own account.
  await click(`${dialog}.querySelectorAll('[data-roster-agent]')[1].querySelector('button')`); await wait(`${dialog}?.querySelectorAll('[data-roster-agent]').length === 2`, 'one agent removed')
  const lead = `${dialog}.querySelector('.command-agent-fields')`
  await js(`(() => { const el = ${lead}.querySelectorAll('select')[1]; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, 'app'); el.dispatchEvent(new Event('change', { bubbles: true })) })()`); await wait(`${lead}.querySelectorAll('select')[2]?.value === 'qa-model'`, 'a model of this app for the commander')
  const modes = await js(`[...${dialog}.querySelectorAll('.commander-roster-fields > select:last-child')].map(el => [el.value, el.disabled])`)
  assert.deepEqual(modes, [['terminal', false], ['background', true]], 'Codex in a terminal, the built-in agent in the background')
  await screenshot('1-dialog')
  await click(`${dialog}?.querySelector('[data-open-commander]')`)
  await wait(`!!document.querySelector('.commander-tab:not([hidden])')`, 'the commander tab')
  await wait(`/tools: list_agents, start_agent, message_agent, wait_agents, agent_status, stop_agent/.test(${commanderScreen})`, 'the agent tools reached through --mcp-config', 30000)
  assert.match(await js(commanderScreen), /QA Claude Code \(qa-model\)/)
  assert.match(await js(commanderScreen), /commander instructions: yes, allowed: mcp__dailyworkmate/)
  const session = await js(`document.querySelector('.commander-tab').dataset.commander`)
  assert.ok(await js(`!!document.querySelector('[data-session-tab].is-active')?.textContent.includes(${JSON.stringify(text('commander.self'))})`), 'the tab is marked as a commander')
  await screenshot('2-commander')
  done('a commander opens as Claude Code in a Work tab with the agent tools and its instructions')

  // The roster as the commander sees it.
  await typeInto(COMMANDER_TERMINAL, 'list')
  await wait(`/Agents the user set up/.test(${commanderScreen}) && /visible terminal/.test(${commanderScreen}) && /background/.test(${commanderScreen})`, 'list_agents')
  // A Codex agent in a visible terminal.
  await typeInto(COMMANDER_TERMINAL, 'start 1 Fix the login form')
  await wait(`!!${view('a1')}`, 'a tab for the first agent')
  await wait(`/Started a1: Codex/.test(${commanderScreen}) && /in a visible terminal/.test(${commanderScreen})`, 'start_agent answered with the id')
  await click(view('a1'))
  await wait(`${worker('a1')}?.querySelector('[data-status]')?.dataset.status === 'running'`, 'the agent runs')
  await wait(`/Codex QA/.test(${workerScreen}) && /QA task: Fix the login form/.test(${workerScreen})`, 'Codex in its terminal with the task', 20000)
  assert.ok(await js(`!(document.querySelector('.commander-body > section.companion-terminal')?.offsetParent)`), 'the commander terminal is hidden behind the agent')
  await typeInto(WORKER_TERMINAL, 'ping')
  await wait(`/You typed: ping/.test(${workerScreen})`, 'typing reaches the agent')
  await screenshot('3-worker-terminal')
  done('the commander starts Codex in a visible terminal inside its tab, and the terminal takes typing')

  // A background agent; its report is typed into the commander when it is idle.
  await click(view('commander'))
  await typeInto(COMMANDER_TERMINAL, 'start 2 Review the sign-in page')
  await wait(`!!${view('a2')}`, 'a tab for the second agent')
  await wait(`/Report from a2: done/.test(${commanderScreen})`, 'the report of the background agent in the commander', 30000)
  await click(view('a2'))
  await wait(`/The page posts to \\/login/.test(${worker('a2')}?.textContent || '')`, 'the log of the background agent')
  assert.equal(await js(`${worker('a2')}.querySelector('[data-status]').dataset.status`), 'done')
  await screenshot('4-background-log')
  done('a background agent works headless and its report is typed into the commander')

  // The board lists the agent's terminal and opens it in the commander's tab.
  await click(view('commander'))
  await click(`document.querySelector('.agent-board .header-popover-button')`)
  const card = `[...document.querySelectorAll('.agent-board-panel:not([hidden]) .agent-board-card')].find(el => el.textContent.includes('Fix the login form'))`
  await wait(`!!(${card})`, 'the card of the Codex agent')
  await screenshot('5-board'); await click(button(text('agentBoard.open'), card))
  await wait(`${view('a1')}?.getAttribute('aria-selected') === 'true'`, 'the agent opened from the board')
  done('the board shows the agent and opens it in its commander tab')

  // Codex finishes: its report reaches the commander; a follow-up continues the same terminal.
  fs.writeFileSync(process.env.QA_CODEX_RELEASE, '')
  await wait(`${worker('a1')}?.querySelector('[data-status]')?.dataset.status === 'done'`, 'the agent finished', 20000)
  await click(view('commander'))
  await wait(`/Report from a1: done/.test(${commanderScreen})`, 'the report of the terminal agent in the commander', 30000)
  assert.ok(fs.existsSync(path.join(folders.api, 'login.test.js')), 'the agent worked in the commander\'s folder')
  await typeInto(COMMANDER_TERMINAL, 'msg a1 Also cover an empty password')
  await wait(`(${commanderScreen}.match(/Report from a1: done/g) || []).length >= 2`, 'the report of the follow-up', 30000)
  // Each report is typed in once, and the count of waiting reports goes away.
  await wait(`!document.querySelector('.commander-strip .work-chip')`, 'no reports left waiting')
  await sleep(2500); assert.equal(await js(`(${commanderScreen}.match(/Report from a1: done/g) || []).length`), 2, 'each report once')
  await click(view('a1'))
  await wait(`/You typed: Also cover an empty password/.test(${workerScreen}) && /Done: Also cover/.test(${workerScreen})`, 'the follow-up in the same terminal')
  await screenshot('6-follow-up')
  done('a finished agent reports back, and a follow-up runs in the same terminal')

  // An agent that keeps working is stopped from its view; its terminal closes.
  await click(view('commander'))
  await typeInto(COMMANDER_TERMINAL, 'start 1 Long task forever')
  await wait(`!!${view('a3')}`, 'a tab for the third agent')
  await click(view('a3'))
  await wait(`/Long task forever/.test(${workerScreen})`, 'the third agent in its terminal', 20000)
  await click(button(text('commander.stop'), worker('a3')))
  await wait(`${worker('a3')}?.querySelector('[data-status]')?.dataset.status === 'stopped'`, 'stopped')
  await wait(`!${worker('a3')}.querySelector('.command-task-terminal')`, 'its terminal closed')
  done('an agent can be stopped from its view')

  // The agents of this commander can be changed from its tab.
  await click(`document.querySelector('.commander-strip-action')`)
  await wait(`${dialog}?.querySelectorAll('[data-roster-agent]').length === 2`, 'the agents dialog')
  await screenshot('7-agents-dialog')
  await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`); await wait(`!${dialog}`, 'closed')

  await click(view('commander'))
  await js('document.documentElement.classList.add("dark");document.documentElement.dataset.theme="dark"'); await screenshot('8-dark')
  await js('document.documentElement.classList.remove("dark");document.documentElement.dataset.theme="light"')
  for (const width of [1100, 900, 620]) {
    window.setSize(width, 900); await sleep(300)
    assert.equal(await js('document.documentElement.scrollWidth > innerWidth + 1'), false, `no horizontal overflow at ${width}px`)
    await screenshot('9-width-' + width)
  }
  window.setSize(1360, 900); await sleep(200)
  done('light, dark and narrow layouts hold together')

  // Closing the commander tab ends its Claude Code; its agents stay listed for the board.
  const closeButton = `document.querySelector('[data-session-tab].is-active .work-session-close')`
  await click(closeButton)
  if (await js(`!!${dialog}`)) await click(button(text('common.confirm'), dialog))
  await wait(`!document.querySelector('.commander-tab')`, 'the tab closed')
  for (const end = Date.now() + 10000; ;) { const state = await agents.commander.state(session); if (!state.attached) { assert.equal(state.workers.length, 3); break } assert.ok(Date.now() < end, 'detached'); await sleep(100) }
  done('closing the commander tab detaches its tools')

  assert.deepEqual(errors.filter(message => !/Autofill/.test(message)), [])
  console.log('PASS: ' + checks.length + ' groups of checks')
}).catch(async error => { console.error(error); if (window) await screenshot('failure').catch(() => {}); console.error('Renderer errors:', errors); process.exitCode = 1 }).finally(async () => {
  try { fs.writeFileSync(process.env.QA_CODEX_RELEASE, '') } catch { /* the folder is gone */ }
  for (const cleanup of cleanups) await cleanup().catch(error => console.error('[QA] Cleanup:', error.message))
  window?.destroy(); web.closeAllConnections(); web.close(); console.log('QA artifacts: ' + scratch); app.exit(process.exitCode || 0)
})
setTimeout(() => { console.error('Timed out'); app.exit(1) }, 180000).unref()
