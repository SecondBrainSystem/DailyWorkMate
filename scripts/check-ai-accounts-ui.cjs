// AI accounts and tab order in the Terminal view: hidden Electron UI, the real terminal host, real shells and the real
// account store in a scratch home. `codex`, `claude` and `gemini` are stand-ins that print the account they were given.
const { app, BrowserWindow, ipcMain } = require('electron')
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const root = path.resolve(__dirname, '..')
const scratch = fs.mkdtempSync(path.join(root, 'tmp', 'ai-accounts-ui-')), home = path.join(scratch, 'home'), bin = path.join(scratch, 'bin'), workspace = path.join(scratch, 'project')
for (const folder of [bin, workspace, path.join(home, '.codex'), path.join(home, '.codex-side'), path.join(home, '.claude-profiles', 'work')]) fs.mkdirSync(folder, { recursive: true })
for (const file of [['.codex', 'auth.json'], ['.codex-side', 'auth.json'], ['.claude-profiles', 'work', '.credentials.json']]) fs.writeFileSync(path.join(home, ...file), '{}')
for (const [name, variable] of [['codex', 'CODEX_HOME'], ['claude', 'CLAUDE_CONFIG_DIR'], ['gemini', 'QA_NOTE']]) fs.writeFileSync(path.join(bin, name + '.cmd'), `@echo ${name.toUpperCase()}-STARTED [%${variable}%] %*\r\n`)
app.setPath('userData', path.join(scratch, 'profile')); app.disableHardwareAcceleration()
// Accounts of the person running this check stay out of it: another home, and stand-ins first on PATH.
const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') || 'PATH'
process.env[pathKey] = bin + path.delimiter + process.env[pathKey]
process.env.USERPROFILE = home; delete process.env.CODEX_HOME; delete process.env.CLAUDE_CONFIG_DIR
buildSync({ stdin: { contents: "export { TerminalClient } from './src/main/terminal/client.ts'; export { CliEnvironmentStore } from './src/main/agents/cliEnvironments.ts'", resolveDir: root }, outfile: path.join(scratch, 'main.cjs'), bundle: true, platform: 'node', format: 'cjs', packages: 'external' })
const { TerminalClient, CliEnvironmentStore } = require(path.join(scratch, 'main.cjs'))
let window, manager
const errors = [], sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const js = async code => { try { return await window.webContents.executeJavaScript(code, true) } catch (error) { throw new Error(error.message + '\nRenderer command: ' + code.slice(0, 200)) } }
const button = text => `[...document.querySelectorAll('button')].find(el => el.textContent.trim() === ${JSON.stringify(text)})`
async function until(check, label, timeout = 25000) { const end = Date.now() + timeout; for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) throw new Error('Timed out: ' + label); await sleep(80) } }
const wait = (code, label, timeout) => until(() => js(code), label, timeout)
async function click(code, label = 'clickable control') { await wait(`!!(${code}) && !(${code}).disabled`, label); await js(`(${code}).click()`); await sleep(120) }
async function fill(selector, value) { await js(`(() => { const el=document.querySelector(${JSON.stringify(selector)}), type=el.tagName==='TEXTAREA'?HTMLTextAreaElement:el.tagName==='SELECT'?HTMLSelectElement:HTMLInputElement; Object.getOwnPropertyDescriptor(type.prototype,'value').set.call(el,${JSON.stringify(value)}); el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true})) })()`) }
async function screenshot(name) { await sleep(250); fs.writeFileSync(path.join(scratch, name + '.png'), (await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG()) }
const mouse = (type, x, y, extra = {}) => window.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'mouse', ...extra })
const output = async id => (await manager.command('poll', { id, cursor: 0 })).data.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g, '')
const menu = `document.querySelector('[data-ai-accounts-button] .header-popover-button')`, row = name => `[...document.querySelectorAll('[data-ai-accounts-menu] li')].find(el => el.querySelector('.ai-account-name')?.textContent === ${JSON.stringify(name)})`
const tabIds = () => js(`[...document.querySelectorAll('.unified-terminal-tab')].map(el => el.dataset.sessionTab)`)
const center = index => js(`(() => { const r=document.querySelectorAll('.unified-terminal-tab [role=tab]')[${index}].getBoundingClientRect(); return { x: r.left+r.width/2, y: r.top+r.height/2 } })()`)

