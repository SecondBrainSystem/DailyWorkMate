// Terminal access in the assistant chat, with the renderer served by Vite in development mode (React development
// build, so React warnings appear like in `debug_demo.cmd`). Reproduces the reported setup: two PowerShell panes,
// a connected workspace, the OpenCode engine and a free model. Every console warning or error fails the check.
//   node node_modules/electron/cli.js scripts/check-terminal-brain-dev.cjs
const { app, BrowserWindow, ipcMain } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const { buildSync } = require('esbuild')
const root = path.resolve(__dirname, '..')
fs.mkdirSync(path.join(root, 'tmp'), { recursive: true })
const scratch = fs.mkdtempSync(path.join(root, 'tmp', 'terminal-brain-dev-'))
app.setPath('userData', path.join(scratch, 'profile'))
app.disableHardwareAcceleration()
buildSync({ stdin: { contents: "export { TerminalMirror } from './src/main/terminal/mirror'; export { TerminalRegistry } from './src/main/supervisor/registry'; export { TerminalSupervisor } from './src/main/supervisor/supervisor'",
  resolveDir: root, loader: 'ts' }, outfile: path.join(scratch, 'brain.cjs'), bundle: true, platform: 'node', format: 'cjs', packages: 'external' })
const { TerminalMirror, TerminalRegistry, TerminalSupervisor } = require(path.join(scratch, 'brain.cjs'))

const PROMPT = '\x1b]133;A\x07PS C:\\Users\\qa> '
const panes = ['11111111-4444-4444-4444-444444444444', '22222222-4444-4444-4444-444444444444'].map((id, index) => {
  const mirror = new TerminalMirror({ cols: 100, rows: 20, shellPrompts: true })
  void mirror.write(PROMPT)
  return { id, mirror, session: { id, kind: 'powershell', title: 'PowerShell', directory: 'C:\\Users\\qa', cols: 100, rows: 20, status: 'running', error: '', createdAt: index + 1 } }
})
const registry = new TerminalRegistry({
  connected: () => true, supportsEvents: () => true,
  state: async () => ({ sessions: panes.map(pane => ({ ...pane.session, info: pane.mirror.info() })) }),
  inspect: async (id, options) => { const pane = panes.find(item => item.id === id); await pane.mirror.flushed(); return { ...pane.mirror.read({ ...options, maxChars: options.maxChars || 12000 }), info: pane.mirror.info() } },
  write: async () => { throw new Error('This check never types into a terminal') },
  dropMarkers: async prefix => { for (const pane of panes) pane.mirror.dropMarkers(prefix) },
}, [])
const supervisor = new TerminalSupervisor({ registry })
let window
const requests = []
const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Headers', '*')
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return }
  if (req.url === '/v1/models') { res.end(JSON.stringify({ data: [{ id: 'qa-model' }] })); return }
  if (req.url === '/v1/models/verify') { res.end(JSON.stringify({ model: 'qa-model', verified: true })); return }
  let raw = ''; for await (const chunk of req) raw += chunk
  const body = JSON.parse(raw || '{}')
  requests.push(body)
  // The first turn fails like the reported one, so the error block with its details is rendered too.
  if (requests.length === 1) { res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'Unsupported inference header' } })); return }
  res.setHeader('Content-Type', 'text/event-stream')
  const send = chunk => res.write('data: ' + JSON.stringify({ id: 'qa', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, ...chunk }] }) + '\n\n')
  if (body.tools && !body.messages.some(message => message.role === 'tool')) {
    send({ delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_dev', type: 'function', function: { name: 'list_terminals', arguments: '{}' } }] }, finish_reason: null })
    send({ delta: {}, finish_reason: 'tool_calls' })
  } else {
    send({ delta: { role: 'assistant', content: '当前开启了 T1（qa）和 T2（qa），都处于空闲。' }, finish_reason: null })
    send({ delta: {}, finish_reason: 'stop' })
  }
  res.end('data: [DONE]\n\n')
})
// The Terminal view's API: the same two panes, already at their prompt.
let terminalState = { defaultDirectory: 'C:\Users\qa', preferences: { restoreOnStartup: true, keepRunningOnExit: false }, activeId: panes[0].id,
  sessions: panes.map(pane => pane.session), shells: [{ kind: 'powershell', available: true, reason: '' }, { kind: 'cmd', available: true, reason: '' }, { kind: 'wsl', available: false, reason: 'QA' }, { kind: 'opencode', available: false, reason: 'QA' }],
  tabs: panes.map(pane => ({ id: pane.id, layout: { pane: pane.id }, focused: pane.id })) }
