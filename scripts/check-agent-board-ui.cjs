// The agent board in the Assistant: the built renderer, the real board IPC handlers and service, real conversation
// logs on disk, and a scripted terminal registry (a Codex pane waiting for approval, a Claude Code Work tab that finished
// a turn, a Claude Code pane at work, a plain shell). Run with Electron after a build; --out=<folder> picks another build,
// --zh the language: node node_modules/electron/cli.js scripts/check-agent-board-ui.cjs --out=out-check
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { build } = require('esbuild')
const root = path.resolve(__dirname, '..')
const argument = process.argv.find(item => item.startsWith('--out='))
const out = path.resolve(root, argument ? argument.slice(6) : 'out')
const language = process.argv.includes('--zh') ? 'zh-CN' : 'en-US'
const strings = JSON.parse(fs.readFileSync(path.join(root, 'src/renderer/src/i18n/locales', language + '.json'), 'utf8'))
const text = (key, values = {}) => key.split('.').reduce((value, part) => value[part], strings).replace(/\{\{(\w+)\}\}/g, (_, name) => values[name])
fs.mkdirSync(path.join(root, 'tmp'), { recursive: true })
const scratch = fs.mkdtempSync(path.join(root, 'tmp', 'agent-board-ui-'))
app.setPath('userData', path.join(scratch, 'profile')); app.disableHardwareAcceleration()

