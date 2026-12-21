// Isolated Electron acceptance of terminal access in the assistant chat: the built renderer, the real terminal
// supervisor over a simulated PowerShell pane, and a local model that calls send_to_terminal once.
// Run after npm run build: node node_modules/electron/cli.js scripts/check-terminal-brain-ui.cjs
const { app, BrowserWindow, ipcMain } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const { buildSync } = require('esbuild')
const root = path.resolve(__dirname, '..')
fs.mkdirSync(path.join(root, 'tmp'), { recursive: true })
const scratch = fs.mkdtempSync(path.join(root, 'tmp', 'terminal-brain-ui-'))
app.setPath('userData', path.join(scratch, 'profile'))
app.disableHardwareAcceleration()
buildSync({ stdin: { contents: "export { TerminalMirror } from './src/main/terminal/mirror'; export { TerminalRegistry } from './src/main/supervisor/registry'; export { TerminalSupervisor } from './src/main/supervisor/supervisor'",
  resolveDir: root, loader: 'ts' }, outfile: path.join(scratch, 'brain.cjs'), bundle: true, platform: 'node', format: 'cjs', packages: 'external' })
const { TerminalMirror, TerminalRegistry, TerminalSupervisor } = require(path.join(scratch, 'brain.cjs'))

const PROMPT = '\x1b]133;A\x07PS C:\\work> '
const mirror = new TerminalMirror({ cols: 100, rows: 20, shellPrompts: true })
const writes = []
let line = ''
void mirror.write('Build finished: 2 tests failed\r\n' + PROMPT)
const session = { id: '11111111-3333-3333-3333-333333333333', kind: 'powershell', title: 'PowerShell', name: '后端', directory: 'C:\\work', cols: 100, rows: 20, status: 'running', error: '', createdAt: 1 }
const registry = new TerminalRegistry({
  connected: () => true, supportsEvents: () => true,
  state: async () => ({ sessions: [{ ...session, info: mirror.info() }] }),
  inspect: async (_id, options) => { await mirror.flushed(); return { ...mirror.read({ ...options, maxChars: options.maxChars || 12000 }), info: mirror.info() } },
  write: async (_id, data, command) => {
    writes.push(data); mirror.input(data, 'brain', command)
    for (const char of data) {
      if (char === '\r') { const ran = line; line = ''; await mirror.write('\r\nOn branch main\r\nnothing to commit (' + ran + ')\r\n' + PROMPT) }
      else { line += char; await mirror.write(char) }
    }
  },
  dropMarkers: async prefix => mirror.dropMarkers(prefix),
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
  res.setHeader('Content-Type', 'text/event-stream')
  const send = chunk => res.write('data: ' + JSON.stringify({ id: 'qa', object: 'chat.completion.chunk', created: 1, model: 'qa-model', choices: [{ index: 0, ...chunk }] }) + '\n\n')
  if (body.tools && !body.messages.some(message => message.role === 'tool')) {
    send({ delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_qa', type: 'function', function: { name: 'send_to_terminal', arguments: '{"terminal":"T1","text":"git status","wait_seconds":2}' } }] }, finish_reason: null })
    send({ delta: {}, finish_reason: 'tool_calls' })
  } else {
    send({ delta: { role: 'assistant', content: 'T1（后端）已执行 git status：工作区干净。' }, finish_reason: null })
    send({ delta: {}, finish_reason: 'stop' })
  }
  res.end('data: [DONE]\n\n')
})
for (const name of ['list', 'grant', 'revoke', 'call', 'cancel', 'approve', 'pending', 'notify']) {
  ipcMain.handle('qa:supervisor:' + name, (_event, ...args) => name === 'notify' ? undefined : name === 'grant' ? supervisor.grant(...args) : name === 'pending' ? supervisor.pending() : supervisor[name](...args))
}
supervisor.onEvent(event => { if (window && !window.isDestroyed()) window.webContents.send('qa:supervisor:event', event) })

const errors = []
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const js = code => window.webContents.executeJavaScript(code, true)
async function wait(code, label, timeout = 20000) { const end = Date.now() + timeout; while (!(await js(code))) { if (Date.now() > end) throw new Error('Timeout: ' + label); await sleep(100) } }
async function click(selector) { await wait(`!!document.querySelector(${JSON.stringify(selector)}) && !document.querySelector(${JSON.stringify(selector)}).disabled`, selector); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await sleep(120) }
async function fill(selector, value) {
  await js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); })()`)
  await sleep(120)
}
async function screenshot(name) { await sleep(300); fs.writeFileSync(path.join(scratch, name + '.png'), (await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG()) }

app.whenReady().then(async () => {
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    window = new BrowserWindow({ show: false, width: 1440, height: 1000, webPreferences: {
      offscreen: true, preload: path.join(root, 'tests/renderer/fixtures/companion-preload.cjs'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      additionalArguments: ['--terminal-brain', '--companion-qa-port=' + server.address().port],
    } })
    window.webContents.on('console-message', (_event, level, message) => { if (level === 3) errors.push(message) })
    await window.loadFile(path.join(root, 'out/renderer/index.html'))
    // A window cannot be larger than the screen, so the page is told its size and does not depend on this computer's screen.
    const viewport = { width: 1440, height: 1000 }
    window.webContents.enableDeviceEmulation({ screenPosition: 'desktop', screenSize: viewport, viewPosition: { x: 0, y: 0 }, deviceScaleFactor: 0, viewSize: viewport, scale: 1 })
    await wait(`!!document.querySelector('[data-companion-ready="true"]')`, 'assistant ready')
    // Workspace, engine and terminal access share one context row; the workspace is a single chip there.
    assert.ok(await js(`!!document.querySelector('.companion-chat-context section[data-chat-workspace] select') && !document.querySelector('[data-workspace-toggle]')`), 'the workspace is one chip in the context row')
    await click('[data-terminal-access] button')
    await wait(`!!document.querySelector('.terminal-brain-panel:not([hidden]) input[type=checkbox]')`, 'access panel')
    await js(`document.querySelector('.terminal-brain-panel input[type=checkbox]').click()`)
    await wait(`document.querySelector('[data-terminal-access]')?.dataset.terminalAccess === 'on'`, 'access on')
    await wait(`document.querySelector('.terminal-brain-list')?.textContent.includes('后端')`, 'terminal listed in the panel')
    await screenshot('1-access-panel')
    await js(`document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`); await sleep(150)
    await wait(`document.querySelector('.terminal-brain-strip')?.textContent.includes('T1')`, 'status strip')
    const layout = await js(`(() => {
      const box = selector => document.querySelector(selector).getBoundingClientRect()
      const row = document.querySelector('.companion-chat-context'), content = document.querySelector('.app-content')
      return { context: box('.companion-chat-context').height, header: box('.companion-chat-header').height, chat: box('.companion-chat').height,
        messages: box('.companion-messages').height, pageScroll: content.scrollHeight - content.clientHeight,
        stripInRow: !!row.querySelector('.terminal-brain-strip'), accessInRow: !!row.querySelector('[data-terminal-access]') }
    })()`)
    console.log('Layout (CSS px): ' + JSON.stringify(layout))
    assert.ok(layout.stripInRow && layout.accessInRow, 'terminal chips and access sit in the context row')
    assert.ok(layout.context < 64, 'the context row is a single line')
    assert.ok(layout.messages >= layout.chat * 0.5, 'the conversation gets at least half of the panel')
    assert.ok(layout.pageScroll <= 1, 'the chat fits the window without page scrolling')
    await fill('.companion-composer textarea', '@')
    await wait(`!!document.querySelector('.companion-composer [role=listbox] button')`, 'mention list')
    await js(`document.querySelector('.companion-composer [role=listbox] button').click()`); await sleep(120)
    assert.equal(await js(`document.querySelector('.companion-composer textarea').value`), '@T1 ')
    await fill('.companion-composer textarea', '@T1 看看状态，跑一下 git status')
    await js(`document.querySelector('.companion-composer textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`)
    await wait(`!!document.querySelector('.terminal-brain-approval')`, 'approval card')
    assert.equal(await js(`document.querySelector('.terminal-brain-approval textarea').value`), 'git status')
    assert.equal(writes.length, 0, 'nothing is typed before approval')
    await wait(`document.querySelector('.companion-messages')?.textContent.includes('Waiting for your approval to send to T1')`, 'the reply says it waits for the approval')
    assert.ok(await js(`(() => { const card = document.querySelector('.terminal-brain-approval').getBoundingClientRect(), content = document.querySelector('.app-content')
      return card.top >= 0 && card.bottom <= innerHeight && content.scrollHeight - content.clientHeight <= 1 })()`), 'the approval card is in view without page scrolling')
    assert.ok(await js(`Math.abs(document.querySelector('.companion-tabs').getBoundingClientRect().top - document.querySelector('.companion-model-select').getBoundingClientRect().top) < 12`), 'tabs and model controls share one row next to the avatar')
    await screenshot('2-approval')
    await js(`[...document.querySelectorAll('.terminal-brain-approval button')].find(button => button.textContent.trim() === 'Send').click()`)
    await wait(`document.querySelector('.companion-messages')?.textContent.includes('工作区干净')`, 'final answer', 30000)
    assert.deepEqual(writes, ['git status\r'])
    const toolMessage = requests.at(-1).messages.find(message => message.role === 'tool')
    assert.match(toolMessage.content, /nothing to commit/)
    assert.match(requests[0].messages[0].content, /T1 "后端": shell/, 'the system prompt lists the shared terminal')
    await screenshot('3-answer')
    // Without the avatar and the note (the note is there by default) the chat is wide enough for the tabs and the
    // model controls on one row.
    await wait(`document.querySelector('button[aria-label="Hide Daily Todo"]')?.disabled === false`, 'the note can be closed')
    await js(`document.querySelector('button[aria-label="Hide Daily Todo"]').click()`)
    await wait(`!document.querySelector('.daily-todo-note')`, 'note closed')
    await js(`[...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Hide avatar').click()`)
    await wait(`!!document.querySelector('.companion-layout.is-avatar-hidden')`, 'avatar hidden')
    await sleep(200)
    assert.ok(await js(`Math.abs(document.querySelector('.companion-tabs').getBoundingClientRect().top - document.querySelector('.companion-model-select').getBoundingClientRect().top) < 12`), 'tabs and model controls share one row')
    assert.ok(await js(`(() => { const content = document.querySelector('.app-content'); return content.scrollHeight - content.clientHeight <= 1 })()`), 'no page scrolling without the avatar either')
    await screenshot('4-avatar-hidden')
    assert.deepEqual(errors, [])
    console.log('Screenshots: ' + scratch)
    console.log('TERMINAL BRAIN UI CHECK PASSED')
    process.exitCode = 0
  } catch (error) {
    console.error('TERMINAL BRAIN UI CHECK FAILED:', error && error.stack || error)
    console.error('Renderer errors:', errors)
    try { await screenshot('failure') } catch {}
    console.error('Scratch: ' + scratch)
    process.exitCode = 1
  } finally {
    supervisor.dispose(); server.close()
    app.exit(process.exitCode)
  }
})
