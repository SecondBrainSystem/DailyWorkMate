// Coming back to earlier work: Work sessions from the last run wait for "Resume session"; closed terminals reopen with
// their last lines; terminals restored after a restart show their last lines and offer to run a stopped command again.
// Hidden Electron window with an isolated profile. Work uses a stub agent terminal (no OpenCode); Terminal uses the real
// detached terminal host with CMD. Run after `npm run build`: node node_modules/electron/cli.js scripts/check-session-restore-ui.cjs
const { app, BrowserWindow, ipcMain } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const root = path.resolve(__dirname, '..')
fs.mkdirSync(path.join(root, 'tmp'), { recursive: true })
const scratch = fs.mkdtempSync(path.join(root, 'tmp', 'session-restore-'))
const workspace = path.join(scratch, 'workspace')
const terminalHome = path.join(scratch, 'terminal')
fs.mkdirSync(workspace, { recursive: true })
app.setPath('userData', path.join(scratch, 'profile')); app.disableHardwareAcceleration()
buildSync({ entryPoints: [path.join(root, 'src/main/terminal/client.ts')], outfile: path.join(scratch, 'client.cjs'), bundle: true, platform: 'node', format: 'cjs', packages: 'external' })
const { TerminalClient } = require(path.join(scratch, 'client.cjs'))
let window, manager
const errors = [], verifications = [], agentOpens = [], checks = []
const pass = label => { checks.push(label); console.log('PASS:', label) }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const js = async code => { try { return await window.webContents.executeJavaScript(code, true) } catch (error) { throw new Error(error.message + '\nRenderer command: ' + code.slice(0, 200)) } }
const button = text => `[...document.querySelectorAll('button')].find(el => el.textContent.trim() === ${JSON.stringify(text)})`
async function wait(code, label, timeout = 35000) { const end = Date.now() + timeout; while (!(await js(code))) { if (Date.now() > end) throw new Error('Timed out: ' + label); await sleep(100) } }
async function click(code) { await wait(`!!(${code}) && !(${code}).disabled`, 'clickable ' + code.slice(0, 80)); await js(`(${code}).click()`); await sleep(150) }
async function select(selector, value) { await js(`(() => { const el=document.querySelector(${JSON.stringify(selector)}); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('change',{bubbles:true})); })()`); await sleep(150) }
async function screenshot(name) {
  await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))'); window.webContents.invalidate(); await sleep(250)
  fs.writeFileSync(path.join(scratch, name + '.png'), (await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG())
}
const ready = `!!document.querySelector('[data-companion-ready="true"]')`
const tab = name => `[...document.querySelectorAll('[role="tab"]')].find(el => el.textContent.trim() === ${JSON.stringify(name)})`
const pane = id => `document.querySelector('[data-terminal-id="${id}"]')`
const screen = id => `(${pane(id)}?.querySelector('.xterm-rows')?.textContent || '')`
// Restored lines are moved into the scrollback (src/shared/terminalRestore.ts): the top of the buffer, then the live screen.
const history = id => `(async () => { const rows = ${pane(id)}?.querySelector('.xterm-rows'), view = ${pane(id)}?.querySelector('.xterm-screen'); const wheel = deltaY => view.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true })); if (!rows || !view) return ''; const live = rows.textContent; wheel(-20000); await new Promise(resolve => setTimeout(resolve, 120)); const top = rows.textContent; wheel(20000); await new Promise(resolve => setTimeout(resolve, 60)); return top === live ? live : top + live })()`
const typeInPane = async (id, text) => {
  await js(`(() => { const el=${pane(id)}.querySelector('.xterm-helper-textarea');el.focus();el.value=${JSON.stringify(text)};el.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:el.value})); })()`)
  await sleep(300); window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' }); window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
}
const confirmDialog = async () => { await click(`[...document.querySelectorAll('[role="dialog"] button')].find(el => el.textContent.trim() === 'Confirm')`); await wait(`![...document.querySelectorAll('[role="dialog"]')].some(el => el.textContent.includes('Continue?'))`, 'confirmation closed') }
const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Headers', '*')
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return }
  if (req.url === '/v1/models/verify') verifications.push(Date.now())
  res.setHeader('Content-Type', 'application/json')
  res.end(req.url === '/v1/models' ? JSON.stringify({ data: [{ id: 'qa-model' }] }) : JSON.stringify({ model: 'qa-model', verified: false, skipped: true }))
})
// A new client after a detach starts a new terminal host, which restores the saved tabs (like quitting and starting again).
const connect = () => {
  manager = new TerminalClient({ home: terminalHome, entry: path.join(root, 'out/main/terminalHost.js'), helper: path.join(root, 'scripts/companion-pty-host.cjs'), ptyModule: path.join(root, 'node_modules/node-pty'),
    context: async () => ({ workspaces: [{ id: 'qa-folder', name: 'Project', path: workspace, writable: false }], groups: [], persona: 'QA companion.', executable: '' }) })
  for (const [name, operation] of Object.entries(manager.api(async () => workspace))) {
    ipcMain.removeHandler('qa:terminal:' + name)
    ipcMain.handle('qa:terminal:' + name, async (_event, ...args) => operation(...args))
  }
}
// The Work tab's agent terminal: records each connection and answers like a running TUI.
const agentTerminals = new Map()
ipcMain.handle('qa:openTerminal', (_event, input) => {
  agentOpens.push(input)
  const sessionId = input.sessionId || 'v2:s0123456789abcdef:new-' + agentOpens.length
  const snapshot = { id: input.terminalId, sessionId, running: true, data: 'QA agent ' + sessionId + '\r\n', cursor: 64, error: '', reset: false }
  agentTerminals.set(input.terminalId, snapshot)
  return snapshot
})
ipcMain.handle('qa:pollTerminal', (_event, id) => ({ ...agentTerminals.get(id), data: '', reset: false }))
ipcMain.handle('qa:closeTerminal', (_event, id) => { agentTerminals.delete(id); return null })
for (const name of ['resizeTerminal', 'writeTerminal']) ipcMain.handle('qa:' + name, () => null)
ipcMain.handle('qa:folder:openTerminalDirectory', async () => {})