let window
const errors = [], checks = []
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const js = async code => { try { return await window.webContents.executeJavaScript(code, true) } catch (error) { throw new Error(error.message + '\nRenderer command: ' + code.slice(0, 200)) } }
const panel = `document.querySelector('.agent-board-panel:not([hidden])')`
const button = (name, within = 'document') => `[...(${within}?.querySelectorAll('button') || [])].find(el => el.textContent.trim() === ${JSON.stringify(name)})`
const card = ref => `document.querySelector('.agent-board-card[data-card=${JSON.stringify(ref)}]')`
const column = ref => `${card(ref)}?.closest('.agent-board-column')?.querySelector('h3')?.textContent || ''`
async function wait(code, label, timeout = 15000) { const end = Date.now() + timeout; while (!(await js(code))) { if (Date.now() > end) throw new Error('Timed out: ' + label); await sleep(60) } }
async function click(code) { await wait(`!!(${code}) && !(${code}).disabled`, 'clickable: ' + code.slice(0, 160)); await js(`(${code}).click()`); await sleep(80) }
async function screenshot(name) { await sleep(300); fs.writeFileSync(path.join(scratch, name + '.png'), (await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG()) }
const done = message => { checks.push(message); console.log('ok  ' + message) }
const openBoard = async () => { if (!(await js(`!!${panel}`))) await click(`document.querySelector('.agent-board .header-popover-button')`); await wait(`!!${panel}`, 'board open') }

// Conversation logs as Claude Code writes them.
const project = path.join(scratch, 'projects', 'shop-api')
const claudeHome = path.join(scratch, 'claude')
const line = record => JSON.stringify({ timestamp: new Date().toISOString(), ...record }) + '\n'
const conversation = id => { const file = path.join(claudeHome, 'projects', 'shop-api', id + '.jsonl'); fs.mkdirSync(path.dirname(file), { recursive: true }); return file }
const finished = randomUUID(), working = randomUUID()
fs.mkdirSync(project, { recursive: true })
fs.writeFileSync(conversation(finished), line({ type: 'user', uuid: 'u1', entrypoint: 'cli', message: { role: 'user', content: 'Add the sign-in endpoint with a test' } })
  + line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Added POST /login and a test. All 14 tests pass.' }], stop_reason: 'end_turn' } }))
fs.writeFileSync(conversation(working), line({ type: 'user', uuid: 'w1', entrypoint: 'cli', message: { role: 'user', content: 'Refactor the session store' } }))

// The terminal registry: what the supervisor reports for each pane.
const ids = { codex: randomUUID(), work: randomUUID(), claude: randomUUID(), shell: randomUUID() }
const info = (id, ref, extra) => ({ id, ref, name: 'pwsh', source: 'shell', kind: 'powershell', directory: project, status: 'running', activity: 'idle', activityAt: Date.now(), program: 'shell', title: '',
  altScreen: false, bracketedPaste: false, applicationCursor: false, atPrompt: false, lastOutputAt: 0, lastUserInputAt: 0, tail: [], ...extra })
let terminals = [
  info(ids.codex, 'T1', { name: 'api', program: 'codex', activity: 'waiting', waitingFor: 'approval', tail: ['Allow command? npm test'] }),
  info(ids.work, 'T2', { name: 'Sign-in', source: 'claude', kind: 'claude', program: 'claude', workSession: 'qa-closed-session', conversation: { agent: 'claude', id: finished, home: claudeHome } }),
  info(ids.claude, 'T3', { name: 'store', program: 'claude', activity: 'working', conversation: { agent: 'claude', id: working, home: claudeHome } }),
  info(ids.shell, 'T4', { name: 'logs' }),
]
let listener
const registry = { list: async () => terminals, onEvent: next => { listener = next; return () => { listener = undefined } } }
const web = http.createServer((req, res) => { res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Headers', '*'); if (req.method === 'OPTIONS') { res.writeHead(204).end(); return } res.setHeader('Content-Type', 'application/json'); res.end(req.url === '/v1/models' ? JSON.stringify({ data: [{ id: 'qa-model' }] }) : '{}') })

app.whenReady().then(async () => {
  let board
  try {
    await build({ stdin: { contents: "export { registerAgentBoardHandlers } from './src/main/agentBoard/ipc.ts'", resolveDir: root }, outfile: path.join(scratch, 'main.cjs'), bundle: true, platform: 'node', format: 'cjs', packages: 'external', logLevel: 'error' })
    const main = require(path.join(scratch, 'main.cjs'))
    await new Promise(resolve => web.listen(0, '127.0.0.1', resolve))
    window = new BrowserWindow({ show: false, width: 1360, height: 900, webPreferences: { offscreen: true, preload: path.join(root, 'tests/renderer/fixtures/companion-preload.cjs'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      additionalArguments: ['--agent-board', '--companion-qa-language=' + language, '--companion-qa-port=' + web.address().port, '--companion-qa-workspace=' + project] } })
    window.webContents.on('console-message', (_event, level, message) => { if (level === 3) errors.push(message) })
    const home = path.join(scratch, 'home')
    board = main.registerAgentBoardHandlers(window, { registry, home, chinese: () => language === 'zh-CN', claudeConfigDir: path.join(scratch, 'no-claude-config'),
      workspaces: async () => [{ id: 'qa-folder', path: project, name: 'Project' }] })
    await window.loadFile(path.join(out, 'renderer/index.html'))
    await wait(`!!document.querySelector('[data-companion-ready="true"]')`, 'companion', 30000)
    // One authorized folder, through the fixture's own storage, for the quiet setting.
    await js(`window.electronAPI.companion.addWorkspace()`); window.webContents.reload()
    await wait(`!!document.querySelector('[data-companion-ready="true"]')`, 'companion after reload', 30000)

    await wait(`document.querySelector('[data-agent-board]')?.dataset.agentBoard === '2'`, 'two agents need the user')
    assert.equal(await js(`document.querySelector('.agent-board-count')?.textContent`), '2')
    done('the board button counts the agents that need the user (an approval and a finished turn)')
    assert.ok(await js(`!!document.querySelector('.companion-tabs [role=tab][aria-selected=false] .terminal-waiting')`), 'the Terminal tab shows that an agent waits')
    done('the Terminal tab is marked "waiting" because of the Codex approval')

    await openBoard()
    await wait(`!!${card('T3')}`, 'cards')
    const needs = text('agentBoard.column.needs'), running = text('agentBoard.column.running'), doneColumn = text('agentBoard.column.done')
    assert.deepEqual(await js(`[...document.querySelectorAll('.agent-board-column')].map(section => section.querySelector('h3').firstChild.textContent.trim())`), [needs, running])
    assert.deepEqual(await js(`[...document.querySelectorAll('.agent-board-column')][0].querySelectorAll('.agent-board-card').length`), 2)
    assert.equal(await js(`[...document.querySelectorAll('.agent-board-card')].map(el => el.dataset.card).join(',')`), 'T1,T2,T3', 'a question before a review; working last')
    assert.ok(!(await js(`!!${card('T4')}`)), 'a plain shell has no card')
    assert.match(await js(`${card('T1')}.textContent`), new RegExp(text('agentBoard.status.waiting') + '.*Codex · Project'))
    assert.match(await js(`${card('T2')}.textContent`), /Added POST \/login and a test/)
    assert.match(await js(`${card('T3')}.textContent`), /Refactor the session store/)
    assert.equal(await js(`!!${button(text('agentBoard.markDone'), card('T1'))}`), false, 'an open question cannot be marked done')
    const layout = await js(`(() => { const chat = document.querySelector('.companion-chat').getBoundingClientRect(), box = ${panel}.getBoundingClientRect(), header = document.querySelector('.companion-chat-header')
      return { inContext: !!document.querySelector('.companion-chat-context .agent-board'), inside: box.left >= chat.left - 1 && box.right <= chat.right + 1, inHeader: !!header.querySelector('.agent-board') } })()`)
    assert.ok(layout.inContext, 'in Chat the board is a chip of the context row')
    assert.ok(layout.inside, 'the open board lies inside the chat card: ' + JSON.stringify(layout))
    assert.ok(!layout.inHeader, 'the chat header row, already full, gets no extra button')
    await screenshot('1-board')
    done('cards: Codex waits (screen), Claude finished (its log), Claude works (its log); needs-you first')

    await click(button(text('agentBoard.markDone'), card('T2')))
    await wait(`${column('T2')}.startsWith(${JSON.stringify(doneColumn)})`, 'T2 done')
    await wait(`document.querySelector('[data-agent-board]')?.dataset.agentBoard === '1'`, 'one left')
    const saved = path.join(home, 'data', 'terminal', 'agent-board.json')
    const deadline = Date.now() + 5000
    while (!(fs.existsSync(saved) && JSON.parse(fs.readFileSync(saved, 'utf8')).outcomes['claude:' + finished]) && Date.now() < deadline) await sleep(100)
    assert.equal(JSON.parse(fs.readFileSync(saved, 'utf8')).outcomes['claude:' + finished].turnKey, 'u1', 'the accepted turn is saved')
    await screenshot('2-marked-done')
    await click(button(text('agentBoard.reopen'), card('T2')))
    await wait(`${column('T2')}.startsWith(${JSON.stringify(needs)})`, 'T2 reopened')
    done('mark done moves the turn to Done and saves it; reopen brings it back')

    // A new request in the same conversation reopens the turn by itself.
    await click(button(text('agentBoard.markDone'), card('T2')))
    await wait(`${column('T2')}.startsWith(${JSON.stringify(doneColumn)})`, 'T2 done again')
    fs.appendFileSync(conversation(finished), line({ type: 'user', uuid: 'u2', entrypoint: 'cli', message: { role: 'user', content: 'Also rate-limit it' } }))
    await wait(`${column('T2')}.startsWith(${JSON.stringify(running)})`, 'T2 running its new turn')
    fs.appendFileSync(conversation(finished), line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Rate limit added.' }], stop_reason: 'end_turn' } }))
    await wait(`${column('T2')}.startsWith(${JSON.stringify(needs)}) && ${card('T2')}.textContent.includes('Rate limit added.')`, 'T2 waits for review of the new turn')
    done('a new turn after "done" is running, then waits for review again')

    // The Work tab of T2 is not open in this window.
    await click(button(text('agentBoard.open'), card('T2')))
    await wait(`document.querySelector('.companion-error')?.textContent.includes(${JSON.stringify(text('agentBoard.gone'))})`, 'closed tab reported')
    await js(`document.querySelector('.companion-error button')?.click()`)
    done('opening an agent whose Work tab is closed says so')

    // Ctrl+Shift+J goes to the next agent that needs the user: after T2 comes T1 (a terminal pane).
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyJ', key: 'J', ctrlKey: true, shiftKey: true, bubbles: true }))`)
    await wait(`document.querySelectorAll('.companion-tabs [role=tab]')[2]?.getAttribute('aria-selected') === 'true'`, 'Terminal tab shown')
    done('Ctrl+Shift+J opens the Terminal tab of the Codex pane that waits')
    // Ctrl+J alone stays with the terminal (a line feed; Claude Code's newline).
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyJ', key: 'j', ctrlKey: true, bubbles: true }))`)

    // The approval was given in the pane: the screen says it works again.
    terminals = terminals.map(item => item.id === ids.codex ? { ...item, activity: 'working', waitingFor: undefined, activityAt: Date.now() } : item)
    listener({ type: 'activity', terminal: terminals[0] })
    await wait(`document.querySelector('[data-agent-board]')?.dataset.agentBoard === '1'`, 'only the review is left')
    await wait(`!document.querySelector('.companion-tabs .terminal-waiting')`, 'no waiting mark')
    done('an answered approval leaves the board count and the tab mark')

    // Settings: quiet folder hides its agents and stops their notifications; nothing is announced while changing it.
    await openBoard()
    await js(`${panel}.querySelector('.agent-board-settings').open = true`)
    const box = label => `[...${panel}.querySelectorAll('.agent-board-settings label')].find(el => el.textContent.includes(${JSON.stringify(label)}))?.querySelector('input')`
    await click(box('Project'))
    await wait(`document.querySelector('[data-agent-board]')?.dataset.agentBoard === '0'`, 'quiet: nothing counted')
    await wait(`${panel}?.querySelector('.agent-board-quiet')?.textContent.includes('3')`, 'quiet count')
    await screenshot('3-quiet')
    await click(box('Project'))
    await wait(`document.querySelector('[data-agent-board]')?.dataset.agentBoard === '1'`, 'attending again')
    await click(box(text('agentBoard.notifications')))
    await wait(`${box(text('agentBoard.notifications'))}.checked`, 'notifications on')
    await click(box(text('agentBoard.notifications')))
    await wait(`!${box(text('agentBoard.notifications'))}.checked`, 'notifications off')
    const settings = JSON.parse(fs.readFileSync(saved, 'utf8')).settings
    await sleep(700)
    assert.deepEqual(JSON.parse(fs.readFileSync(saved, 'utf8')).settings, { notifications: false, sound: false, quiet: [] }, 'settings saved: ' + JSON.stringify(settings))
    done('quiet folders hide their agents; settings are saved')

    // A click on a desktop notification asks the window to open that agent.
    await js(`document.querySelectorAll('.companion-tabs [role=tab]')[0].click()`)
    await wait(`document.querySelectorAll('.companion-tabs [role=tab]')[0]?.getAttribute('aria-selected') === 'true'`, 'back in Chat')
    window.webContents.send('agentBoard:event', { type: 'open', id: ids.claude })
    await wait(`document.querySelectorAll('.companion-tabs [role=tab]')[2]?.getAttribute('aria-selected') === 'true'`, 'opened from a notification')
    done('a notification click opens the agent\'s terminal')

    // The pane closes: its card leaves the board.
    terminals = terminals.filter(item => item.id !== ids.claude)
    listener({ type: 'terminals', terminals })
    await openBoard()
    await wait(`!${card('T3')}`, 'T3 gone')
    await screenshot('4-after')
    done('a closed terminal leaves the board')

    assert.deepEqual(errors, [])
    console.log('Screenshots: ' + scratch)
    console.log('AGENT BOARD UI CHECK PASSED (' + checks.length + ' groups)')
    process.exitCode = 0
  } catch (error) {
    console.error('AGENT BOARD UI CHECK FAILED:', error && error.stack || error)
    console.error('Renderer errors:', errors)
    try { await screenshot('failure') } catch {}
    console.error('Scratch: ' + scratch)
    process.exitCode = 1
  } finally {
    try { await board?.dispose() } catch {}
    web.close()
    app.exit(process.exitCode)
  }
})