app.whenReady().then(async () => {
  const store = new CliEnvironmentStore(path.join(scratch, 'accounts.json'))
  window = new BrowserWindow({ show: false, width: 1360, height: 900, webPreferences: { offscreen: true, preload: path.join(root, 'tests/renderer/fixtures/companion-preload.cjs'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    additionalArguments: ['--unified-terminal', '--ai-accounts', '--companion-qa-port=9', '--companion-qa-workspace=' + workspace] } })
  window.webContents.on('console-message', (_event, level, message) => { if (level === 3 && !/ERR_|fetch/i.test(message)) errors.push(message) })
  manager = new TerminalClient({ home: path.join(scratch, 'terminal'), entry: path.join(root, 'out/main/terminalHost.js'), helper: path.join(root, 'scripts/companion-pty-host.cjs'), ptyModule: path.join(root, 'node_modules/node-pty'),
    context: async () => ({ workspaces: [], groups: [], persona: '', executable: '', accounts: await store.list() }) })
  for (const [name, operation] of Object.entries(manager.api(async () => workspace))) ipcMain.handle('qa:terminal:' + name, (_event, ...args) => operation(...args))
  const told = () => manager.synchronizeIfConnected()
  for (const [name, operation] of Object.entries({ list: () => store.list(), preview: (kind, variables) => store.preview(kind, variables), overview: () => store.overview(),
    save: async input => { const saved = await store.save(input); await told(); return saved }, remove: async id => { await store.remove(id); await told() } })) ipcMain.handle('qa:accounts:' + name, (_event, ...args) => operation(...args))
  await window.loadFile(path.join(root, 'out/renderer/index.html'))
  window.webContents.debugger.attach('1.3')
  await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
  await wait(`!!document.querySelector('[data-companion-ready="true"]')`, 'companion')

  // The page switch stays in the toolbar with the sidebar shown.
  assert.equal(await js(`!!document.querySelector('.app-sidebar') && getComputedStyle(document.querySelector('.app-sidebar')).display !== 'none'`), true)
  assert.deepEqual(await js(`[...document.querySelectorAll('.app-topbar .workspace-switch [role=tab]')].map(el => el.textContent.trim() + ':' + el.getAttribute('aria-selected'))`), ['Assistant:true', 'AI Chat:false'])
  await click(`document.querySelectorAll('.app-topbar .workspace-switch [role=tab]')[1]`)
  await wait(`location.hash === '#/chat' && document.querySelectorAll('.app-topbar .workspace-switch [role=tab]')[1].getAttribute('aria-selected') === 'true'`, 'AI Chat from the toolbar')
  await click(`document.querySelectorAll('.app-topbar .workspace-switch [role=tab]')[0]`)
  await wait(`location.hash === '#/' || location.hash === ''`, 'Assistant from the toolbar')

  await click(button('Terminal'))
  await wait(`!!document.querySelector('[aria-label="Shell"]')`, 'terminal form')
  await fill('[aria-label="Terminal working directory"]', workspace)
  // Folders of other accounts on this computer are offered, not added on their own.
  await click(menu, 'AI accounts button')
  await wait(`document.querySelectorAll('[data-accounts-found] li').length === 2`, 'accounts found on this computer')
  await screenshot('menu-found')
  assert.deepEqual(await store.list(), [])
  await click(`[...document.querySelectorAll('[data-accounts-found] button')].at(-1)`, 'add all')
  await wait(`!!(${row('side')}) && !!(${row('work')}) && !document.querySelector('[data-accounts-found]')`, 'added accounts')
  await wait(`${row('side')}.querySelector('small')?.textContent === 'Signed in'`, 'sign-in state')
  assert.deepEqual((await store.list()).map(item => [item.kind, item.name, item.variables[0].value]).sort(), [['claude', 'work', '$env:USERPROFILE\\.claude-profiles\\work'], ['codex', 'side', '$env:USERPROFILE\\.codex-side']])
  await screenshot('menu')

  // One click: a new terminal, the program started with the account.
  await click(`${row('side')}.querySelector('.ai-account-open')`)
  let state = await until(async () => { const next = await manager.command('state'); return next.sessions.length === 1 && next }, 'terminal opened')
  const first = state.activeId, side = path.join(home, '.codex-side')
  await until(async () => (await output(first)).includes(`CODEX-STARTED [${side}]`), 'codex started with the account', 40000)
  await wait(`document.querySelector('.unified-terminal-tab .terminal-account')?.textContent === 'side'`, 'account on the tab')
  assert.equal(state.sessions[0].directory, workspace)

  // The same terminal switches to another account and back to the usual one.
  await until(async () => (await manager.command('state')).sessions[0].info?.atPrompt, 'prompt')
  await wait(`document.querySelector('.unified-terminal-footer')?.textContent.includes('Running')`, 'running')
  await click(menu); await wait(`!!(${row('work')}) && ${row('work')}.querySelector('.ai-account-action').getAttribute('aria-disabled') !== 'true'`, 'switchable')
  await click(`${row('work')}.querySelector('.ai-account-action')`)
  await until(async () => (await output(first)).includes(`CLAUDE-STARTED [${path.join(home, '.claude-profiles', 'work')}]`), 'claude started in the same terminal')
  await wait(`document.querySelector('.unified-terminal-tab .terminal-account')?.textContent === 'work'`, 'new account on the tab')
  await until(async () => (await manager.command('state')).sessions[0].info?.atPrompt, 'prompt')
  await sleep(3200)
  await click(menu); await click(`document.querySelector('[data-account=default-claude] .ai-account-action')`)
  await until(async () => /CLAUDE-STARTED \[\]/.test(await output(first)), 'the usual account again')
  await wait(`!document.querySelector('.unified-terminal-tab .terminal-account')`, 'no mark for the usual account')

  // Managing: an account of another program with commands of its own.
  await click(menu); await click(`document.querySelector('[data-ai-accounts-menu] .ai-account-manage')`)
  await wait(`!!document.querySelector('[data-ai-accounts]')`, 'dialog'); await sleep(500); await screenshot('dialog')
  await click(`document.querySelector('[data-ai-accounts] .cli-env-add')`)
  await fill('[data-ai-accounts] .cli-env-head select', 'other'); await fill('[data-ai-accounts] .cli-env-head input', 'Gemini')
  assert.equal(await js(`document.querySelector('[data-save-account]').disabled`), true, 'nothing to save without a command')
  await fill('[data-ai-accounts] .cli-env-editor input[list]', 'gemini --qa'); await fill('[data-ai-accounts] .cli-env-editor textarea', '$env:QA_NOTE = "note"')
  await click(`document.querySelector('[data-save-account]')`); await wait(`!!document.querySelector('.cli-env-saved')`, 'saved'); await screenshot('dialog-other')
  await click(`[...document.querySelectorAll('[data-ai-accounts] button')].find(el => el.textContent.trim() === 'Close')`)
  await click(menu); await click(`${row('Gemini')}.querySelector('.ai-account-open')`)
  state = await until(async () => { const next = await manager.command('state'); return next.sessions.length === 2 && next }, 'second terminal')
  await until(async () => (await output(state.activeId)).includes('GEMINI-STARTED [note] --qa'), 'another program with its settings', 40000)
  // A shell with the account, without starting anything.
  await click(menu); await click(`${row('side')}.querySelectorAll('.ai-account-action')[1]`)
  state = await until(async () => { const next = await manager.command('state'); return next.sessions.length === 3 && next.sessions[2].info?.atPrompt && next }, 'third terminal', 40000)
  await sleep(600)
  assert.doesNotMatch(await output(state.activeId), /CODEX-STARTED/)
  assert.doesNotMatch(fs.readFileSync(path.join(scratch, 'terminal', 'sessions.json'), 'utf8'), /QA_NOTE|CODEX_HOME/)

  // Dragging a tab: the row reorders, the terminals stay the same elements, the shown one keeps the keyboard.
  const before = await tabIds(), shown = state.activeId
  assert.equal(before.length, 3)
  await wait(`document.activeElement?.closest('[data-terminal-id]')?.dataset.terminalId === ${JSON.stringify(shown)}`, 'terminal focused')
  await js(`window.__xterms = [...document.querySelectorAll('.unified-terminal-stack .xterm')]; void 0`)
  const from = await center(0), to = await center(2)
  await mouse('mousePressed', from.x, from.y)
  for (let step = 1; step <= 8; step++) await mouse('mouseMoved', from.x + (to.x + 30 - from.x) * step / 8, from.y)
  assert.equal(await js(`document.querySelectorAll('.session-tab-items.is-sorting .is-dragged').length`), 1)
  assert.equal(await js('getSelection().toString()'), '', 'dragging a tab selects no text')
  await screenshot('dragging')
  await mouse('mouseReleased', to.x + 30, from.y); await sleep(200)
  assert.deepEqual(await tabIds(), [before[1], before[2], before[0]])
  await until(async () => (await manager.command('state')).tabs.map(tab => tab.id).join() === [before[1], before[2], before[0]].join(), 'order saved by the host')
  assert.equal((await manager.command('state')).activeId, shown, 'dragging does not switch tabs')
  assert.equal(await js(`window.__xterms.every((el, index) => el === document.querySelectorAll('.unified-terminal-stack .xterm')[index])`), true, 'live terminals are not moved')
  assert.equal(await js(`!document.querySelector('.is-sorting, .is-dragged') && [...document.querySelectorAll('.unified-terminal-tab')].every(el => !el.style.transform)`), true)
  await wait(`document.activeElement?.closest('[data-terminal-id]')?.dataset.terminalId === ${JSON.stringify(shown)}`, 'keyboard back in the terminal')
  // Esc puts it back; a plain click still selects.
  const start = await center(0)
  await mouse('mousePressed', start.x, start.y); await mouse('mouseMoved', start.x + 60, start.y); await mouse('mouseMoved', start.x + 260, start.y)
  await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await mouse('mouseReleased', start.x + 260, start.y); await sleep(150)
  assert.deepEqual(await tabIds(), [before[1], before[2], before[0]], 'Esc cancels')
  const last = await center(2)
  await mouse('mousePressed', last.x, last.y); await mouse('mouseMoved', last.x + 2, last.y); await mouse('mouseReleased', last.x + 2, last.y)
  await wait(`document.querySelectorAll('.unified-terminal-tab')[2].classList.contains('is-active')`, 'a click with a small movement selects')
  // Keyboard: Ctrl+Shift+arrow on a tab.
  await js(`document.querySelectorAll('.unified-terminal-tab [role=tab]')[2].focus(); document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',ctrlKey:true,shiftKey:true,bubbles:true,cancelable:true}))`)
  await sleep(150)
  assert.deepEqual(await tabIds(), [before[1], before[0], before[2]])
  assert.equal(await js(`document.activeElement === document.querySelectorAll('.unified-terminal-tab [role=tab]')[1]`), true, 'focus follows the moved tab')

  await js('document.documentElement.classList.add("dark");document.documentElement.dataset.theme="dark"')
  await click(menu); await sleep(400); await screenshot('menu-dark')
  await window.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: 620, height: 820, deviceScaleFactor: 1, mobile: false }); await sleep(300)
  assert.equal(await js(`(() => { const r=document.querySelector('.ai-accounts-panel').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth + 1 })()`), true, 'the menu fits a narrow window')
  assert.equal(await js(`document.querySelector('.unified-terminal-tabs').offsetHeight < 60`), true, 'the tab bar stays one row in a narrow window')
  await screenshot('menu-narrow')
  assert.deepEqual(errors, [])
  console.log('PASS AI accounts and tab order; screenshots in ' + scratch)
}).then(() => finish(0), async error => { console.error(error); try { console.error('Page:', (await js('document.querySelector(".unified-terminal")?.innerText || ""')).slice(0, 1500)); await screenshot('failure'); console.error(scratch) } catch { /* no window */ } await finish(1) })
app.on('window-all-closed', () => { /* finish() decides the exit code */ })
async function finish(code) { window?.destroy(); try { await manager?.detach() } catch (error) { console.error('Detach:', error.message); code = 1 } app.exit(code) }