const terminalOps = {
  get: () => terminalState, select: id => (terminalState = { ...terminalState, activeId: id }),
  poll: (id, cursor) => ({ data: cursor === 0 ? PROMPT : '', cursor: PROMPT.length, reset: false, session: terminalState.sessions.find(item => item.id === id) }),
  rename: (id, name) => { terminalState = { ...terminalState, sessions: terminalState.sessions.map(item => item.id === id ? { ...item, name } : item) }; panes.find(pane => pane.id === id).session.name = name; registry.hostEvent({ type: 'sessions' }); return terminalState },
  write: () => null, resize: () => null, savePreferences: preferences => (terminalState = { ...terminalState, preferences }), saveLayout: () => terminalState, pickDirectory: () => null,
  create: () => terminalState, close: () => terminalState, restart: () => terminalState,
}
for (const [name, operation] of Object.entries(terminalOps)) ipcMain.handle('qa:terminal:' + name, (_event, ...args) => operation(...args))
for (const name of ['list', 'grant', 'revoke', 'call', 'cancel', 'approve', 'pending', 'notify']) {
  ipcMain.handle('qa:supervisor:' + name, (_event, ...args) => name === 'notify' ? undefined : name === 'grant' ? supervisor.grant(...args) : name === 'pending' ? supervisor.pending() : supervisor[name](...args))
}
supervisor.onEvent(event => { if (window && !window.isDestroyed()) window.webContents.send('qa:supervisor:event', event) })

