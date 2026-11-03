// Layout of the assistant chat's control rows, with the renderer served by Vite in development mode (React
// development build; every console warning or error fails the check). Reproduces the reported crowded setup: six
// shared terminals, a read-write workspace, the OpenCode v2 engine, a failed Kilo refresh and a workspace picker that
// was left opened. Screenshots of the chat panel at several widths and both themes go to tmp/companion-layout-dev-*.
//   node node_modules/electron/cli.js scripts/check-companion-layout-dev.cjs
// LAYOUT_BASELINE=1 only takes the screenshots (for comparing a layout before a change).
const { app, BrowserWindow, ipcMain } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const { buildSync } = require('esbuild')
const root = path.resolve(__dirname, '..')
const baseline = process.env.LAYOUT_BASELINE === '1'
fs.mkdirSync(path.join(root, 'tmp'), { recursive: true })
const scratch = fs.mkdtempSync(path.join(root, 'tmp', 'companion-layout-dev-'))
app.setPath('userData', path.join(scratch, 'profile'))
app.disableHardwareAcceleration()
buildSync({ stdin: { contents: "export { TerminalMirror } from './src/main/terminal/mirror'; export { TerminalRegistry } from './src/main/supervisor/registry'; export { TerminalSupervisor } from './src/main/supervisor/supervisor'",
  resolveDir: root, loader: 'ts' }, outfile: path.join(scratch, 'brain.cjs'), bundle: true, platform: 'node', format: 'cjs', packages: 'external' })
const { TerminalMirror, TerminalRegistry, TerminalSupervisor } = require(path.join(scratch, 'brain.cjs'))

