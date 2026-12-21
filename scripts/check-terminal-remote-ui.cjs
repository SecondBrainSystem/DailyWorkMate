// Servers, files, forwards, snippets, search and appearance of the Terminal panel, against a real SSH server on loopback
// and a real terminal host, with an isolated profile. Run with Electron after a build; --out=<folder> picks another build.
const { app, BrowserWindow, ipcMain } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const assert = require('node:assert/strict')
const { pathToFileURL } = require('node:url')
const { buildSync } = require('esbuild')
const root = path.resolve(__dirname, '..')
const argument = process.argv.find(item => item.startsWith('--out='))
const out = path.resolve(root, argument ? argument.slice(6) : 'out')
fs.mkdirSync(path.join(root, 'tmp'), { recursive: true })
const scratch = fs.mkdtempSync(path.join(root, 'tmp', 'terminal-remote-ui-')), workspace = path.join(scratch, 'workspace')
fs.mkdirSync(workspace)
app.setPath('userData', path.join(scratch, 'profile')); app.disableHardwareAcceleration()
buildSync({ stdin: { contents: "export { TerminalClient } from './src/main/terminal/client.ts'; export { createSshStore, registerSshHandlers } from './src/main/ssh/ipc.ts';", resolveDir: root }, outfile: path.join(scratch, 'main.cjs'), bundle: true, platform: 'node', format: 'cjs', packages: 'external', external: ['electron'] })
const { TerminalClient, createSshStore, registerSshHandlers } = require(path.join(scratch, 'main.cjs'))