async function work() {
  // A session left open last time, with Work as the view the app starts in.
  await js(`localStorage.setItem('dailyworkmate.companion.workSessions.v2', JSON.stringify({ open: [{ id: 'restored-qa', workspaceId: 'qa-folder', groupId: '', accessScope: 'group', relativePath: '', model: 'qa-model', sessionId: 'v2:s0123456789abcdef:restored-qa', createdAt: 1, usedAt: Date.now() - 3600000 }], activeId: 'restored-qa', recent: [], model: 'qa-model' })); localStorage.setItem('dailyworkmate.companion.view', 'agent')`)
  await window.reload(); await wait(ready, 'assistant after restart')
  await wait(`!!document.querySelector('[data-work-paused="restored-qa"]:not([hidden])')`, 'paused session shown')
  await sleep(2000)
  assert.equal(agentOpens.length, 0, 'showing Work starts no agent')
  assert.equal(verifications.length, 0, 'showing Work checks no model')
  await screenshot('work-paused')
  await click(`document.querySelector('[data-work-paused="restored-qa"] button')`)
  const deadline = Date.now() + 20000
  while (!agentOpens.length) { if (Date.now() > deadline) throw new Error('Timed out: resume connects'); await sleep(100) }
  assert.deepEqual([agentOpens[0].sessionId, agentOpens[0].newSession], ['v2:s0123456789abcdef:restored-qa', false], 'Resume continues the saved native session')
  await wait(`[...document.querySelectorAll('.work-sessions .companion-terminal-state')].some(el => el.textContent === 'Connected')`, 'resumed session connected')
  assert.equal(verifications.length, 1, 'the model is checked once, on Resume')
  assert.equal(await js(`!!document.querySelector('[data-work-paused]')`), false)
  pass('a Work session from the last run waits for Resume: no agent and no model check until then, then it continues its native session')
  await click(button('New session'))
  await wait(`!!document.querySelector('[role="dialog"] select[aria-label="Work folder"]')`, 'new session dialog')
  await click(button('Open session'))
  while (agentOpens.length < 2) { if (Date.now() > deadline + 20000) throw new Error('Timed out: new session connects'); await sleep(100) }
  assert.equal(agentOpens[1].newSession, true)
  assert.equal(await js(`!!document.querySelector('[data-work-paused]')`), false, 'a session opened in this run connects at once')
  // Closing the resumed session and opening it from Recent sessions connects at once too.
  await click(`[...document.querySelectorAll('.work-session-tab')].find(el => el.querySelector('[role="tab"]').getAttribute('aria-selected') === 'false').querySelector('[role="tab"]')`)
  await click(`document.querySelector('.work-session-tab.is-active .work-session-close')`)
  await confirmDialog()
  await click(`[...document.querySelectorAll('button')].find(el => el.textContent.trim().startsWith('Recent sessions'))`)
  await click(`document.querySelector('[data-recent-session] button')`)
  while (agentOpens.length < 3) { if (Date.now() > deadline + 40000) throw new Error('Timed out: reopened session connects'); await sleep(100) }
  assert.equal(agentOpens[2].sessionId, 'v2:s0123456789abcdef:restored-qa')
  assert.equal(await js(`!!document.querySelector('[data-work-paused]')`), false)
  pass('sessions opened in this run, including ones reopened from Recent sessions, connect at once')
}

