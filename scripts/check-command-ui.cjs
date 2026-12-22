// Remote workspaces and commander tabs in Work: the real storage, handlers, orchestrator, terminal host and a real SSH server on
// loopback; only the agents are scripted. Run with Electron after a build; --out=<folder> picks another build, --zh the language.
const { app, BrowserWindow, ipcMain } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { pathToFileURL } = require('node:url')
const { build } = require('esbuild')
const root = path.resolve(__dirname, '..')
const argument = process.argv.find(item => item.startsWith('--out='))
const out = path.resolve(root, argument ? argument.slice(6) : 'out')
const language = process.argv.includes('--zh') ? 'zh-CN' : 'en-US'
const strings = JSON.parse(fs.readFileSync(path.join(root, 'src/renderer/src/i18n/locales', language + '.json'), 'utf8'))
const text = (key, values = {}) => key.split('.').reduce((value, part) => value[part], strings).replace(/\{\{(\w+)\}\}/g, (_, name) => values[name])
fs.mkdirSync(path.join(root, 'tmp'), { recursive: true })
const scratch = fs.mkdtempSync(path.join(root, 'tmp', 'command-ui-'))
app.setPath('userData', path.join(scratch, 'profile')); app.disableHardwareAcceleration()
process.env.DAILYWORKMATE_COMPANION_HOME = path.join(scratch, 'home')