let window, manager, ssh
const errors = [], cleanups = [], checks = []
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const js = async code => { try { return await window.webContents.executeJavaScript(code, true) } catch (error) { throw new Error(error.message + '\nRenderer command: ' + code.slice(0, 200)) } }
const button = text => `[...document.querySelectorAll('button')].find(el => el.textContent.trim() === ${JSON.stringify(text)})`
const labelled = name => `document.querySelector('[aria-label=${JSON.stringify(name)}]')`
async function wait(code, label, timeout = 15000) { const end = Date.now() + timeout; while (!(await js(code))) { if (Date.now() > end) throw new Error('Timed out: ' + label); await sleep(60) } }
async function click(code) { await wait(`!!(${code}) && !(${code}).disabled`, 'clickable: ' + code.slice(0, 140)); await js(`(${code}).click()`); await sleep(60) }
async function type(code, value) { await wait(`!!(${code})`, 'field: ' + code.slice(0, 140)); await js(`(() => { const el = ${code}; el.focus(); const type = el.tagName === 'SELECT' ? HTMLSelectElement : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement : HTMLInputElement; Object.getOwnPropertyDescriptor(type.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })) })()`); await sleep(40) }
async function key(keyCode, modifiers = []) { window.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers }); if (keyCode.length === 1 && !modifiers.length) window.webContents.sendInputEvent({ type: 'char', keyCode }); window.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers }); await sleep(60) }
const submit = field => js(`(${field}).form.requestSubmit()`)
async function screenshot(name) { await sleep(250); fs.writeFileSync(path.join(scratch, name + '.png'), (await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG()) }
const state = () => manager.command('state')
const visibleText = `(document.querySelector('.unified-terminal-view:not(.is-inactive) .xterm-rows')?.textContent || '')`
const sideText = `(document.querySelector('.terminal-side')?.textContent || '')`
const done = text => { checks.push(text); console.log('ok  ' + text) }

const web = http.createServer((req, res) => { res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Headers', '*'); if (req.method === 'OPTIONS') { res.writeHead(204).end(); return } res.end(req.url === '/v1/models' ? JSON.stringify({ data: [{ id: 'qa-model' }] }) : 'FORWARDED') })
app.whenReady().then(async () => {
  await new Promise(resolve => web.listen(0, '127.0.0.1', resolve))
  const { startServer } = await import(pathToFileURL(path.join(root, 'tests/ssh/fixtures/server.mjs')).href)
  const server = await startServer({ after: work => cleanups.push(work) })
  fs.mkdirSync(path.join(server.root, 'home/qa/project'), { recursive: true })
  fs.writeFileSync(path.join(server.root, 'home/qa/project/notes.txt'), 'first line\r\nsecond line\r\n')
  fs.writeFileSync(path.join(server.root, 'home/qa/readme.md'), '# demo\n')

  window = new BrowserWindow({ show: false, width: 1360, height: 900, webPreferences: { offscreen: true, preload: path.join(root, 'tests/renderer/fixtures/companion-preload.cjs'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    additionalArguments: ['--unified-terminal', '--terminal-ssh', '--companion-qa-port=' + web.address().port, '--companion-qa-workspace=' + workspace] } })
  window.webContents.on('console-message', (_event, level, text) => { if (level === 3) errors.push(text) })
  const store = createSshStore(path.join(scratch, 'home'))
  manager = new TerminalClient({ home: path.join(scratch, 'terminal'), entry: path.join(out, 'main/terminalHost.js'), helper: path.join(root, 'scripts/companion-pty-host.cjs'), ptyModule: path.join(root, 'node_modules/node-pty'),
    context: async () => ({ workspaces: [], groups: [], persona: '', executable: '', sshHosts: await ssh.contextHosts() }), onEvent: event => { if (event.type === 'ssh') void ssh.hostEvent(event.event) } })
  ssh = registerSshHandlers(window, manager, store)
  for (const [name, operation] of Object.entries(manager.api(async () => workspace))) ipcMain.handle('qa:terminal:' + name, (_event, ...args) => operation(...args))
  await window.loadFile(path.join(out, 'renderer/index.html'))
  window.webContents.debugger.attach('1.3')
  await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
  await wait(`!!document.querySelector('[data-companion-ready="true"]')`, 'companion', 30000)
  await click(button('Terminal'))
  await wait(`!!${labelled('Shell')} && !${button('Open terminal')}.disabled`, 'terminal form')

  // Connect to an address that is not saved yet: the host key and the password are asked for once.
  await click(labelled('Servers, files and snippets'))
  await screenshot('1-empty')
  await type(labelled('Search, or type user@address'), `qa@127.0.0.1:${server.port}`)
  await submit(labelled('Search, or type user@address'))
  await wait(`/First connection to this server/.test(document.querySelector('[role=dialog][data-state=open]')?.textContent || '')`, 'host key question')
  assert.match(await js(`document.querySelector('.ssh-fingerprints').textContent`), /SHA256:/)
  await screenshot('2-host-key')
  await click(button('Trust and connect'))
  await wait(`!!document.querySelector('[role=dialog][data-state=open] input[type=password]')`, 'password question')
  await type(`document.querySelector('[role=dialog][data-state=open] input[type=password]')`, 'wrong')
  await click(button('Continue'))
  await wait(`/not accepted/.test(document.querySelector('[role=dialog][data-state=open]')?.textContent || '')`, 'a wrong password is asked for again')
  await type(`document.querySelector('[role=dialog][data-state=open] input[type=password]')`, server.password)
  if (store.canStoreSecrets()) await click(`document.querySelector('[role=dialog][data-state=open] input[type=checkbox]')`)
  await screenshot('3-password')
  await click(button('Continue'))
  await wait(`!document.querySelector('[role=dialog][data-state=open]')`, 'dialogs closed')
  for (const end = Date.now() + 10000; (await state()).sessions[0]?.status !== 'running';) { assert.ok(Date.now() < end, 'remote terminal runs: ' + JSON.stringify((await state()).sessions[0])); await sleep(80) }
  const remote = (await state()).sessions[0]
  assert.equal(remote.kind, 'ssh')
  await wait(`document.querySelector('.unified-terminal-tab .terminal-kind')?.textContent === 'SSH' && /connected/.test(${sideText})`, 'tab and list show the connection')
  done('typing an address connects, asks for the host key and the password, and opens a terminal')
  if (store.canStoreSecrets()) {
    for (const end = Date.now() + 5000; !(await ssh.hosts())[0].savedPassword;) { assert.ok(Date.now() < end, 'password saved'); await sleep(50) }
    const saved = fs.readdirSync(path.join(scratch, 'home/data/ssh')).map(file => fs.readFileSync(path.join(scratch, 'home/data/ssh', file), 'utf8')).join('\n')
    assert.ok(!saved.includes(server.password), 'the password is not readable on disk')
    done('a remembered password is stored encrypted')
  }

  // Files: browse, edit with Windows line ends kept, create, rename, delete.
  await click(`document.querySelector('#terminal-side-tab-files')`)
  await type(labelled('Remote path'), '/home/qa'); await submit(labelled('Remote path'))
  await wait(`/project/.test(${sideText}) && /readme\\.md/.test(${sideText})`, 'remote listing')
  await screenshot('4-files')
  await click(`[...document.querySelectorAll('.terminal-side-item')].find(el => el.textContent.includes('project'))`)
  await click(`[...document.querySelectorAll('.terminal-side-item')].find(el => el.textContent.includes('notes.txt'))`)
  await type(`document.querySelector('.ssh-editor')`, 'first line\nchanged line\n')
  await screenshot('5-editor')
  await click(button('Save')); await wait(`/Saved/.test(document.querySelector('[role=dialog][data-state=open]').textContent)`, 'saved')
  assert.equal(fs.readFileSync(path.join(server.root, 'home/qa/project/notes.txt'), 'utf8'), 'first line\r\nchanged line\r\n')
  await click(button('Close'))
  await click(labelled('New folder')); await type(`document.querySelector('.terminal-side-inline input')`, 'logs'); await submit(`document.querySelector('.terminal-side-inline input')`)
  await click(labelled('Select logs')); await click(button('Rename')); await type(`document.querySelector('.terminal-side-inline input')`, 'archive'); await submit(`document.querySelector('.terminal-side-inline input')`)
  await wait(`!!${labelled('Select archive')}`, 'renamed')
  await click(labelled('Select archive')); await click(labelled('Delete selection')); await screenshot('6-delete'); await click(button('Confirm'))
  await wait(`!${labelled('Select archive')}`, 'deleted'); assert.deepEqual(fs.readdirSync(path.join(server.root, 'home/qa/project')), ['notes.txt'])
  done('remote files can be browsed, edited, created, renamed and deleted')

  // Forward a local port to a web page "on the server".
  await click(`document.querySelector('#terminal-side-tab-forwards')`); await click(button('Add forward'))
  const local = await new Promise(resolve => { const probe = http.createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)) }) })
  await type(`document.querySelectorAll('.terminal-side-card input[type=number]')[0]`, String(local)); await type(`document.querySelectorAll('.terminal-side-card input[type=number]')[1]`, String(web.address().port))
  await submit(`document.querySelector('.terminal-side-card input')`)
  await wait(`!!document.querySelector('.terminal-side-list .ssh-dot.is-connected')`, 'forward active')
  assert.equal(await (await fetch(`http://127.0.0.1:${local}/`)).text(), 'FORWARDED')
  await screenshot('7-forwards'); await click(labelled('Stop forward')); await wait(`!!${labelled('Start forward')}`, 'stopped')
  await assert.rejects(fetch(`http://127.0.0.1:${local}/`))
  done('a port forward carries traffic and stops')

  await click(`document.querySelector('#terminal-side-tab-monitor')`)
  await wait(`!!document.querySelector('.terminal-meter') || !!document.querySelector('.terminal-side-error')`, 'server status', 20000)
  await screenshot('8-monitor'); done('server status answers: ' + (await js(`!!document.querySelector('.terminal-meter')`) ? 'values' : 'error shown'))

  // ssh_config: a jump host imported in the same go is linked, a missing one is named.
  const config = path.join(scratch, 'ssh_config'), candidates = store.importCandidates.bind(store)
  fs.writeFileSync(config, 'Host inner\n  HostName inner.lan\n  ProxyJump gate\nHost lost\n  HostName lost.lan\n  ProxyJump ops@nowhere.example.com\nHost gate\n  HostName gate.example.com\n')
  store.importCandidates = () => candidates(config)
  await click(`document.querySelector('#terminal-side-tab-servers')`); await click(labelled('Import from ~/.ssh/config'))
  await wait(`/inner\\.lan · through gate\\.example\\.com/.test(${sideText})`, 'the list says what a server connects through'); await screenshot('9-import')
  await click(button('Import 3 servers')); await wait(`/not saved yet.*lost → ops@nowhere\\.example\\.com/.test(document.querySelector('.terminal-side-error')?.textContent || '')`, 'the missing jump host is named'); await screenshot('9-imported')
  const imported = await ssh.hosts(), named = name => imported.find(item => item.name === name)
  assert.deepEqual([named('inner').jumpId, named('lost').jumpId], [named('gate').id, ''])
  for (const name of ['inner', 'lost', 'gate']) await js(`window.electronAPI.ssh.removeHost(${JSON.stringify(named(name).id)})`)
  done('servers from ssh_config are imported with their jump hosts')

  // A local shell from the quick menu, then snippets, history and search in it.
  await js(`document.querySelector('.unified-terminal-view:not(.is-inactive) textarea').focus()`)
  await key('P', ['control', 'shift']); await wait(`!!document.querySelector('.quick-menu-panel input')`, 'quick menu')
  await screenshot('9-quick')
  const shell = process.platform === 'win32' ? 'cmd' : 'bash'
  await type(`document.querySelector('.quick-menu-panel input')`, shell); await key('Return')
  for (const end = Date.now() + 15000; (await state()).sessions.length < 2 || (await state()).sessions[1].status !== 'running';) { assert.ok(Date.now() < end, 'second terminal'); await sleep(80) }
  // Typed before the first prompt, a command is not recorded.
  await wait(`document.querySelectorAll('.unified-terminal-tab')[1]?.classList.contains('is-active') && /[>$]\\s*$/.test(${visibleText}.trimEnd())`, 'local prompt'); await sleep(150)
  await click(`document.querySelector('#terminal-side-tab-snippets')`); await click(labelled('New snippet'))
  await type(`document.querySelector('.terminal-side-card textarea')`, 'echo SNIPPET_OK error 10.0.0.1'); await submit(`document.querySelector('.terminal-side-card textarea')`)
  await click(`[...document.querySelectorAll('.terminal-side-item')].find(el => el.textContent.includes('SNIPPET_OK'))`)
  await wait(`(${visibleText}.match(/SNIPPET_OK/g) || []).length >= 2`, 'snippet ran')
  await click(`document.querySelector('#terminal-side-tab-history')`)
  await wait(`/echo SNIPPET_OK/.test(${sideText})`, 'the command was recorded')
  await screenshot('10-history')
  await key('F', ['control', 'shift']); await type(`document.querySelector('.terminal-search input')`, 'SNIPPET_OK')
  await wait(`/^\\d+\\/\\d+$/.test(document.querySelector('.terminal-search small').textContent)`, 'search counts results')
  await screenshot('11-search'); await key('Escape'); await wait(`!document.querySelector('.terminal-search')`, 'search closed')
  done('quick menu, snippets, command history and search work in a local shell')

  // Appearance applies live, to the panel as well.
  await click(labelled('Terminal options')); await type(labelled('Colours'), 'solarized-light'); await click(labelled('Larger text'))
  await wait(`getComputedStyle(document.querySelector('.unified-terminal')).backgroundColor === 'rgb(253, 246, 227)'`, 'light scheme')
  assert.equal(await js(`JSON.parse(localStorage.getItem('dailyworkmate.terminal.appearance')).fontSize`), 15)
  await screenshot('12-light-scheme'); await type(labelled('Colours'), 'default'); await click(button('Reset')); await click(labelled('Terminal options'))
  // Narrow windows lay the panel over the terminals.
  await js('document.documentElement.classList.add("dark");document.documentElement.dataset.theme="dark"'); await screenshot('13-dark')
  window.setSize(560, 900); await sleep(300); await screenshot('14-narrow')
  assert.equal(await js('document.documentElement.scrollWidth > innerWidth + 1'), false, 'no horizontal overflow')
  window.setSize(1360, 900); done('colours and font size apply live; narrow windows do not overflow')

  // Broadcast: split, switch it on in the terminal options (it has no button of its own), then type once.
  await click(labelled('Split right')); await wait(`document.querySelectorAll('.unified-terminal-view:not(.is-inactive) .terminal-pane').length === 2`, 'split')
  await wait(`[...document.querySelectorAll('.unified-terminal-view:not(.is-inactive) .xterm-rows')].every(el => /[>$]/.test(el.textContent))`, 'both prompts')
  const optionsButton = `document.querySelector('.companion-chat-header [data-terminal-options] > button')`
  assert.equal(await js(`!!document.querySelector('.unified-terminal-tabs [aria-label="Broadcast input"]')`), false, 'broadcast is not a tab bar button')
  await click(optionsButton); await click(labelled('Broadcast input')); await wait(`${labelled('Broadcast input')}.checked`, 'broadcast switched on')
  // A scripted click does not move the focus as a real one does; Escape must reach the panel, not the shell.
  await js(`${labelled('Broadcast input')}.focus()`)
  await key('Escape'); await wait(`${optionsButton}.getAttribute('aria-expanded') === 'false'`, 'options closed', 3000)
  await wait(`document.querySelectorAll('.unified-terminal-view:not(.is-inactive) .terminal-broadcast').length === 2`, 'both panes say that input is broadcast')
  await js(`document.querySelector('.unified-terminal-view:not(.is-inactive) .xterm-helper-textarea').focus()`); await sleep(200)
  for (const letter of 'echo both') await key(letter === ' ' ? 'Space' : letter)
  await wait(`[...document.querySelectorAll('.unified-terminal-view:not(.is-inactive) .xterm-rows')].every(el => /echo.?both/.test(el.textContent))`, 'typed in both panes')
  await screenshot('15-broadcast')
  await click(`document.querySelector('.unified-terminal-view:not(.is-inactive) .terminal-broadcast')`)
  await wait(`!document.querySelector('.terminal-broadcast')`, 'a click on the footer mark stops broadcasting')
  done('broadcast is a terminal option, types into every pane of the tab and stops from the footer')

  assert.deepEqual(errors.filter(text => !/Autofill/.test(text)), [])
  console.log('PASS: ' + checks.length + ' groups of checks')
}).catch(async error => { console.error(error); if (window) await screenshot('failure').catch(() => {}); console.error('Renderer errors:', errors); process.exitCode = 1 }).finally(async () => {
  if (manager) { try { for (const session of (await state()).sessions) await manager.command('close', { id: session.id }); await manager.detach() } catch (error) { console.error('[QA] Close terminals:', error.message) } }
  for (const cleanup of cleanups) await cleanup().catch(() => {})
  window?.destroy(); web.closeAllConnections(); web.close(); console.log('QA artifacts: ' + scratch); app.exit(process.exitCode || 0)
})
setTimeout(() => { console.error('Timed out'); app.exit(1) }, 110000).unref()
