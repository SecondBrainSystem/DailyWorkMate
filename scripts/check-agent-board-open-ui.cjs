// "Open" on the agent board: it always answers. Real terminals (the detached host with CMD) under the real board, whose
// registry is scripted: a card opens the terminal's tab and puts the caret in it, also when that terminal is in front
// already and when its program has ended; the same for a Work tab (a stub agent terminal). Windows, hidden window.
// Run after `npm run build`: node node_modules/electron/cli.js scripts/check-agent-board-open-ui.cjs [--zh]
const { app, BrowserWindow, ipcMain } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const root = path.resolve(__dirname, '..')
const language = process.argv.includes('--zh') ? 'zh-CN' : 'en-US'
const strings = JSON.parse(fs.readFileSync(path.join(root, 'src/renderer/src/i18n/locales', language + '.json'), 'utf8'))
const text = key => key.split('.').reduce((value, part) => value[part], strings)
fs.mkdirSync(path.join(root, 'tmp'), { recursive: true })
const scratch = fs.mkdtempSync(path.join(root, 'tmp', 'agent-board-open-'))
const workspace = path.join(scratch, 'workspace')
fs.mkdirSync(workspace, { recursive: true })
app.setPath('userData', path.join(scratch, 'profile')); app.disableHardwareAcceleration()
buildSync({ stdin: { contents: "export { registerAgentBoardHandlers } from './src/main/agentBoard/ipc.ts'\nexport { TerminalClient } from './src/main/terminal/client.ts'", resolveDir: root }, outfile: path.join(scratch, 'main.cjs'), bundle: true, platform: 'node', format: 'cjs', packages: 'external', logLevel: 'error' })
const { TerminalClient, registerAgentBoardHandlers } = require(path.join(scratch, 'main.cjs'))