const PROMPT = '\x1b]133;A\x07PS C:\\Users\\qa> '
const NAMES = ['crawl', 'Chat2API', 'shenguai', 'server', 'idea', 'shenguai']
const panes = NAMES.map((name, index) => {
  const id = String(index + 1).repeat(8) + '-5555-5555-5555-555555555555'
  const mirror = new TerminalMirror({ cols: 100, rows: 20, shellPrompts: true })
  void mirror.write(PROMPT)
  return { id, mirror, session: { id, kind: 'powershell', title: 'PowerShell', name, directory: 'C:\\Users\\qa\\' + name, cols: 100, rows: 20, status: 'running', error: '', createdAt: index + 1 } }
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
const KILO_ERROR = '无法刷新 Kilo 免费模型，请检查网络后重试。 / Could not refresh Kilo free models. Check your connection and retry.'
const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Headers', '*')
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return }
  if (req.url === '/v1/models') { res.end(JSON.stringify({ data: [{ id: 'DeepSeek V4.1 Flash' }, { id: 'qa-model' }], kilo: { stale: true, error: KILO_ERROR } })); return }
  if (req.url === '/v1/models/verify') { res.end(JSON.stringify({ model: 'DeepSeek V4.1 Flash', verified: true })); return }
  res.writeHead(404).end('{}')
})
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
/** The top of the chat panel: tabs, context row and the first lines of the conversation. */
async function screenshot(name) {
  await sleep(300)
  const box = await js(`(() => { const rect = document.querySelector('.companion-chat').getBoundingClientRect(); return { x: Math.floor(rect.x), y: Math.floor(rect.y), width: Math.ceil(rect.width), height: Math.min(Math.ceil(rect.height), 260) } })()`)
  fs.writeFileSync(path.join(scratch, name + '.png'), (await window.webContents.capturePage(box, { stayHidden: true, stayAwake: true })).toPNG())
}
async function fullScreenshot(name) { await sleep(200); fs.writeFileSync(path.join(scratch, name + '.png'), (await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG()) }
const measure = () => js(`(() => {
  const box = element => element.getBoundingClientRect()
  const header = document.querySelector('.companion-chat-header'), context = document.querySelector('.companion-chat-context')
  const strip = context.querySelector('.terminal-brain-strip')
  const visible = element => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden'
  const lines = parent => new Set([...parent.querySelectorAll(':scope > *, .companion-terminal-group > *')].filter(visible).map(element => Math.round(box(element).top + box(element).height / 2))).size
  return {
    header: Math.round(box(header).height), context: Math.round(box(context).height), contextLines: lines(context),
    contextItems: [...context.querySelectorAll(':scope > *, .companion-terminal-group > *')].filter(visible).map(element => element.className.toString().split(' ')[0] + ':' + Math.round(box(element).height) + '@' + Math.round(box(element).top)).join(' '),
    chat: Math.round(box(document.querySelector('.companion-chat')).height), messages: Math.round(box(document.querySelector('.companion-messages')).height),
    notices: [...document.querySelectorAll('.companion-chat > .companion-notice')].filter(visible).map(element => element.textContent),
    stripScrollbar: strip ? strip.offsetHeight - strip.clientHeight : -1, stripScrolls: strip ? strip.scrollWidth > strip.clientWidth + 1 : false,
    chips: context.querySelectorAll('.terminal-brain-chip').length,
    order: [...context.querySelectorAll('.terminal-brain-chip .font-mono')].map(element => element.textContent).join(' '),
    shownChips: [...context.querySelectorAll('.terminal-brain-chip')].filter(visible).length,
    // A shown chip must be whole: inside the strip, not cut at an edge.
    cutChips: [...context.querySelectorAll('.terminal-brain-chip')].filter(visible).filter(chip => box(chip).left < box(strip).left - 1 || box(chip).right > box(strip).right + 1).length,
    more: Number(context.querySelector('[data-terminal-overflow]')?.dataset.terminalOverflow || 0),
    folderButton: !!document.querySelector('.companion-chat-header .companion-folder-button'),
    chatBottom: Math.round(box(document.querySelector('.companion-chat')).bottom), viewport: innerHeight,
  }
})()`)

app.whenReady().then(async () => {
  let vite
  try {
    const { createServer } = await import('vite')
    const react = (await import('@vitejs/plugin-react')).default
    vite = await createServer({ configFile: false, root: path.join(root, 'src/renderer'), mode: 'development', logLevel: 'error', plugins: [react()],
      resolve: { alias: { '@': path.join(root, 'src/renderer/src'), '@shared': path.join(root, 'src/shared') } }, server: { port: 0, strictPort: false, host: '127.0.0.1' } })
    await vite.listen()
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    window = new BrowserWindow({ show: false, width: 1720, height: 1000, webPreferences: {
      offscreen: true, preload: path.join(root, 'tests/renderer/fixtures/companion-preload.cjs'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      additionalArguments: ['--terminal-brain', '--companion-qa-port=' + server.address().port, '--companion-qa-workspace=C:/Users/zzhtm/Desktop/Tools/DailyToDo', '--companion-qa-kilo-error=' + KILO_ERROR],
    } })
    window.webContents.on('console-message', (_event, level, message, line, source) => { if (level >= 2) messages.push({ level: level === 3 ? 'error' : 'warning', message: message.slice(0, 4000), source: source + ':' + line }) })
    window.webContents.on('render-process-gone', (_event, details) => messages.push({ level: 'error', message: 'renderer gone: ' + details.reason }))
    await window.loadURL(vite.resolvedUrls.local[0])
    await wait(`!!document.querySelector('[data-companion-ready="true"]')`, 'assistant ready', 60000)
    // A read-write folder like the reported "DailyToDo · 可读写", with the workspace picker left opened (the old layout
    // remembered that per device).
    await js(`(async () => { const api = window.electronAPI.companion; const next = await api.addWorkspace(); await api.updateWorkspace(next.workspaces[0].id, true) })()`)
    await js(`localStorage.setItem('dailyworkmate.chatWorkspace.open', 'true'); location.reload()`); await sleep(500)
    await wait(`!!document.querySelector('[data-companion-ready="true"]')`, 'assistant ready after workspace', 60000)
    await js(`document.querySelector('[data-workspace-toggle][aria-expanded="false"]')?.click()`); await sleep(150)
    await choose('section[data-chat-workspace] select', 'folder:qa-folder')
    await choose('select.companion-model-select', 'qa-model-alt')
    await choose('select[aria-label="Agent"]', 'opencode')
    await click('[data-terminal-access] button')
    await wait(`!!document.querySelector('.terminal-brain-panel:not([hidden]) input[type=checkbox]')`, 'access panel')
    await js(`document.querySelector('.terminal-brain-panel input[type=checkbox]').click()`)
    await wait(`document.querySelectorAll('.companion-chat-context .terminal-brain-chip').length === 6`, 'six shared terminals')
    await js(`document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`); await sleep(150)
    await wait(`document.body.textContent.includes('Could not refresh Kilo free models')`, 'Kilo refresh failure shown')
    // T5 runs a command (working) and T3 finished one (done); the other four stay idle.
    panes[4].mirror.input('npm test\r', 'user'); panes[2].mirror.input('git status\r', 'user')
    await sleep(2300)
    await panes[2].mirror.write('\r\nnothing to commit\r\n' + PROMPT)
    await wait(`[...document.querySelectorAll('.companion-chat-context .terminal-brain-chip .font-mono')].map(element => element.textContent).slice(0, 2).join(' ') === 'T5 T3'`, 'busy and finished terminals first', 15000)

    const report = {}
    for (const [width, height] of [[1720, 1000], [1440, 960], [1100, 900], [860, 900]]) {
      window.setSize(width, height); await sleep(400)
      for (const theme of ['light', 'dark']) {
        await js(`document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)}); document.documentElement.classList.toggle('dark', ${theme === 'dark'})`)
        await screenshot(`chat-${width}-${theme}`)
      }
      await fullScreenshot(`window-${width}`)
      report[width] = await measure()
    }
    console.log('Layout (CSS px): ' + JSON.stringify(report, null, 1))
    if (!baseline) {
      for (const [width, layout] of Object.entries(report)) {
        assert.equal(layout.chips, 6, width + ': every shared terminal has a chip')
        assert.deepEqual(layout.notices, [], width + ': no notice row above the conversation for a failed Kilo refresh')
        assert.equal(layout.folderButton, false, width + ': the chat header has no second folder button')
        assert.ok(layout.stripScrollbar === 0 && !layout.stripScrolls, width + ': the terminal chips neither scroll nor show a scrollbar')
        assert.equal(layout.order, 'T5 T3 T1 T2 T4 T6', width + ': working, then finished, then idle in their own order')
        assert.equal(layout.cutChips, 0, width + ': every shown chip is whole')
        assert.equal(layout.shownChips + layout.more, 6, width + ': chips that do not fit are counted on +N')
        if (Number(width) >= 1100) {
          assert.ok(layout.chatBottom <= layout.viewport + 1, width + ': the whole chat panel, composer included, is in the window')
          assert.ok(layout.header <= 68, width + ': tabs and model controls share one row (the tabs drop their words when narrow)')
          assert.ok(layout.messages >= layout.chat * 0.55, width + ': the conversation gets well over half of the panel')
        }
        if (Number(width) >= 1440) {
          assert.equal(layout.contextLines, 1, width + ': workspace, engine and terminals share one line')
          assert.ok(layout.context <= 52, width + ': the context row stays slim')
        } else assert.ok(layout.contextLines <= 2 && layout.context <= 92, width + ': a narrow chat puts the terminals on a second line at most')
      }
      // The Kilo failure moved into the tips button: a dot on the button and the text in its panel.
      assert.ok(await js(`!!document.querySelector('[data-companion-hints] .header-popover-badge') && document.querySelector('[data-companion-hints]').textContent.includes('Could not refresh Kilo free models')`), 'Kilo failure in the tips panel')
      // The workspace is one chip in the row; its path is in the tooltip and its manage button opens folder access.
      window.setSize(1440, 960); await sleep(300)
      assert.ok(await js(`(() => { const select = document.querySelector('.companion-chat-context section[data-chat-workspace] select'); return !!select && select.value === 'folder:qa-folder' && select.title.includes('DailyToDo') })()`), 'workspace chip with its path in the tooltip')
      assert.equal(await js(`!!document.querySelector('[data-workspace-toggle]')`), false, 'no folded or opened workspace card any more')
      await click('.companion-chat-context [data-workspace-manage]')
      await wait(`!!document.querySelector('[role="dialog"] [data-authorized-folder="qa-folder"]')`, 'folder access dialog from the workspace chip')
      await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
      await wait(`!document.querySelector('[role="dialog"] [data-authorized-folder]')`, 'folder access dialog closed')
      // "+N" lists every shared terminal in the same order, in a scrolling list; a row inserts its reference.
      window.setSize(1100, 900); await sleep(400)
      assert.ok((await measure()).more > 0, '1100: some chips do not fit and are counted')
      await click('[data-terminal-overflow] button')
      await wait(`!!document.querySelector('.terminal-brain-all .terminal-brain-list')`, 'all-terminals list')
      assert.equal(await js(`[...document.querySelectorAll('.terminal-brain-all li .font-mono')].map(element => element.textContent).join(' ')`), 'T5 T3 T1 T2 T4 T6', 'the list holds every terminal')
      assert.equal(await js(`getComputedStyle(document.querySelector('.terminal-brain-all .terminal-brain-list')).overflowY`), 'auto', 'the list scrolls when long')
      await screenshot('all-terminals-1100')
      await js(`[...document.querySelectorAll('.terminal-brain-all .terminal-brain-pick')].find(element => element.textContent.includes('T6')).click()`); await sleep(150)
      assert.equal(await js(`document.querySelector('.companion-composer textarea').value`), '@T6 ', 'a list row inserts its reference')
      assert.equal(await js(`!!document.querySelector('.terminal-brain-all')`), false, 'choosing closes the list')
    }
    // Development-only notices not caused by the application: Electron's CSP notice (absent once packaged) and React
    // Router's v7 future flags.
    const problems = messages.filter(item => !/Electron Security Warning|React Router Future Flag Warning|Download the React DevTools/.test(item.message))
    for (const item of problems) console.log('[' + item.level + '] ' + item.message + ' (' + item.source + ')')
    if (!baseline) assert.deepEqual(problems, [], 'no console warnings or errors in the development build')
    console.log('Companion layout (dev) passed' + (baseline ? ' (baseline screenshots only)' : '') + '. Screenshots: ' + scratch)
    process.exitCode = 0
  } catch (error) {
    console.error(error)
    for (const item of messages) console.error('[' + item.level + '] ' + item.message.slice(0, 600) + ' (' + item.source + ')')
    if (window) await screenshot('failure').catch(() => {})
    console.error('Screenshots: ' + scratch)
    process.exitCode = 1
  } finally {
    await vite?.close().catch(() => {})
    server.close()
    app.exit(process.exitCode ?? 0)
  }
})