async function terminal() {
  await click(tab('Terminal'))
  await wait(`!!document.querySelector('[aria-label="Shell"]') && !${button('Open terminal')}.disabled`, 'terminal form')
  await select('[aria-label="Shell"]', 'cmd'); await click(button('Open terminal'))
  let state = await manager.command('state')
  const first = state.activeId
  await wait(`${screen(first)}.includes('workspace>')`, 'CMD prompt')
  await typeInPane(first, 'echo BEFORE_CLOSE_QA')
  await wait(`${screen(first)}.split('BEFORE_CLOSE_QA').length > 2`, 'echo output')
  await click(`document.querySelector('.terminal-close')`)
  await confirmDialog()
  // Every terminal closed: the empty view offers them back.
  await wait(`!!document.querySelector('.terminal-empty [data-terminal-closed-list] li button')`, 'closed terminal offered')
  assert.ok(await js(`document.querySelector('.terminal-empty [data-terminal-closed-list]').textContent.includes('workspace')`))
  assert.equal(fs.existsSync(path.join(terminalHome, 'screens.json')), false, 'closing writes nothing')
  await screenshot('terminal-closed')
  await click(`document.querySelector('.terminal-empty [data-terminal-closed-list] li button')`)
  state = await manager.command('state')
  const reopened = state.activeId
  assert.notEqual(reopened, first)
  await wait(`${history(reopened)}.then(text => text.includes('BEFORE_CLOSE_QA') && text.includes('restored') && text.lastIndexOf('workspace>') > text.indexOf('restored'))`, 'reopened with its last lines, then a new prompt')
  assert.deepEqual(state.closed, [])
  pass('a closed terminal comes back from the empty view with its last lines above a new prompt; nothing is written to disk')

  await typeInPane(reopened, 'ping -n 300 127.0.0.1')
  await wait(`${screen(reopened)}.includes('127.0.0.1:') || ${screen(reopened)}.includes('Reply from') || ${screen(reopened)}.includes('来自')`, 'long command running')
  await sleep(500)
  assert.equal(fs.existsSync(path.join(terminalHome, 'screens.json')), false, 'nothing is saved while terminals run')
  // Quit (the last client leaves) and start again.
  await manager.detach()
  const saved = JSON.parse(fs.readFileSync(path.join(terminalHome, 'screens.json'), 'utf8'))
  assert.deepEqual(saved.screens.map(item => [item.id, item.command]), [[reopened, 'ping -n 300 127.0.0.1']])
  assert.equal(saved.screens[0].text.includes('\x1b'), false)
  assert.ok(Buffer.byteLength(JSON.stringify(saved)) < 40000, 'a small file')
  connect()
  await window.reload(); await wait(ready, 'assistant after the terminal restart')
  await wait(`${history(reopened)}.then(text => text.includes('BEFORE_CLOSE_QA') && text.lastIndexOf('workspace>') > text.lastIndexOf('restored'))`, 'restored terminal with its last lines', 45000)
  assert.equal(fs.existsSync(path.join(terminalHome, 'screens.json')), false, 'read once, then removed')
  await wait(`${pane(reopened)}.querySelector('[data-terminal-rerun] code')?.textContent === 'ping -n 300 127.0.0.1'`, 'run again offered')
  await screenshot('terminal-restored')
  const pings = await js(`${screen(reopened)}.split('Pinging').length`)
  await click(`${pane(reopened)}.querySelector('.terminal-rerun-run')`)
  await wait(`${screen(reopened)}.split('Pinging').length > ${pings} && !${pane(reopened)}.querySelector('[data-terminal-rerun]')`, 'command runs again and the offer goes')
  await sleep(3500)
  assert.equal(await js(`!!${pane(reopened)}.querySelector('[data-terminal-rerun]')`), false, 'the offer stays withdrawn after the next refresh')
  pass('after a restart the terminal shows its last lines and runs the stopped command again on request')

  // Ctrl+Shift+T reopens the terminal closed last.
  await click(`document.querySelector('.terminal-close')`)
  await confirmDialog()
  await wait(`!!document.querySelector('.terminal-empty [data-terminal-closed-list]')`, 'closed again')
  await js(`document.querySelector('[aria-label="New terminal"]').focus()`)
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'T', modifiers: ['control', 'shift'] }); window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'T', modifiers: ['control', 'shift'] })
  await wait(`document.querySelectorAll('.unified-terminal-tab').length === 1 && !document.querySelector('.terminal-empty')`, 'Ctrl+Shift+T reopened it')
  state = await manager.command('state')
  await wait(`${history(state.activeId)}.then(text => text.includes('BEFORE_CLOSE_QA'))`, 'reopened lines')
  pass('Ctrl+Shift+T reopens the terminal closed last')
  assert.equal(state.preferences.restoreScreen, true)
}