let window, manager, ssh
const errors = [], cleanups = [], checks = []
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const js = async code => { try { return await window.webContents.executeJavaScript(code, true) } catch (error) { throw new Error(error.message + '\nRenderer command: ' + code.slice(0, 200)) } }
const dialog = `document.querySelector('[role=dialog][data-state=open]')`
const button = (name, within = 'document') => `[...(${within}?.querySelectorAll('button') || [])].find(el => el.textContent.trim() === ${JSON.stringify(name)})`
const labelled = name => `document.querySelector('[aria-label=${JSON.stringify(name)}]')`
// A commander's tab: Work → New session → Commander task.
const workTab = `[...document.querySelectorAll('.companion-tabs [role=tab]')].find(el => el.title.startsWith(${JSON.stringify(text('companion.agent'))}))`
async function openCommander() {
  await click(workTab)
  await click(labelled(text('companion.newWorkSession')))
  await click(`[...(${dialog}?.querySelectorAll('[role=radio]') || [])].find(el => el.textContent.includes(${JSON.stringify(text('companion.work.kindCommand'))}))`)
  await click(button(text('companion.work.openCommand'), dialog))
}
const task = title => `[...document.querySelectorAll('.command-task')].find(el => el.textContent.includes(${JSON.stringify(title)}))`
async function wait(code, label, timeout = 15000) { const end = Date.now() + timeout; while (!(await js(code))) { if (Date.now() > end) throw new Error('Timed out: ' + label); await sleep(60) } }
async function click(code) { await wait(`!!(${code}) && !(${code}).disabled`, 'clickable: ' + code.slice(0, 160)); await js(`(${code}).click()`); await sleep(60) }
async function type(code, value) { await wait(`!!(${code})`, 'field: ' + code.slice(0, 140)); await js(`(() => { const el = ${code}; el.focus(); const type = el.tagName === 'SELECT' ? HTMLSelectElement : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement : HTMLInputElement; Object.getOwnPropertyDescriptor(type.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })) })()`); await sleep(40) }
async function screenshot(name) { await sleep(300); fs.writeFileSync(path.join(scratch, name + '.png'), (await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG()) }
const done = message => { checks.push(message); console.log('ok  ' + message) }

// A stand-in for an interactive Codex: it writes a conversation log as Codex does, works until the check lets it go,
// then stays open and answers what is typed into its terminal. Started through DAILYWORKMATE_CODEX_PATH.
const FAKE_CODEX = `const fs = require('fs'), path = require('path'), crypto = require('crypto')
const prompt = process.argv[process.argv.length - 1], cwd = process.cwd(), id = crypto.randomUUID(), now = new Date(), two = v => String(v).padStart(2, '0')
const day = path.join(process.env.CODEX_HOME, 'sessions', String(now.getFullYear()), two(now.getMonth() + 1), two(now.getDate()))
fs.mkdirSync(day, { recursive: true })
const file = path.join(day, 'rollout-' + now.getFullYear() + '-' + two(now.getMonth() + 1) + '-' + two(now.getDate()) + 'T' + two(now.getHours()) + '-' + two(now.getMinutes()) + '-' + two(now.getSeconds()) + '-' + id + '.jsonl')
const log = item => fs.appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), ...item }) + '\\n')
const event = payload => log({ type: 'event_msg', payload })
log({ type: 'session_meta', payload: { id, cwd, source: 'cli' } }); event({ type: 'task_started', turn_id: 't1' }); event({ type: 'user_message', message: prompt })
process.stdout.write('\\x1b[1mCodex QA\\x1b[0m in ' + path.basename(cwd) + '\\r\\n> ' + prompt.split('\\n').find(line => line.startsWith('Task:'))?.slice(0, 60) + '\\r\\nRunning node --test\\r\\n')
const timer = setInterval(() => {
  if (!fs.existsSync(process.env.QA_CODEX_RELEASE)) return
  clearInterval(timer)
  fs.writeFileSync(path.join(cwd, 'server.js'), 'const routes = {\\n  "GET /health": health,\\n  "POST /login": login,\\n}\\n'); fs.writeFileSync(path.join(cwd, 'login.test.js'), 'test("login", () => {})\\n')
  log({ type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Added the endpoint and a test. All tests pass.' }] } }); event({ type: 'task_complete' })
  process.stdout.write('Added the endpoint and a test. All tests pass.\\r\\n> ')
}, 100)
let line = ''
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.on('data', data => { for (const char of data.toString()) { if (char === '\\r') { process.stdout.write('\\r\\nYou typed: ' + line + '\\r\\n> '); line = '' } else { line += char; process.stdout.write(char) } } })
`
fs.writeFileSync(path.join(scratch, 'codex.js'), FAKE_CODEX)
Object.assign(process.env, { DAILYWORKMATE_CODEX_PATH: path.join(scratch, 'codex.js'), CODEX_HOME: path.join(scratch, 'codex-home'), QA_CODEX_RELEASE: path.join(scratch, 'codex-release') })

// The agents: what each one does is decided by the prompt alone.
let failures = 0, release
const hold = new Promise(resolve => { release = () => { resolve(); fs.writeFileSync(process.env.QA_CODEX_RELEASE, '') } })
const runner = (kind, play) => class { constructor() { this.kind = kind } async program() { return { kind, available: true, path: kind } } async run(turn) {
  const sessionId = turn.sessionId || kind + '-' + Math.random().toString(16).slice(2)
  turn.onEvent({ type: 'session', id: sessionId })
  let calls = 0
  const tool = async (name, args = {}) => {
    const id = sessionId + turn.prompt.length + '-' + ++calls, title = args.path || args.title || args.command || args.task_id || ''
    turn.onEvent({ type: 'tool', id, name, title, status: 'running' }); await sleep(30)
    try { const result = await turn.tools.find(item => item.name === name).run(args, turn.signal); turn.onEvent({ type: 'tool', id, name, title, status: 'completed' }); return result }
    catch (error) { turn.onEvent({ type: 'tool', id, name, title, status: 'error' }); throw error }
  }
  const reply = await play({ ...turn, tool })
  turn.onEvent({ type: 'text', text: reply })
  return { sessionId, text: reply, error: '', usage: { input: 5200, output: 840, cached: 0 } }
} }
globalThis.qaRunners = {
  ClaudeRunner: runner('claude', async ({ prompt, tool }) => {
    if (/Add a sign-in/.test(prompt)) {
      await tool('submit_plan', { summary: 'The backend comes first, because the page needs its **endpoint**.\n\n1. `api`: endpoint and tests\n2. `web`: sign-in page\n3. `deploy`: server configuration', tasks: [
        { key: 'api', title: 'Add the sign-in endpoint', worker: 'codex', project: 'api', instructions: 'Add `POST /login` to server.js and cover it with a test.', isolation: 'worktree' },
        { key: 'web', title: 'Connect the sign-in page', worker: 'local-model', project: 'web', instructions: 'Call the endpoint from the page.', depends_on: ['api'] },
        { key: 'deploy', title: 'Allow the route on the server', worker: 'local-model', project: 'deploy', instructions: 'Add the route to nginx.conf.' }] })
      return 'The work is split into three tasks. The page waits for the endpoint; the server configuration can go on beside it.'
    }
    if (/failed/.test(prompt)) { await tool('send_to_task', { task_id: 't2', message: 'The port is 8080. Try again.' }); return 'The page task missed the port. I told its agent which one to use.' }
    if (/t2[^\n]*done/.test(prompt)) { await tool('apply_task', { task_id: 't1' }); await tool('finish_run', { report: 'Sign-in works end to end:\n\n- `POST /login` in the backend, with a test\n- the page calls it on port 8080\n- the server lets the route through' }); return 'Everything is in place.' }
    return 'Noted.'
  }),
  CodexRunner: runner('codex', async ({ directory, onEvent }) => {
    onEvent({ type: 'tool', id: 'c1', name: 'command', title: 'node --test', status: 'running' }); await hold
    fs.writeFileSync(path.join(directory, 'server.js'), 'const routes = {\n  "GET /health": health,\n  "POST /login": login,\n}\n'); fs.writeFileSync(path.join(directory, 'login.test.js'), 'test("login", () => {})\n')
    onEvent({ type: 'tool', id: 'c1', name: 'command', title: 'node --test', status: 'completed' })
    return 'Added the endpoint and a test. All tests pass.'
  }),
  BuiltinRunner: runner('builtin', async ({ prompt, tool }) => {
    if (/Task: Allow the route/.test(prompt)) { await tool('read_file', { path: 'nginx.conf' }); await tool('edit_file', { path: 'nginx.conf', old_text: 'location / {', new_text: 'location /login { proxy_pass http://127.0.0.1:8080; }\nlocation / {' }); return 'The route is allowed.' }
    await tool('read_file', { path: 'page.html' })
    if (!failures++) throw new Error('The port of the backend is not known')
    await tool('write_file', { path: 'page.html', content: '<form action="http://127.0.0.1:8080/login">\n' })
    return 'The page posts to the endpoint on port 8080.'
  }),
}

const web = http.createServer((req, res) => { res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Headers', '*'); if (req.method === 'OPTIONS') { res.writeHead(204).end(); return } res.setHeader('Content-Type', 'application/json'); res.end(req.url === '/v1/models' ? JSON.stringify({ data: [{ id: 'qa-model' }] }) : '{}') })
app.whenReady().then(async () => {
  const stubs = { './claudeRunner': 'ClaudeRunner', './codexRunner': 'CodexRunner', './builtinRunner': 'BuiltinRunner', '../inference/bridge': 'internalInferenceBridge', '../inference/modelConnection': 'resolveModelConnection' }
  await build({ stdin: { contents: "export { TerminalClient } from './src/main/terminal/client.ts'; export { createSshStore, registerSshHandlers } from './src/main/ssh/ipc.ts'; export { CompanionStorage } from './src/main/companion/storage.ts'; export { registerOrchestrationHandlers } from './src/main/agents/ipc.ts'; export { listRemoteWorkspace, readRemoteWorkspace } from './src/main/companion/remoteWorkspaces.ts'; export { AgentTerminals } from './src/main/agents/agentTerminals.ts'; export { terminalSpawner } from './src/main/companion/terminalProcess.ts'; export { registerAgentBoardHandlers } from './src/main/agentBoard/ipc.ts';", resolveDir: root },
    outfile: path.join(scratch, 'main.cjs'), bundle: true, platform: 'node', format: 'cjs', packages: 'external', logLevel: 'error', plugins: [{ name: 'agents', setup(builder) {
      builder.onResolve({ filter: /Runner$|inference\// }, ({ path: request }) => stubs[request] ? { path: request, namespace: 'qa' } : undefined)
      builder.onLoad({ filter: /.*/, namespace: 'qa' }, ({ path: request }) => ({ contents: `module.exports = { ${stubs[request]}: globalThis.qaRunners.${stubs[request]} }` }))
    } }] })
  const main = require(path.join(scratch, 'main.cjs'))
  await new Promise(resolve => web.listen(0, '127.0.0.1', resolve))
  const { startServer } = await import(pathToFileURL(path.join(root, 'tests/ssh/fixtures/server.mjs')).href)
  const server = await startServer({ after: work => cleanups.push(work) })
  fs.mkdirSync(path.join(server.root, 'srv/deploy/conf.d'), { recursive: true }); fs.writeFileSync(path.join(server.root, 'srv/deploy/nginx.conf'), 'server {\nlocation / {\n}\n}\n')
  const folders = Object.fromEntries(['api', 'web'].map(name => [name, path.join(scratch, 'projects', name)]))
  for (const folder of Object.values(folders)) fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folders.api, 'server.js'), 'const routes = {\n  "GET /health": health,\n}\n'); fs.writeFileSync(path.join(folders.web, 'page.html'), '<form>\n')
  const git = (...args) => execFileSync('git', ['-c', 'user.name=qa', '-c', 'user.email=qa@localhost', '-c', 'core.autocrlf=false', ...args], { cwd: folders.api })
  git('init', '-q'); git('config', 'core.autocrlf', 'false'); git('add', '-A'); git('commit', '-qm', 'start')

  window = new BrowserWindow({ show: false, width: 1360, height: 900, webPreferences: { offscreen: true, preload: path.join(root, 'tests/renderer/fixtures/companion-preload.cjs'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    additionalArguments: ['--unified-terminal', '--terminal-ssh', '--command-ui', '--agent-board', '--companion-qa-language=' + language, '--companion-qa-port=' + web.address().port] } })
  window.webContents.on('console-message', (_event, level, message) => { if (level === 3) errors.push(message) })
  const storage = new main.CompanionStorage(), store = main.createSshStore(storage.home)
  manager = new main.TerminalClient({ home: path.join(scratch, 'terminal'), entry: path.join(out, 'main/terminalHost.js'), helper: path.join(root, 'scripts/companion-pty-host.cjs'), ptyModule: path.join(root, 'node_modules/node-pty'),
    context: async () => ({ workspaces: [], groups: [], persona: '', executable: '', sshHosts: await ssh.contextHosts() }), onEvent: event => { if (event.type === 'ssh') void ssh.hostEvent(event.event) } })
  assert.equal(storage.home, path.join(scratch, 'home'), 'an isolated home')
  ssh = main.registerSshHandlers(window, manager, store)
  for (const [name, operation] of Object.entries(manager.api(async () => null))) ipcMain.handle('qa:terminal:' + name, (_event, ...args) => operation(...args))
  const sshRun = (operation, args, timeout) => manager.ssh(operation, args, timeout)
  // Codex and Claude Code tasks on local folders run in real terminals; the Codex there is the stand-in above.
  const terminals = new main.AgentTerminals(() => main.terminalSpawner(path.join(root, 'scripts/companion-pty-host.cjs'), path.join(root, 'node_modules/node-pty')))
  const agents = main.registerOrchestrationHandlers(window, { home: storage.home, workspaces: () => storage.get(), hosts: () => store.list(), ssh: sshRun, terminals })
  cleanups.unshift(() => agents.close().then(() => terminals.closeAll()))
  // The agent board with the runs (no terminals of the Terminal tab here).
  const board = main.registerAgentBoardHandlers(window, { registry: { list: async () => [], onEvent: () => () => undefined }, runs: agents.runs, home: storage.home, chinese: () => language === 'zh-CN',
    claudeConfigDir: path.join(scratch, 'no-claude-config'), workspaces: async () => (await storage.get()).workspaces })
  cleanups.push(async () => board.dispose())
  const part = async () => { const { workspaces, remoteWorkspaces, groups } = await storage.get(); return { workspaces, remoteWorkspaces, groups } }
  const companion = {
    get: part, updateWorkspace: async (id, writable) => { await storage.updateWorkspace(id, writable); return part() }, saveWorkspaceGroup: async input => { await storage.saveWorkspaceGroup(input); return part() },
    addRemoteWorkspace: async input => { const found = await sshRun('describePath', [input.hostId, input.path]); await storage.addRemoteWorkspace(input, found.path); return part() },
    pollTerminal: async (id, cursor) => terminals.poll(id, cursor), writeTerminal: async (id, data) => terminals.write(id, data), resizeTerminal: async (id, cols, rows) => terminals.resize(id, cols, rows),
    listFiles: async (id, relativePath) => { const remote = await storage.remoteWorkspace(id); return remote ? main.listRemoteWorkspace(remote, relativePath, sshRun) : [] }, readFile: async (id, relativePath) => main.readRemoteWorkspace(await storage.remoteWorkspace(id), relativePath, sshRun),
  }
  for (const [name, operation] of Object.entries(companion)) ipcMain.handle('qa:companion:' + name, (_event, ...args) => operation(...args))
  await storage.importWorkspaces({ folders: Object.values(folders).map(folder => ({ path: folder, writable: true })), newGroupName: 'Shop' })

  await window.loadFile(path.join(out, 'renderer/index.html'))
  window.webContents.debugger.attach('1.3')
  await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
  await wait(`!!document.querySelector('[data-companion-ready="true"]')`, 'companion', 30000)
  await openCommander()
  await wait(`!!document.querySelector('#command-goal')`, 'form for the first run')
  assert.equal(await js(`document.querySelectorAll('.companion-tabs [role=tab]').length`), 3, 'no separate Command tab')
  assert.ok(await js(`!!document.querySelector('[data-command-tab] [aria-selected=true]')`), 'the form is a Work tab')

  // A folder on a server: add the server, browse, choose the access.
  await click(button(text('command.form.manage'))); await click(button(text('companion.remoteFolder.addButton'), dialog))
  await click(button(text('remote.host.add'), dialog))
  await type(`document.querySelector('.ssh-host-form input')`, `qa@127.0.0.1:${server.port}`); await js(`document.activeElement.blur()`)
  await type(`document.querySelector('.ssh-host-form input[type=password]')`, server.password); await js(`document.querySelector('.ssh-host-form').requestSubmit()`)
  await click(button(text('remote.prompt.trust')))
  if (!store.canStoreSecrets()) { await type(`${dialog}.querySelector('input[type=password]')`, server.password); await click(button(text('remote.prompt.continue'))) }
  await wait(`!!document.querySelector('.remote-folder-list button')`, 'folders of the server')
  await type(labelled(text('remote.files.path')), '/srv'); await js(`document.querySelector('.remote-folder-path').requestSubmit()`)
  await click(`[...document.querySelectorAll('.remote-folder-list button')].find(el => el.textContent.includes('deploy'))`)
  await wait(`${labelled(text('remote.files.path'))}.value === '/srv/deploy'`, 'opened folder'); await type(`document.querySelector('.remote-folder-options select')`, 'edit')
  await screenshot('1-remote-folder'); await click(button(text('companion.remoteFolder.add')))
  await wait(`document.querySelectorAll('[data-authorized-folder]').length === 3`, 'listed among the folders')
  assert.deepEqual((await storage.get()).remoteWorkspaces.map(({ path: folder, name, writable }) => [folder, name, writable]), [['/srv/deploy', 'deploy', true]])
  await screenshot('2-folders')
  const row = `[...document.querySelectorAll('[data-authorized-folder]')].find(el => el.textContent.includes('/srv/deploy'))`
  await click(`(${row}).querySelector('[aria-label=${JSON.stringify(text('companion.browse'))}]')`)
  await click(`[...(${dialog}?.querySelectorAll('button') || [])].find(el => el.textContent.includes('conf.d'))`); await wait(`/deploy \\/ conf\\.d/.test(${dialog}.textContent)`, 'browsed on the server')
  await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`); await wait(`!${dialog}`, 'closed')
  done('a folder on a server is added, listed with its server and browsed')

  // Set up and start a run.
  await type(`document.querySelector('#command-goal')`, 'Add a sign-in to the shop: endpoint, page and server route.')
  await js(`document.querySelectorAll('.command-projects input').forEach(el => el.click())`)
  // Codex, Claude Code and the built-in agent are offered; this run uses the first and the last.
  await click(`document.querySelectorAll('.command-worker')[1].querySelector('button')`); await wait(`document.querySelectorAll('.command-worker').length === 2`, 'one agent removed')
  await js(`document.querySelectorAll('.command-worker')[1].querySelector('input').focus()`); await type(`document.querySelectorAll('.command-worker')[1]?.querySelector('input')`, 'Local model')
  await screenshot('3-form')
  await click(button(text('command.form.start')))
  await wait(`document.querySelector('.command-run')?.dataset.runStatus === 'approval' && document.querySelectorAll('.command-task').length === 3`, 'plan')
  assert.equal(await js(`document.querySelectorAll('.command-task.is-planned').length`), 3); await screenshot('4-approval')
  if (await js(`getComputedStyle(document.querySelector('.command-side-switch')).display !== 'none'`)) assert.equal(await js(`document.querySelector('.command-run').dataset.side`), 'tasks', 'a plan that waits is in view')
  await click(task('Allow the route')); await type(`document.querySelector('.command-order textarea')`, 'Add the route to nginx.conf and keep the rest.'); await click(button(text('common.save'))); await screenshot('5-edit-task'); await click(labelled(text('command.task.back')))
  done('a plan is shown with its tasks, which can be changed before they start')

  // After a restart the run's tab shows the run at once: it starts no agent, so there is nothing to resume.
  window.webContents.reload(); await sleep(300); await wait(`!!document.querySelector('[data-companion-ready="true"]')`, 'companion after a restart', 30000)
  await wait(`!!document.querySelector('[data-command-tab] [aria-selected=true]')`, 'its tab is still open')
  await wait(`document.querySelector('.command-run')?.dataset.runStatus === 'approval'`, 'the run in its restored tab')
  done('a run tab from before a restart shows its run')

  // The board lists the commander, whose plan waits; it opens the run again after its tab was closed.
  await wait(`document.querySelector('[data-agent-board]')?.dataset.agentBoard === '1'`, 'the plan on the board')
  await click(`document.querySelector('[data-command-tab] .work-session-close')`); await wait(`!document.querySelector('[data-command-tab]')`, 'the tab closed')
  await click(`document.querySelector('.agent-board .header-popover-button')`); await wait(`!!document.querySelector('.agent-board-panel:not([hidden]) .agent-board-card')`, 'the board')
  const commander = `document.querySelector('.agent-board-card[data-card^="run:"]')`
  assert.equal(await js(`${commander}.dataset.status`), 'waiting')
  assert.match(await js(`${commander}.textContent`), language === 'zh-CN' ? /总指挥/ : /Commander/)
  assert.match(await js(`${commander}.textContent`), /backend comes first/)
  await screenshot('4b-board'); await click(button(text('agentBoard.open'), commander))
  await wait(`document.querySelector('.command-run')?.dataset.runStatus === 'approval' && !!document.querySelector('[data-command-tab] [aria-selected=true]')`, 'the run opened from the board')
  done('the board shows a plan to approve and opens its run')

  await click(button(text('command.run.approveButton')))
  await wait(`!!document.querySelector('.command-task.is-running') && !!document.querySelector('.command-task.is-done')`, 'one works, one is done')
  assert.match(fs.readFileSync(path.join(server.root, 'srv/deploy/nginx.conf'), 'utf8'), /location \/login/)
  assert.ok(await js(`!!(${task('Connect the sign-in')}).closest('li').querySelector('.is-queued')`)); await screenshot('6-working')
  // The Codex task works in a terminal the user can watch and type into.
  await click(task('Add the sign-in endpoint'))
  const terminalTab = `[...document.querySelectorAll('.command-detail-tabs button')].find(el => el.textContent.startsWith(${JSON.stringify(text('command.task.tabs.terminal'))}))`
  await wait(`${terminalTab}?.getAttribute('aria-selected') === 'true'`, 'the terminal shown first')
  await wait(`/Running node --test/.test(document.querySelector('.command-task-terminal .xterm-rows')?.textContent || '')`, 'the agent in its terminal')
  await js(`document.querySelector('.command-task-terminal .xterm-helper-textarea').focus()`); await window.webContents.insertText('ping'); await sleep(100)
  await window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' }); await window.webContents.sendInputEvent({ type: 'char', keyCode: '\r' }); await window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
  await wait(`/You typed: ping/.test(document.querySelector('.command-task-terminal .xterm-rows')?.textContent || '')`, 'typing reaches the agent')
  await screenshot('6b-task-terminal'); await click(labelled(text('command.task.back')))
  done('a Codex task runs in a visible terminal that takes typing')
  release()
  await wait(`document.querySelector('.command-run').dataset.runStatus === 'done'`, 'finished', 20000); await screenshot('7-done')
  assert.match(fs.readFileSync(path.join(folders.web, 'page.html'), 'utf8'), /8080/); assert.match(fs.readFileSync(path.join(folders.api, 'server.js'), 'utf8'), /POST \/login/)
  await click(task('Add the sign-in endpoint')); await click(`[...document.querySelectorAll('.command-detail-tabs button')].find(el => el.textContent.startsWith(${JSON.stringify(text('command.task.tabs.changes'))}))`)
  await wait(`/POST \\/login/.test(document.querySelector('.command-patch')?.textContent || '')`, 'changed lines'); await screenshot('8-changes')
  done('agents work side by side, one on the server; a failure is answered by the commander, and the changes can be read')

  await js('document.documentElement.classList.add("dark");document.documentElement.dataset.theme="dark"'); await screenshot('9-dark')
  window.setSize(620, 900); await sleep(300); await click(labelled(text('command.task.back'))); await screenshot('10-narrow')
  assert.equal(await js('document.documentElement.scrollWidth > innerWidth + 1'), false, 'no horizontal overflow')
  window.setSize(1360, 900); await sleep(200)
  await click(labelled(text('companion.page.focus.enterLabel'))); await screenshot('11-focus'); await click(labelled(text('companion.page.focus.exitLabel')))
  done('dark, narrow and full-size layouts hold together')

  // Other tabs while a run exists, then a terminal in the remote folder.
  await click(`document.querySelector('.companion-folder-button')`)
  await click(`[...(${row}).querySelectorAll('button')].find(el => el.textContent.trim() === ${JSON.stringify(text('companion.remoteFolder.terminal'))})`)
  for (const end = Date.now() + 15000; ;) { const session = (await manager.command('state')).sessions[0]; if (session?.status === 'running') { assert.equal(session.directory, '/srv/deploy'); break } assert.ok(Date.now() < end, 'remote terminal: ' + JSON.stringify(session)); await sleep(80) }
  await wait(`!!document.querySelector('.unified-terminal-tab')`, 'its tab'); await screenshot('12-terminal')
  await click(workTab); await wait(`document.querySelector('.command-run')?.dataset.runStatus === 'done'`, 'the run is still there')
  // Closing the tab leaves the run; Recent sessions opens it again.
  await click(`document.querySelector('[data-command-tab] .work-session-close')`); await wait(`!document.querySelector('[data-command-tab]')`, 'the tab closed')
  await click(labelled(text('companion.recentSessions'))); await click(`${dialog}?.querySelector('[data-recent-run] button')`)
  await wait(`document.querySelector('.command-run')?.dataset.runStatus === 'done'`, 'the run opened again')
  await click(labelled(text('command.run.remove'))); await wait(`!!${dialog}`, 'confirmation'); await screenshot('13-remove'); await click(button(text('common.confirm'), dialog))
  await wait(`!document.querySelector('[data-command-tab]')`, 'its tab closed with it')
  await openCommander(); await wait(`!!document.querySelector('#command-goal')`, 'the form for a new run')
  assert.equal(await js(`document.querySelectorAll('.command-worker')[1].querySelector('input').value`), 'Local model', 'the agents of the last run are offered again')
  done('a terminal opens in the remote folder; a run tab closes and reopens, and a run can be deleted')

  // The form for a new run must not scroll sideways at any width.
  for (const width of [1360, 1100, 1024, 900, 620, 480]) {
    window.setSize(width, 900); await sleep(250)
    const [inner, outer] = await js(`(form => [form.scrollWidth, form.clientWidth])(document.querySelector('.command-form'))`)
    assert.ok(inner <= outer + 1, `the form is ${inner - outer}px too wide in a ${width}px window`)
  }
  await screenshot('14-form-narrow'); done('the form fits every window width')

  assert.deepEqual(errors.filter(message => !/Autofill/.test(message)), [])
  console.log('PASS: ' + checks.length + ' groups of checks')
}).catch(async error => { console.error(error); if (window) await screenshot('failure').catch(() => {}); console.error('Renderer errors:', errors); process.exitCode = 1 }).finally(async () => {
  release()
  if (manager) { try { for (const session of (await manager.command('state')).sessions) await manager.command('close', { id: session.id }) } catch (error) { console.error('[QA] Close terminals:', error.message) } }
  for (const cleanup of cleanups.splice(0, 1)) await cleanup().catch(() => {})
  if (manager) await manager.detach().catch(error => console.error('[QA] Detach:', error.message))
  for (const cleanup of cleanups) await cleanup().catch(() => {})
  window?.destroy(); web.closeAllConnections(); web.close(); console.log('QA artifacts: ' + scratch); app.exit(process.exitCode || 0)
})
setTimeout(() => { console.error('Timed out'); app.exit(1) }, 110000).unref()
