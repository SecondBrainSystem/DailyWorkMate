// The top bar's Daily Todo button: beside the Assistant's chat it closes and opens the note in its place, over every
// other page the same note floats at the right. Hidden Electron window with an isolated profile and a personal note.
// Run after `npm run build`: node node_modules/electron/cli.js scripts/check-daily-note-button-ui.cjs [--lang=zh-CN]
const { app, BrowserWindow } = require('electron'), path = require('node:path'), fs = require('node:fs'), http = require('node:http'), assert = require('node:assert/strict')
const root = path.resolve(__dirname, '..'), language = process.argv.find(a => a.startsWith('--lang='))?.slice(7) || 'en-US'
const strings = JSON.parse(fs.readFileSync(path.join(root, 'src/renderer/src/i18n/locales', language + '.json'), 'utf8')).dailyTodo
const scratch = fs.mkdtempSync(path.join(root, 'tmp/daily-note-button-'))
app.setPath('userData', path.join(scratch, 'profile')); app.disableHardwareAcceleration()
const web = http.createServer((req, res) => { res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Headers', '*'); res.setHeader('Content-Type', 'application/json'); res.end(req.url === '/v1/models' ? JSON.stringify({ data: [{ id: 'qa-model' }] }) : '{}') })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), errors = [], checks = []
let window
const js = code => window.webContents.executeJavaScript(code, true)
const wait = async (code, label, timeout = 15000) => { const end = Date.now() + timeout; while (!(await js(code))) { if (Date.now() > end) throw new Error('Timed out: ' + label); await sleep(40) } }
const click = async (code, label) => { await wait(`!!(${code})`, label); await js(`(${code}).click()`); await sleep(120) }
const screenshot = async name => { await sleep(260); fs.writeFileSync(path.join(scratch, name + '.png'), (await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG()) }
const done = text => { checks.push(text); console.log('ok  ' + text) }
const go = async page => { await js(`location.hash = '#${page}'`); await sleep(350) }
const note = `document.querySelector('.daily-todo-note')`, sheet = `document.querySelector('.daily-note-sheet')`, button = `document.querySelector('[data-daily-note-button]')`
const pressed = `${button}.getAttribute('aria-pressed') === 'true'`, count = `document.querySelectorAll('.daily-todo-note').length`
const docked = `!!document.querySelector('.companion-daily-sidebar .daily-todo-note') && document.querySelector('.companion-layout').classList.contains('has-daily-todo')`
const hiddenKey = `localStorage.getItem('dailyworkmate.dailyTodo.hidden')`
const ready = `!!document.querySelector('[data-companion-ready="true"]')`
const view = index => `document.querySelectorAll('.companion-tabs [role=tab]')[${index}]`

app.whenReady().then(async () => {
  await new Promise(resolve => web.listen(0, '127.0.0.1', resolve))
  window = new BrowserWindow({ show: false, width: 1360, height: 860, webPreferences: { offscreen: true, preload: path.join(root, 'tests/renderer/fixtures/companion-preload.cjs'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    additionalArguments: ['--companion-qa-language=' + language, '--companion-qa-port=' + web.address().port] } })
  window.webContents.on('console-message', (_event, level, message) => { if (level === 3) errors.push(message) })
  const load = async page => { await js(`location.hash = '#${page}'`); const loaded = new Promise(resolve => window.webContents.once('did-finish-load', resolve)); window.webContents.reload(); await loaded }
  await window.loadFile(path.join(root, 'out/renderer/index.html')); await wait(ready, 'assistant', 30000)
  await js(`localStorage.setItem('dailyworkmate.dailyTodo.folderSetup', 'later'); localStorage.setItem('dailyworkmate.dailyTodo.v1:personal', JSON.stringify({ enabled: true, text: '# Today\\n\\n- [ ] Write the summary\\n- [ ] Call the lab back', sourceId: 'personal', edited: true }))`)
  await load('/'); await wait(`${ready} && ${docked} && ${note}.textContent.includes('Write the summary')`, 'the note beside the chat', 30000)
  assert.ok(await js(pressed)); assert.equal(await js(`${button}.title`), strings.hide); assert.equal(await js(`${button}.textContent.trim()`), strings.button)
  assert.ok(await js(`${button}.previousElementSibling.classList.contains('workspace-switch')`), 'beside the Assistant / AI Chat switch')
  await screenshot('1-beside-chat')
  await click(button, 'button'); await wait(`!${note} && !(${pressed})`, 'closed'); assert.equal(await js(hiddenKey), 'true'); assert.equal(await js(`${button}.title`), strings.show)
  await click(button, 'button'); await wait(`${docked} && ${pressed}`, 'opened in its place'); assert.equal(await js(hiddenKey), null)
  done('beside the chat the button closes the note and opens it again in its place')

  await go('/chat'); await wait(`!${note} && !(${pressed})`, 'nothing floats unasked')
  await click(button, 'button'); await wait(`!!${sheet} && ${pressed} && ${sheet}.textContent.includes('Call the lab back')`, 'the note floats over AI Chat')
  const inside = `(() => { const box = ${note}.getBoundingClientRect(), bar = document.querySelector('.app-topbar').getBoundingClientRect(); return box.top >= bar.bottom && box.left >= 0 && box.right <= innerWidth && (box.bottom <= innerHeight || ${sheet}.scrollHeight > ${sheet}.clientHeight) && ${sheet}.contains(document.elementFromPoint(box.left + box.width / 2, box.top + 60)) })()`
  assert.ok(await js(inside), 'under the bar, inside the window, on top of the page')
  assert.equal(await js(`(() => { const box = ${sheet}.getBoundingClientRect(); return ${sheet}.contains(document.elementFromPoint(box.left + 4, box.top + 120)) })()`), false, 'the room for its shadow takes no clicks'); await screenshot('2-over-chat')
  await click(`${sheet}.querySelector('.daily-todo-task input')`, 'a task'); await wait(`${sheet}.querySelector('.daily-todo-task input').checked`, 'ticked')
  done('over AI Chat the same note floats, and a task is ticked there')

  for (const page of ['/settings', '/monitor/usage']) { await go(page); assert.ok(await js(`!!${sheet} && ${count} === 1 && ${inside}`), 'still open on ' + page) }
  await screenshot('3-over-usage'); await go('/'); await wait(`${docked} && !${sheet} && ${count} === 1`, 'one note, in its place')
  assert.equal(await js(`${note}.querySelector('.daily-todo-task input').checked`), true, 'the tick made over the other page')
  await click(view(1), 'Work'); await wait(`!!${sheet} && ${count} === 1`, 'over the Work view'); await screenshot('4-over-work')
  done('it stays open from page to page, also over Work, and takes its place beside the chat again')

  await js(`${sheet}.querySelector('.daily-todo-tools button').focus()`)
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' }); window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
  await wait(`!${note} && !(${pressed})`, 'Esc closes it'); assert.equal(await js(hiddenKey), null, 'the place beside the chat is kept')
  await click(button, 'button'); await click(`${sheet}.querySelector('[aria-label=${JSON.stringify(strings.hide)}]')`, 'its ✕'); await wait(`!${note}`, '✕ closes it')
  await click(view(0), 'Chat'); await wait(docked, 'beside the chat as before')
  await click(button, 'button'); await go('/chat'); await click(button, 'button'); await go('/'); await wait(`!!${sheet} && ${pressed} && ${count} === 1`, 'closed beside the chat, it stays where it was opened')
  await click(button, 'button'); await wait(`!${note} && !(${pressed})`, 'one click closes it')
  done('Esc, its ✕ and the button close it, and the place beside the chat stays as the user set it')

  await load('/settings'); await wait(`!!${button}`, 'settings', 30000); assert.equal(await js(`!!document.querySelector('.companion-page')`), false, 'the Assistant is not loaded')
  await click(button, 'button'); await wait(`${sheet}?.textContent.includes('Write the summary')`, 'opened before the Assistant was ever shown', 30000)
  await js(`document.documentElement.classList.add('dark'); document.documentElement.dataset.theme = 'dark'`); await screenshot('5-dark')
  window.setSize(800, 620); await sleep(300); assert.ok(await js(inside), 'inside the smallest window'); await screenshot('6-small')
  done('it opens on a page shown before the Assistant, in dark, and in the smallest window')

  assert.deepEqual(errors, []); console.log('PASS daily note button ' + language + ' (' + checks.length + ' groups)')
}).catch(async error => { console.error(error); console.error('Renderer errors:', errors); process.exitCode = 1; if (window) await screenshot('failure').catch(() => {}) })
  .finally(() => { console.log('QA artifacts: ' + scratch); web.closeAllConnections(); web.close(); app.exit(process.exitCode || 0) })
setTimeout(() => { console.error('Timed out'); app.exit(1) }, 80000).unref()