let window, manager, board, listener, terminals = []
const errors = [], checks = []
const pass = label => { checks.push(label); console.log('ok  ' + label) }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const js = async code => { try { return await window.webContents.executeJavaScript(code, true) } catch (error) { throw new Error(error.message + '\nRenderer command: ' + code.slice(0, 200)) } }
async function wait(code, label, timeout = 15000) { const end = Date.now() + timeout; while (!(await js(code))) { if (Date.now() > end) throw new Error('Timed out: ' + label); await sleep(40) } }
async function click(code) { await wait(`!!(${code}) && !(${code}).disabled`, 'clickable: ' + code.slice(0, 170)); await js(`(${code}).click()`); await sleep(60) }
async function screenshot(name) { fs.writeFileSync(path.join(scratch, name + '.png'), (await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG()) }
const pane = id => `document.querySelector('[data-terminal-id="${id}"]')`
const view = index => `document.querySelectorAll('.companion-tabs [role=tab]')[${index}]`
const card = id => `document.querySelector('.agent-board-card[data-card=${JSON.stringify(terminals.find(item => item.id === id).ref)}]')`
const openButton = id => `[...(${card(id)}?.querySelectorAll('button') || [])].find(el => el.textContent.trim() === ${JSON.stringify(text('agentBoard.open'))})`
const front = id => `(() => { const view = ${pane(id)}?.closest('.unified-terminal-view'); return !!view && !view.classList.contains('is-inactive') && !document.querySelector('.companion-terminal-panel').hidden })()`
const marked = selector => `!!document.querySelector(${JSON.stringify(selector)})?.hasAttribute('data-revealed')`
const typing = id => `!!${pane(id)}?.contains(document.activeElement) && document.activeElement.classList.contains('xterm-helper-textarea')`
const openFromBoard = async id => {
  if (!(await js(`!!document.querySelector('.agent-board-panel')`))) await click(`document.querySelector('.agent-board .header-popover-button')`)
  await wait(`!!${card(id)}`, 'the card')
  assert.equal(await js(`${openButton(id)}.disabled`), false, 'Open can be pressed on ' + terminals.find(item => item.id === id).ref)
  await click(openButton(id))
}
const info = (id, ref, extra) => ({ id, ref, name: ref, source: 'shell', kind: 'cmd', directory: workspace, status: 'running', activity: 'done', activityAt: Date.now(), program: 'claude', title: '',
  altScreen: false, bracketedPaste: false, applicationCursor: false, atPrompt: false, lastOutputAt: 0, lastUserInputAt: 0, tail: ['Finished ' + ref], ...extra })
const web = http.createServer((req, res) => { res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Headers', '*'); if (req.method === 'OPTIONS') { res.writeHead(204).end(); return } res.setHeader('Content-Type', 'application/json'); res.end(req.url === '/v1/models' ? JSON.stringify({ data: [{ id: 'qa-model' }] }) : JSON.stringify({ model: 'qa-model', verified: false, skipped: true })) })

// The Work tab's agent terminal answers like a running program.
const agents = new Map()
ipcMain.handle('qa:openTerminal', (_event, input) => { const next = { id: input.terminalId, sessionId: 'v2:s0123456789abcdef:qa', running: true, data: 'QA agent\r\n', cursor: 10, error: '', reset: false }; agents.set(input.terminalId, next); return next })
ipcMain.handle('qa:pollTerminal', (_event, id) => ({ ...agents.get(id), data: '', reset: false }))
ipcMain.handle('qa:closeTerminal', (_event, id) => { agents.delete(id); return null })
for (const name of ['resizeTerminal', 'writeTerminal']) ipcMain.handle('qa:' + name, () => null)

app.whenReady().then(async () => {
  await new Promise(resolve => web.listen(0, '127.0.0.1', resolve))
  manager = new TerminalClient({ home: path.join(scratch, 'terminal'), entry: path.join(root, 'out/main/terminalHost.js'), helper: path.join(root, 'scripts/companion-pty-host.cjs'), ptyModule: path.join(root, 'node_modules/node-pty'),
    context: async () => ({ workspaces: [{ id: 'qa-folder', name: 'Project', path: workspace, writable: false }], groups: [], persona: '', executable: '' }) })
  for (const [name, operation] of Object.entries(manager.api(async () => workspace))) ipcMain.handle('qa:terminal:' + name, async (_event, ...args) => operation(...args))
  const create = async extra => { const id = crypto.randomUUID(); await manager.command('create', { input: { id, kind: 'cmd', directory: workspace, cols: 100, rows: 30, ...extra } }); return id }
  const one = await create(), two = await create(), beside = await create({ split: { beside: two, direction: 'row' } }), work = crypto.randomUUID()
  terminals = [info(one, 'T1'), info(two, 'T2'), info(beside, 'T3'), info(work, 'T4', { source: 'claude', kind: 'claude', workSession: 'qa-work' })]
  window = new BrowserWindow({ show: false, width: 1360, height: 900, webPreferences: { offscreen: true, preload: path.join(root, 'tests/renderer/fixtures/companion-preload.cjs'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    additionalArguments: ['--unified-terminal', '--agent-board', '--companion-qa-language=' + language, '--companion-qa-port=' + web.address().port, '--companion-qa-workspace=' + workspace] } })
  window.webContents.on('console-message', (_event, level, message) => { if (level === 3) errors.push(message) })
  board = registerAgentBoardHandlers(window, { registry: { list: async () => terminals, onEvent: next => { listener = next; return () => { listener = undefined } } }, home: path.join(scratch, 'home'),
    chinese: () => language === 'zh-CN', claudeConfigDir: path.join(scratch, 'no-claude-config'), workspaces: async () => [] })
  const ready = `!!document.querySelector('[data-companion-ready="true"]')`
  await window.loadFile(path.join(root, 'out/renderer/index.html'))
  window.webContents.debugger.attach('1.3')
  await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
  await wait(ready, 'assistant', 30000)
  await js('window.electronAPI.companion.addWorkspace()')
  await js(`localStorage.setItem('dailyworkmate.companion.workSessions.v2', JSON.stringify({ open: [{ id: 'qa-work', workspaceId: 'qa-folder', groupId: '', accessScope: 'group', relativePath: '', model: 'qa-model', sessionId: 'v2:s0123456789abcdef:qa', createdAt: 1, usedAt: Date.now() }], activeId: 'qa-work', recent: [], model: 'qa-model' }))`)
  window.webContents.reload(); await sleep(300); await wait(ready, 'assistant after reload', 30000)

  await openFromBoard(one)
  await wait(`${front(one)} && ${typing(one)}`, 'T1 shown from Chat, with the caret in it')
  await wait(marked(`[data-terminal-id="${one}"]`), 'T1 marked'); await wait(`!${marked(`[data-terminal-id="${one}"]`)}`, 'the mark goes by itself', 4000)
  pass('from Chat, Open shows the terminal, marks it for a moment and puts the caret in it')

  await openFromBoard(one)
  await wait(marked(`[data-terminal-id="${one}"]`), 'the terminal in front is marked'); await screenshot('1-in-front')
  await wait(typing(one), 'the caret moves into the terminal in front')
  pass('Open on the terminal already in front marks it and puts the caret in it')

  await openFromBoard(two)
  await wait(`${front(two)} && ${typing(two)} && ${marked(`[data-terminal-id="${two}"]`)}`, 'T2 shown')
  await openFromBoard(beside)
  await wait(`${front(beside)} && ${typing(beside)} && ${marked(`[data-terminal-id="${beside}"]`)}`, 'the pane beside it'); await screenshot('2-split')
  pass('Open switches to another tab, and to the right pane of a split tab')

  // The program ends; its tab stays.
  await openFromBoard(one); await wait(`${front(one)} && ${typing(one)}`, 'T1 again')
  await manager.command('write', { id: two, data: 'exit\r' })
  for (const end = Date.now() + 15000; (await manager.command('state')).sessions.find(item => item.id === two).status === 'running';) { assert.ok(Date.now() < end, 'T2 ended'); await sleep(80) }
  terminals = terminals.map(item => item.id === two ? { ...item, status: 'exited' } : item); listener({ type: 'terminals', terminals })
  await click(`document.querySelector('.agent-board .header-popover-button')`)
  await wait(`${card(two)}?.textContent.includes(${JSON.stringify(text('agentBoard.closed'))})`, 'the card says the program ended')
  await screenshot('3-ended-card')
  await openFromBoard(two)
  await wait(`${front(two)} && ${marked(`[data-terminal-id="${two}"]`)}`, 'the ended terminal is shown')
  pass('Open works for a terminal whose program has ended: its tab, with its text, is shown')

  // A Work tab, from another view and when it is in front already.
  await click(view(1)); await click(`document.querySelector('[data-work-paused] button')`)
  await wait(`[...document.querySelectorAll('.work-sessions .companion-terminal-state')].length > 0 && !!document.querySelector('.work-sessions .xterm-helper-textarea')`, 'the Work tab runs')
  await click(view(0)); await openFromBoard(work)
  const inWork = `!!document.querySelector('.work-sessions:not([hidden])')?.contains(document.activeElement) && document.activeElement.classList.contains('xterm-helper-textarea')`
  await wait(`${view(1)}.getAttribute('aria-selected') === 'true' && ${inWork} && ${marked('[data-session-tab="qa-work"]')}`, 'the Work tab shown')
  await wait(`!${marked('[data-session-tab="qa-work"]')}`, 'the mark goes by itself', 4000)
  await openFromBoard(work)
  await wait(marked('[data-session-tab="qa-work"]'), 'the Work tab in front is marked'); await screenshot('4-work'); await wait(inWork, 'the caret moves into the Work terminal')
  pass('Open shows a Work tab, and marks it when it is in front already')

  assert.deepEqual(errors, [])
  console.log('AGENT BOARD OPEN CHECK PASSED (' + checks.length + ' groups)')
}).catch(async error => {
  console.error('AGENT BOARD OPEN CHECK FAILED:', error); console.error('Renderer errors:', errors); process.exitCode = 1
  if (window) { await screenshot('failure').catch(() => {}); console.error('State:', await js(`JSON.stringify({ active: document.activeElement?.outerHTML.slice(0, 160), selected: [...document.querySelectorAll('[role=tab][aria-selected=true]')].map(el => el.textContent), panes: [...document.querySelectorAll('[data-terminal-id]')].map(el => [el.dataset.terminalId.slice(0, 8), el.closest('.unified-terminal-view').className, el.hasAttribute('data-revealed')]) })`).catch(String)) }
}).finally(async () => {
  try { if (manager) { for (const session of (await manager.command('state')).sessions) await manager.command('close', { id: session.id }); await manager.detach() } } catch (error) { console.error('Cleanup:', error.message) }
  try { await board?.dispose() } catch {}
  console.log('QA artifacts: ' + scratch)
  web.closeAllConnections(); web.close(); app.exit(process.exitCode || 0)
})
setTimeout(() => { console.error('Timed out'); app.exit(1) }, 75000).unref()