app.whenReady().then(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  window = new BrowserWindow({ show: false, width: 1360, height: 900, webPreferences: { offscreen: true, preload: path.join(root, 'tests/renderer/fixtures/companion-preload.cjs'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    additionalArguments: ['--unified-terminal', '--companion-qa-port=' + server.address().port, '--companion-qa-workspace=' + workspace] } })
  window.webContents.on('console-message', (_event, level, message) => { if (level === 3) errors.push(message) })
  connect()
  await window.loadFile(path.join(root, 'out/renderer/index.html'))
  await wait(ready, 'assistant')
  await js('window.electronAPI.companion.addWorkspace()')
  await work()
  await terminal()
  assert.deepEqual(errors, [])
  fs.writeFileSync(path.join(scratch, 'report.json'), JSON.stringify({ passed: true, checks, agentOpens: agentOpens.map(({ sessionId, newSession }) => ({ sessionId, newSession })), verifications: verifications.length }, null, 2))
  console.log('PASS: session restore UI. Evidence: ' + scratch)
}).catch(async error => {
  console.error(error); process.exitCode = 1
  if (window) { try { await screenshot('failure'); fs.writeFileSync(path.join(scratch, 'failure.txt'), await js('document.body.innerText')) } catch {} }
}).finally(async () => {
  try { if (manager) { const state = await manager.command('state'); for (const session of state.sessions) await manager.command('close', { id: session.id }); await manager.detach() } } catch (error) { console.error('Cleanup:', error.message) }
  window?.destroy(); server.close(); app.exit(process.exitCode || 0)
})