const messages = []
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const js = code => window.webContents.executeJavaScript(code, true)
async function wait(code, label, timeout = 30000) { const end = Date.now() + timeout; while (!(await js(code))) { if (Date.now() > end) throw new Error('Timeout: ' + label); await sleep(100) } }
async function click(selector) { await wait(`!!document.querySelector(${JSON.stringify(selector)}) && !document.querySelector(${JSON.stringify(selector)}).disabled`, selector); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await sleep(150) }
async function choose(selector, value) {
  await wait(`!!document.querySelector(${JSON.stringify(selector)})?.querySelector('option[value=${JSON.stringify(value).replace(/"/g, '\\"')}]')`, 'option ' + value)
  await js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('change', { bubbles: true })) })()`)
  await sleep(200)
}
async function fill(selector, value) {
  await js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); })()`)
  await sleep(120)
}
async function screenshot(name) { await sleep(300); fs.writeFileSync(path.join(scratch, name + '.png'), (await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG()) }

app.whenReady().then(async () => {
  let vite
  try {
    const { createServer } = await import('vite')
    const react = (await import('@vitejs/plugin-react')).default
    vite = await createServer({ configFile: false, root: path.join(root, 'src/renderer'), mode: 'development', logLevel: 'error', plugins: [react()],
      resolve: { alias: { '@': path.join(root, 'src/renderer/src'), '@shared': path.join(root, 'src/shared') } }, server: { port: 0, strictPort: false, host: '127.0.0.1' } })
    await vite.listen()
    const url = vite.resolvedUrls.local[0]
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    window = new BrowserWindow({ show: false, width: 1440, height: 1000, webPreferences: {
      offscreen: true, preload: path.join(root, 'tests/renderer/fixtures/companion-preload.cjs'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      additionalArguments: ['--terminal-brain', '--unified-terminal', '--companion-qa-port=' + server.address().port],
    } })
    window.webContents.on('console-message', (_event, level, message, line, source) => { if (level >= 2) messages.push({ level: level === 3 ? 'error' : 'warning', message: message.slice(0, 4000), source: source + ':' + line }) })
    window.webContents.on('render-process-gone', (_event, details) => messages.push({ level: 'error', message: 'renderer gone: ' + details.reason }))
    await window.loadURL(url)
    await wait(`!!document.querySelector('[data-companion-ready="true"]')`, 'assistant ready', 60000)
    // A workspace like the reported "DailyToDo · 可读写".
    await js(`(async () => { await window.electronAPI.companion.addWorkspace() })()`)
    await js(`location.reload()`); await sleep(500)
    await wait(`!!document.querySelector('[data-companion-ready="true"]')`, 'assistant ready after workspace', 60000)
    await choose('section[data-chat-workspace] select', 'folder:qa-folder')
    await click('[data-terminal-access] button')
    await wait(`!!document.querySelector('.terminal-brain-panel:not([hidden]) input[type=checkbox]')`, 'access panel')
    await js(`document.querySelector('.terminal-brain-panel input[type=checkbox]').click()`)
    await wait(`document.querySelector('.terminal-brain-strip')?.textContent.includes('T2')`, 'both terminals listed')
    await js(`document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`); await sleep(150)
    const ask = async () => {
      await fill('.companion-composer textarea', '当前都开启哪些终端')
      await js(`document.querySelector('.companion-composer textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`)
    }
    await ask()
    await wait(`!!document.querySelector('.companion-messages [role=alert] details')`, 'failed turn shows its details')
    await wait(`!document.querySelector('.companion-composer button[aria-label]')?.textContent.includes('Stop')`, 'turn ended', 10000).catch(() => {})
    await sleep(500)
    await ask()
    await wait(`document.querySelector('.companion-messages')?.textContent.includes('都处于空闲')`, 'answer', 60000)
    await screenshot('answer')
    assert.equal(requests.at(-1).model, 'qa-model', 'a configured model runs the terminal tool loop')
    assert.match(requests.at(-1).messages[0].content, /T2 "qa"/)
    // An OpenCode free model answers only the OpenCode program: the turn runs there with the terminal tools from the MCP bridge.
    const proxyRequests = requests.length
    await choose('select.companion-model-select', 'opencode-free/qa-free')
    await ask()
    await wait(`document.querySelector('.companion-messages')?.textContent.includes('FREE_NATIVE_QA_COMPLETE')`, 'free model answers through OpenCode', 60000)
    assert.equal(requests.length, proxyRequests, 'the OpenCode free model never goes through the proxy')
    const agentInput = (await js(`JSON.parse(localStorage.getItem('companion-qa-api') || '[]').filter(item => item.operation === 'startAgent').at(-1)?.input`))
    assert.equal(agentInput.model, 'opencode-free/qa-free')
    assert.equal(agentInput.prompt, '当前都开启哪些终端', 'the question reaches OpenCode unchanged')
    assert.match(agentInput.terminalGrant, /^[0-9a-f-]{36}$/, 'the turn carries the terminal grant of the conversation')
    assert.match(agentInput.systemPrompt, /dailyworkmate_send_to_terminal/)
    assert.match(agentInput.systemPrompt, /T1 "qa": shell, running, idle/)
    await screenshot('free-model')
    // The Terminal view: tabs, activity marks and renaming a tab in place.
    const view = label => `[...document.querySelectorAll('button')].find(button => button.textContent.trim() === ${JSON.stringify(label)})`
    await wait(`!!(${view('Terminal')})`, 'Terminal view button'); await js(`(${view('Terminal')}).click()`)
    await wait(`document.querySelectorAll('.unified-terminal-tab').length === 2`, 'two terminal tabs')
    await js(`document.querySelector('.unified-terminal-tab button[role=tab]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await wait(`!!document.querySelector('input.terminal-rename')`, 'rename field')
    await js(`(() => { const el = document.querySelector('input.terminal-rename'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '后端'); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })()`)
    await wait(`document.querySelector('.unified-terminal-tab')?.textContent.includes('后端')`, 'renamed tab')
    await screenshot('terminal-view')
    await js(`(${view('Work')}).click()`); await sleep(800)
    await js(`(${view('Chat')}).click()`); await sleep(500)
    // Back in Chat, the workspace chip and terminal access share the context line again.
    await wait(`!!document.querySelector('[data-terminal-access]')`, 'terminal access button after switching views')
    assert.equal(await js(`document.querySelector('.companion-chat-context section[data-chat-workspace] select')?.value`), 'folder:qa-folder', 'the workspace chip keeps its folder')
    assert.equal(await js(`document.querySelector('[data-terminal-access]')?.dataset.terminalAccess`), 'on', 'terminal access stays visible and on')
    // The chips carry the tab names: the renamed tab and the other tab's folder, not the shell's name.
    assert.equal(await js(`[...document.querySelectorAll('.terminal-brain-chip button:first-child')].map(chip => chip.textContent.replace(/\\s+/g, ' ').trim()).join(' | ')`), 'T1后端idle | T2qaidle')
    // With the free model's tip shown, the tabs, model controls and tip button still share one row.
    assert.ok(await js(`(() => { const top = selector => document.querySelector(selector).getBoundingClientRect().top
      return !!document.querySelector('.companion-header-tools button') && Math.abs(top('.companion-tabs') - top('.companion-model-select')) < 12 && Math.abs(top('.companion-tabs') - top('.companion-header-tools button')) < 12 })()`), 'tabs, model controls and tips share one row')
    await screenshot('folded')
    // Known development-only notices that are not caused by the application: Electron's CSP notice (absent once
    // packaged) and React Router's v7 future-flag notices.
    const known = message => /Electron Security Warning|React Router Future Flag Warning/.test(message.message)
    console.log(JSON.stringify(messages.filter(message => !known(message)), null, 2))
    assert.deepEqual(messages.filter(message => !known(message)), [], 'no console warnings or errors in development mode')
    console.log('Screenshots: ' + scratch)
    console.log('TERMINAL BRAIN DEV CHECK PASSED')
    process.exitCode = 0
  } catch (error) {
    console.error('TERMINAL BRAIN DEV CHECK FAILED:', error && error.stack || error)
    try { await screenshot('failure') } catch {}
    console.error('Scratch: ' + scratch)
    process.exitCode = 1
  } finally {
    supervisor.dispose(); server.close(); await vite?.close()
    app.exit(process.exitCode)
  }
})
