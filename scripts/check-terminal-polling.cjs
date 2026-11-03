// Hidden Electron UI with the real detached terminal host and an isolated profile. Counts the renderer's
// terminal polls: quiet panes slow down, ended panes stop, and typing, Reconnect and a restored tab that
// resumes its shell under the same id all bring the output back. Run after `npm run build`:
//   npx electron scripts/check-terminal-polling.cjs
const { app, BrowserWindow, ipcMain } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const http = require('node:http')
const { buildSync } = require('esbuild')
const root = path.resolve(__dirname, '..')
fs.mkdirSync(path.join(root, 'tmp'), { recursive: true })
const scratch = fs.mkdtempSync(path.join(root, 'tmp', 'terminal-polling-'))
const workspace = path.join(scratch, 'workspace')
fs.mkdirSync(workspace, { recursive: true })
app.setPath('userData', path.join(scratch, 'profile')); app.disableHardwareAcceleration()
buildSync({ entryPoints: [path.join(root, 'src/main/terminal/client.ts')], outfile: path.join(scratch, 'client.cjs'), bundle: true, platform: 'node', format: 'cjs', packages: 'external' })
const { TerminalClient } = require(path.join(scratch, 'client.cjs'))
let window, manager
const errors = [], polls = [], results = {}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const js = async code => { try { return await window.webContents.executeJavaScript(code, true) } catch (error) { throw new Error(error.message + '\nRenderer command: ' + code.slice(0, 200)) } }
const button = text => `[...document.querySelectorAll('button')].find(el => el.textContent.trim() === ${JSON.stringify(text)})`
async function wait(code, label, timeout = 35000) { const end = Date.now() + timeout; while (!(await js(code))) { if (Date.now() > end) throw new Error('Timed out: ' + label); await sleep(100) } }
async function click(code) { await wait(`!!(${code}) && !(${code}).disabled`, 'clickable control'); await js(`(${code}).click()`); await sleep(150) }
async function select(selector, value) { await js(`(() => { const el=document.querySelector(${JSON.stringify(selector)}); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('change',{bubbles:true})); })()`); await sleep(150) }
const pane = id => `document.querySelector('[data-terminal-id="${id}"]')`
const screen = id => `(${pane(id)}?.querySelector('.xterm-rows')?.textContent || '')`
const footers = `[...document.querySelectorAll('.unified-terminal-view:not(.is-inactive) .unified-terminal-footer')]`
const typeInPane = async (id, text) => {
  await js(`(() => { const el=${pane(id)}.querySelector('.xterm-helper-textarea');el.focus();el.value=${JSON.stringify(text)};el.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:el.value})); })()`)
  await sleep(200); window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' }); window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
}
const pollsDuring = async (ids, ms) => { const start = Date.now(); await sleep(ms); return polls.filter(item => item.at >= start && ids.includes(item.id)).length }
const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Headers', '*')
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return }
  if (req.url === '/v1/models') res.end(JSON.stringify({ data: [{ id: 'qa-model' }] }))
  else res.end(JSON.stringify({ model: 'qa-model', verified: true }))
})
// A new client after a detach starts a new terminal host, which restores the saved tabs.
const connect = () => {
  manager = new TerminalClient({ home: path.join(scratch, 'terminal'), entry: path.join(root, 'out/main/terminalHost.js'), helper: path.join(root, 'scripts/companion-pty-host.cjs'), ptyModule: path.join(root, 'node_modules/node-pty'),
    context: async () => ({ workspaces: [{ id: 'qa-folder', name: 'Project', path: workspace, writable: false }], groups: [], persona: 'QA companion.',
      proxy: { proxyHost: '127.0.0.1', proxyPort: server.address().port, enableApiKey: false, apiKeys: [] }, executable: path.join(root, 'companion/runtime/opencode-v2/node_modules/@opencode/cli/bin/opencode.exe') }) })
  for (const [name, operation] of Object.entries(manager.api(async () => workspace))) {
    ipcMain.removeHandler('qa:terminal:' + name)
    ipcMain.handle('qa:terminal:' + name, async (_event, ...args) => { if (name === 'poll') polls.push({ id: args[0], at: Date.now() }); return operation(...args) })
  }
}
app.whenReady().then(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  window = new BrowserWindow({ show: false, width: 1360, height: 900, webPreferences: { offscreen: true, preload: path.join(root, 'tests/renderer/fixtures/companion-preload.cjs'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    additionalArguments: ['--unified-terminal', '--companion-qa-port=' + server.address().port, '--companion-qa-workspace=' + workspace] } })
  window.webContents.on('console-message', (_event, level, message) => { if (level === 3) errors.push(message) })
  connect()
  ipcMain.handle('qa:folder:openTerminalDirectory', async () => {})
  await window.loadFile(path.join(root, 'out/renderer/index.html'))
  await wait(`!!document.querySelector('[data-companion-ready="true"]')`, 'companion')
  await js('window.electronAPI.companion.addWorkspace()'); await window.reload(); await wait(`!!document.querySelector('[data-companion-ready="true"]')`, 'authorized folder')
  await click(button('Terminal'))
  await wait(`!!document.querySelector('[aria-label="Shell"]') && !${button('Open terminal')}.disabled`, 'terminal form')
  await select('[aria-label="Shell"]', 'cmd'); await click(button('Open terminal'))
  await wait(`${footers}.length === 1 && ${footers}[0].textContent.includes('Running')`, 'CMD terminal')
  for (let count = 2; count <= 4; count++) {
    await click(`document.querySelector('[aria-label="Split right"]')`)
    await wait(`${footers}.length === ${count} && ${footers}.every(el => el.textContent.includes('Running'))`, count + ' panes running')
  }
  let state = await manager.command('state')
  const ids = state.sessions.map(session => session.id)
  assert.equal(ids.length, 4)
  const firstTab = state.tabs.find(tab => JSON.stringify(tab.layout).includes(ids[0])).id
  for (const id of ids) await wait(`${screen(id)}.includes('workspace>')`, 'prompt in every pane')

  // 1. Quiet running panes: after a second without output each polls at most every 500 ms.
  await sleep(7000)
  results.quietRunningPanesPollsIn4s = await pollsDuring(ids, 4000)
  assert.ok(results.quietRunningPanesPollsIn4s <= 40, `quiet panes back off (${results.quietRunningPanesPollsIn4s} polls; ~144 before)`)

  // 2. Typing after the quiet stretch gets its output at the active rate.
  await typeInPane(ids[0], 'echo QUIET_ECHO_OK')
  const typed = Date.now()
  await wait(`${screen(ids[0])}.split('QUIET_ECHO_OK').length > 2`, 'command output after a quiet stretch', 5000)
  results.outputAfterQuietMs = Date.now() - typed
  assert.ok(results.outputAfterQuietMs < 1500, `typing restores the fast rate (${results.outputAfterQuietMs} ms)`)

  // 3. Ended panes stop polling.
  for (const id of ids) {
    await typeInPane(id, 'exit')
    await wait(`${pane(id)}.querySelector('.unified-terminal-footer').textContent.includes('Ended')`, 'pane ended', 10000)
  }
  await sleep(1000)
  results.endedPanesPollsIn4s = await pollsDuring(ids, 4000)
  assert.equal(results.endedPanesPollsIn4s, 0, 'ended panes do not poll')

  // 4. Reconnect starts a new shell in the same pane and its output appears.
  state = await manager.command('state')
  const reconnected = state.activeId
  await click(`document.querySelector('[aria-label="Reconnect"]')`)
  await wait(`${pane(reconnected)}?.querySelector('.unified-terminal-footer')?.textContent.includes('Running') && ${screen(reconnected)}.includes('workspace>')`, 'reconnected shell')
  await typeInPane(reconnected, 'echo RECONNECT_OK')
  await wait(`${screen(reconnected)}.split('RECONNECT_OK').length > 2`, 'reconnected shell output')

  // 5. A restored tab resumes its saved shell under the same id when selected.
  await click(`document.querySelector('[aria-label="New terminal"]')`); await select('[aria-label="Shell"]', 'cmd'); await click(button('Open terminal'))
  await wait(`document.querySelectorAll('.unified-terminal-tab').length === 2 && ${footers}.length === 1 && ${footers}[0].textContent.includes('Running')`, 'second tab running')
  const secondId = (await manager.command('state')).activeId
  await manager.detach()
  connect()
  await window.reload()
  await wait(`document.querySelectorAll('.unified-terminal-tab').length === 2`, 'tabs restored after the host restart')
  await wait(`${screen(secondId)}.includes('workspace>')`, 'the active tab resumed with the host')
  state = await manager.command('state')
  assert.equal(state.sessions.find(session => session.id === reconnected).status, 'exited', 'the other tab waits until it is selected')
  await sleep(1500)
  results.restoredPanePollsBeforeSelectIn2s = await pollsDuring([reconnected], 2000)
  assert.equal(results.restoredPanePollsBeforeSelectIn2s, 0, 'a restored pane does not poll before its shell starts')
  const selected = Date.now()
  await click(`document.querySelector('[role="tab"][id="terminal-tab-${firstTab}"]')`)
  await wait(`${pane(reconnected)}?.querySelector('.unified-terminal-footer')?.textContent.includes('Running') && ${screen(reconnected)}.includes('workspace>')`, 'selecting the restored tab shows its resumed shell', 20000)
  results.restoredPaneShownAfterMs = Date.now() - selected
  await typeInPane(reconnected, 'echo RESUMED_OK')
  await wait(`${screen(reconnected)}.split('RESUMED_OK').length > 2`, 'resumed shell output')
  await sleep(1000)
  results.endedPanesAfterSelectPollsIn3s = await pollsDuring(ids.filter(id => id !== reconnected), 3000)
  assert.equal(results.endedPanesAfterSelectPollsIn3s, 0, 'panes that ended before the restart stay quiet')
  assert.deepEqual(errors, [])
  fs.writeFileSync(path.join(scratch, 'report.json'), JSON.stringify({ passed: true, results }, null, 2))
  console.log('PASS: terminal polling', JSON.stringify(results))
}).catch(async error => {
  console.error(error)
  const panes = await js(`[...document.querySelectorAll('.terminal-pane')].map(el => ({ id: el.dataset.terminalId, footer: el.querySelector('.unified-terminal-footer')?.textContent, screen: el.querySelector('.xterm-rows')?.textContent.trim().slice(-200) }))`).catch(() => [])
  const sessions = await manager?.command('state').then(state => state.sessions.map(({ id, status, error }) => ({ id, status, error }))).catch(() => [])
  fs.writeFileSync(path.join(scratch, 'failure.json'), JSON.stringify({ error: error.message, results, panes, sessions, rendererErrors: errors }, null, 2)); process.exitCode = 1
}).finally(async () => {
  if (manager) { try { const state = await manager.command('state'); for (const session of state.sessions) await manager.command('close', { id: session.id }); await manager.detach() } catch (error) { console.error('Cleanup:', error.message) } }
  window?.destroy(); server.closeAllConnections(); server.close(); console.log('QA artifacts: ' + scratch); app.exit(process.exitCode || 0)
})
