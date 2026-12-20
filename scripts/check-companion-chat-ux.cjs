// Assistant chat interaction: reading position across views, "Jump to latest", stopped answers, Regenerate, Edit,
// attachment-only messages, Markdown details, composer growth and focus, history titles.
// Hidden Electron window with an isolated profile, the QA preload and a mock completions server (no accounts, no microphone).
// Run after `npm run build`: node node_modules/electron/cli.js scripts/check-companion-chat-ux.cjs
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const root = path.resolve(__dirname, '..')
const output = path.join(root, 'tmp', 'qa')
fs.mkdirSync(output, { recursive: true })
app.setPath('userData', path.join(output, 'companion-chat-ux-profile-' + process.pid))
app.disableHardwareAcceleration()
let window
const requests = []
const errors = []
const slowServed = new Set()
let regenerated = 0
const long = (label, lines) => Array.from({ length: lines }, (_, index) => label + ' line ' + (index + 1) + ' of a long answer that fills the message list.').join('\n')
const markdown = [
  'Math: 2 * 3 * 4 = 24', '', 'Files: *.txt and *.md', '', 'Real *emphasis* and **bold** text.',
  'Docs at https://example.com/docs/page?a=1. Then more.', '', '- parent', '  - child', '- [x] done task', '', '---', '',
  '```js', 'console.log(1)', '```', '',
].join('\n')
const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', '*')
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return }
  let raw = ''
  req.setEncoding('utf8')
  for await (const bytes of req) raw += bytes
  const body = raw ? JSON.parse(raw) : {}
  if (req.url === '/v1/models/verify') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ model: body.model, verified: false, skipped: true })); return }
  requests.push(body)
  const last = String(body.messages?.at(-1)?.content || '')
  res.setHeader('Content-Type', 'text/event-stream')
  const send = content => res.write('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n')
  const hold = (first, rest) => {
    if (first) send(first)
    const timer = setTimeout(() => { send(rest); res.end('data: [DONE]\n\n') }, 15000)
    res.on('close', () => clearTimeout(timer))
  }
  // The first request for these waits until it is stopped; asked again, they answer at once.
  if (last.startsWith('SLOW_START') && !slowServed.has(last)) { slowServed.add(last); hold('', 'late'); return }
  if (last.startsWith('SLOW_STREAM') && !slowServed.has(last)) { slowServed.add(last); hold('PARTIAL_TEXT ', 'rest'); return }
  if (last.startsWith('SLOW_START')) { send('RECOVERED_AFTER_STOP'); res.end('data: [DONE]\n\n'); return }
  if (last === 'MARKDOWN_QA') { send(markdown); res.end('data: [DONE]\n\n'); return }
  if (last === 'REGENERATE_QA') { send('ANSWER_' + ++regenerated); res.end('data: [DONE]\n\n'); return }
  send(long(last.slice(0, 24), 40)); res.end('data: [DONE]\n\n')
})
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const js = code => window.webContents.executeJavaScript(code, true)
const button = text => `[...document.querySelectorAll('button')].find(el => el.textContent.trim() === ${JSON.stringify(text)})`
async function waitFor(code, label, tries = 150) {
  for (let i = 0; i < tries; i++) { if (await js(code)) return; await sleep(60) }
  throw new Error('Timed out: ' + label)
}
async function click(code) { await waitFor(`!!(${code}) && !(${code}).disabled`, 'clickable control ' + code); await js(`(${code}).click()`); await sleep(100) }
async function fill(selector, value) {
  await js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); })()`)
  await sleep(80)
}
async function select(selector, value) {
  await waitFor(`!!document.querySelector(${JSON.stringify(selector)}) && !document.querySelector(${JSON.stringify(selector)}).disabled`, 'selectable ' + selector)
  await js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('change', { bubbles: true })); })()`)
  await sleep(100)
}
async function screenshot(name) {
  await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  window.webContents.invalidate()
  await sleep(250)
  fs.writeFileSync(path.join(output, name), (await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG())
}
const ready = `!!document.querySelector('[data-companion-ready="true"]')`
const idle = `${ready} && document.querySelector('.companion-messages')?.getAttribute('aria-busy') === 'false'`
const busy = `document.querySelector('.companion-messages')?.getAttribute('aria-busy') === 'true'`
const tab = name => `[...document.querySelectorAll('[role="tab"]')].find(el => el.textContent.trim() === ${JSON.stringify(name)})`
const list = `(() => { const l = document.querySelector('.companion-messages'); return { top: Math.round(l.scrollTop), max: Math.round(l.scrollHeight - l.clientHeight), jump: !!document.querySelector('.companion-jump-latest button') } })()`
const lastAnswer = `[...document.querySelectorAll('.companion-message:not(.is-user)')].at(-1)`
const lastQuestion = `[...document.querySelectorAll('.companion-message.is-user')].at(-1)`
const count = selector => js(`document.querySelectorAll(${JSON.stringify(selector)}).length`)
const agentStarts = `JSON.parse(localStorage.getItem('companion-qa-api') || '[]').filter(call => call.operation === 'startAgent').map(call => call.input)`
const pasteFile = (name, content) => js(`(() => { const dt = new DataTransfer(); dt.items.add(new File([${JSON.stringify(content)}], ${JSON.stringify(name)}, { type: 'text/plain' })); document.querySelector('.companion-composer textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })) })()`)
async function sendText(text) { await fill('.companion-composer textarea', text); await click(button('Send')) }
const atBottom = state => state.max > 200 && state.top >= state.max - 2
const checks = []
const pass = label => { checks.push(label); console.log('PASS:', label) }

async function readingPosition() {
  for (let i = 0; i < 3; i++) { await sendText('Question ' + i); await waitFor(idle, 'reply ' + i) }
  await sleep(200)
  assert.ok(atBottom(await js(list)), 'the newest answer is shown after replies')
  await click(tab('Work')); await click(tab('Chat')); await sleep(300)
  assert.ok(atBottom(await js(list)), 'returning from Work opens the chat at the newest message, not the first one')
  await click(`document.querySelector('a[href="#/monitor"]')`); await click(`document.querySelector('a[href="#/"]')`); await sleep(400)
  assert.ok(atBottom(await js(list)), 'returning from another page opens the chat at the newest message')
  pass('reading position kept at the newest message across Work and other pages')
  await js(`document.querySelector('.companion-messages').scrollTop = 300`)
  await waitFor(`(${list}).jump`, 'Jump to latest after scrolling up')
  await screenshot('companion-chat-ux-jump.png')
  await click(tab('Work')); await click(tab('Chat')); await sleep(300)
  const restored = await js(list)
  assert.ok(Math.abs(restored.top - 300) <= 2 && restored.jump, 'a reader who scrolled up returns to the same place, with the button still offered')
  await click(`document.querySelector('.companion-jump-latest button')`)
  await waitFor(`(() => { const s = ${list}; return !s.jump && s.top >= s.max - 2 })()`, 'jumped to the newest message')
  pass('scrolled-up position restored after switching views; Jump to latest returns to the newest message')
}

async function stoppedAnswers() {
  await sendText('SLOW_STREAM please')
  await waitFor(`(${lastAnswer})?.textContent.includes('PARTIAL_TEXT')`, 'partial answer')
  await click(button('Stop')); await waitFor(idle, 'stopped mid-answer')
  assert.ok(await js(`!!(${lastAnswer}).querySelector('[data-message-stopped]') && (${lastAnswer}).querySelector('.companion-message-body').textContent.includes('PARTIAL_TEXT')`), 'a stopped partial answer keeps its text and is marked stopped')
  await sendText('SLOW_START please')
  await waitFor(busy, 'waiting for the first word')
  await sleep(400)
  await click(button('Stop')); await waitFor(idle, 'stopped before the first word')
  assert.equal(await js(`(${lastAnswer}).closest('.companion-message-stack').lastElementChild === (${lastAnswer})`), true, 'the question keeps an answer after an early stop')
  assert.ok(await js(`!!(${lastAnswer}).querySelector('[data-message-stopped]') && (${lastAnswer}).querySelector('.companion-message-body').textContent.trim() === ''`), 'an answer stopped before its first word shows only the stopped mark')
  await screenshot('companion-chat-ux-stopped.png')
  // The stopped mark is saved with the chat history.
  await sleep(700)
  await window.reload()
  await waitFor(`${idle} && !!(${lastAnswer})?.querySelector('[data-message-stopped]')`, 'stopped mark restored after reload')
  await click(`(${lastAnswer}).querySelector('[data-message-regenerate]')`)
  await waitFor(`${idle} && (${lastAnswer}).textContent.includes('RECOVERED_AFTER_STOP')`, 'regenerated after stop')
  assert.equal(await js(`[...document.querySelectorAll('.companion-message.is-user')].filter(el => el.textContent.includes('SLOW_START please')).length`), 1, 'regenerating does not repeat the question')
  pass('stopped answers are kept and marked (also before the first word), the mark survives a reload; Regenerate answers the stopped question again')
}

async function regenerateAndHistory() {
  await sendText('REGENERATE_QA'); await waitFor(`${idle} && (${lastAnswer}).textContent.includes('ANSWER_1')`, 'first answer')
  const before = await count('.companion-message')
  assert.equal(await js(`[...document.querySelectorAll('[data-message-regenerate]')].length`), 1, 'only the last answer offers Regenerate')
  await click(`(${lastAnswer}).querySelector('[data-message-regenerate]')`)
  await waitFor(`${idle} && (${lastAnswer}).textContent.includes('ANSWER_2')`, 'regenerated answer')
  assert.equal(await count('.companion-message'), before, 'the new answer replaces the old one')
  assert.equal(await js(`document.body.textContent.includes('ANSWER_1')`), false)
  const sent = requests.at(-1)
  assert.equal(sent.messages.at(-1).content, 'REGENERATE_QA', 'the same question is asked again')
  assert.equal(sent.messages.filter(message => message.content === 'REGENERATE_QA').length, 1, 'the question is not in its own history')
  assert.equal(sent.messages.some(message => String(message.content).includes('ANSWER_1')), false, 'the replaced answer is not in the history')
  pass('Regenerate replaces the last answer and sends the question once, without the replaced answer')
}

async function markdownDetails() {
  await sendText('MARKDOWN_QA'); await waitFor(`${idle} && !!(${lastAnswer}).querySelector('pre')`, 'markdown answer')
  const answer = `(${lastAnswer}).querySelector('.companion-message-body')`
  assert.deepEqual(await js(`[...${answer}.querySelectorAll('em')].map(el => el.textContent)`), ['emphasis'], 'multiplication and file globs are not emphasis')
  assert.deepEqual(await js(`[...${answer}.querySelectorAll('strong')].map(el => el.textContent)`), ['bold'])
  assert.deepEqual(await js(`[...${answer}.querySelectorAll('a')].map(el => el.getAttribute('href'))`), ['https://example.com/docs/page?a=1'], 'bare addresses become links without the trailing full stop')
  assert.ok(await js(`(() => { const items = [...${answer}.querySelectorAll('div[style]')]; const parent = items.find(el => el.textContent.includes('parent')), child = items.find(el => el.textContent.includes('child')); return parseFloat(child.style.paddingLeft) > parseFloat(parent.style.paddingLeft) })()`), 'nested list items stay indented')
  assert.ok(await js(`${answer}.textContent.includes('☑ done task') && !!${answer}.querySelector('hr')`), 'task items and rules')
  const copyCode = `${answer}.querySelector('pre').parentElement.querySelector('button')`
  assert.equal(await js(`(${copyCode}).getAttribute('aria-label')`), 'Copy')
  await click(copyCode)
  await waitFor(`(${copyCode}).getAttribute('aria-label') !== 'Copy'`, 'code copy feedback')
  await waitFor(`(${copyCode}).getAttribute('aria-label') === 'Copy'`, 'code copy button resets', 80)
  pass('Markdown: no false emphasis, links for bare addresses, nested lists, tasks, rules; the code copy button resets')
}

async function attachmentsFocusAndEdit() {
  await pasteFile('notes.txt', 'FILE_CONTENT_SECRET')
  await waitFor(`!!document.querySelector('.companion-attachment')`, 'attachment chip')
  assert.equal(await js(`(${button('Send')}).disabled`), false, 'files alone can be sent')
  await click(button('Send'))
  await waitFor(idle, 'attachment-only reply')
  const sent = requests.at(-1).messages.at(-1).content
  assert.ok(sent.startsWith('Please analyze the attached content.') && sent.includes('<attached-file name="notes.txt">\nFILE_CONTENT_SECRET'), 'the default request goes with the file')
  assert.equal(await js(`(${lastQuestion}).querySelector('.companion-message-body').textContent`), 'Please analyze the attached content.\n📎 notes.txt', 'the file shows by its plain name')
  assert.equal(await js(`document.querySelector('.companion-messages').textContent.includes('FILE_CONTENT_SECRET')`), false, 'file content is not shown')
  assert.equal(await js(`document.activeElement === document.querySelector('.companion-composer textarea')`), true, 'focus returns to the composer after Send')
  pass('files alone are sent with a default request; files show by name; focus stays in the composer')
  // Edit the last question: no later turns and no draft, so no confirmation.
  const before = await count('.companion-message')
  await click(`(${lastQuestion}).querySelector('[data-message-edit]')`)
  await waitFor(`document.querySelector('.companion-composer textarea').value === 'Please analyze the attached content.'`, 'question back in the composer')
  assert.equal(await count('.companion-message'), before - 2, 'the question and its answer leave the chat')
  assert.equal(await js(`[...document.querySelectorAll('.companion-attachment')].map(el => el.textContent).join()`), 'notes.txt', 'its file is attached again')
  assert.equal(await js(`document.activeElement === document.querySelector('.companion-composer textarea')`), true)
  // An earlier question with later turns, while a draft is waiting: asks first; Cancel changes nothing.
  await fill('.companion-composer textarea', 'UNSENT_DRAFT')
  const target = `[...document.querySelectorAll('.companion-message.is-user')].find(el => el.textContent.includes('REGENERATE_QA'))`
  const afterTarget = await js(`(() => { const all = [...document.querySelectorAll('.companion-message')]; return all.length - all.indexOf(${target}) - 1 })()`)
  await click(`(${target}).querySelector('[data-message-edit]')`)
  await waitFor(`!!document.querySelector('[role="dialog"]')?.textContent.includes('Editing removes the ${afterTarget} later messages from this chat and replaces your unsent text')`, 'edit confirmation')
  await screenshot('companion-chat-ux-edit-confirm.png')
  await click(`[...document.querySelectorAll('[role="dialog"] button')].find(el => el.textContent.trim() === 'Cancel')`)
  await waitFor(`!document.querySelector('[role="dialog"]')`, 'confirmation closed')
  assert.equal(await js(`document.querySelector('.companion-composer textarea').value`), 'UNSENT_DRAFT', 'Cancel keeps the draft')
  assert.equal(await count('.companion-message'), before - 2, 'Cancel keeps the chat')
  await click(`(${target}).querySelector('[data-message-edit]')`)
  await click(`[...document.querySelectorAll('[role="dialog"] button')].find(el => el.textContent.trim() === 'Confirm')`)
  await waitFor(`document.querySelector('.companion-composer textarea').value === 'REGENERATE_QA'`, 'confirmed edit')
  assert.equal(await js(`[...document.querySelectorAll('.companion-message')].some(el => el.textContent.includes('REGENERATE_QA'))`), false, 'the edited question and later turns are gone')
  await click(button('Send'))
  await waitFor(`${idle} && (${lastAnswer}).textContent.includes('ANSWER_')`, 'edited question answered')
  pass('Edit puts the question and its files back, asks before dropping later turns or a draft, and Cancel changes nothing')
}

async function composerGrowth() {
  await fill('.companion-composer textarea', '')
  const empty = await js(`document.querySelector('.companion-composer textarea').getBoundingClientRect().height`)
  await fill('.companion-composer textarea', Array.from({ length: 6 }, (_, i) => 'line ' + i).join('\n'))
  const six = await js(`document.querySelector('.companion-composer textarea').getBoundingClientRect().height`)
  await fill('.companion-composer textarea', Array.from({ length: 80 }, (_, i) => 'line ' + i).join('\n'))
  const many = await js(`(() => { const el = document.querySelector('.companion-composer textarea'); return { height: el.getBoundingClientRect().height, scrolls: el.scrollHeight > el.clientHeight + 1, max: parseFloat(getComputedStyle(el).maxHeight) } })()`)
  assert.ok(six > empty * 2, 'the composer grows with its text: ' + empty + ' → ' + six)
  assert.ok(many.height <= many.max + 1 && many.scrolls, 'long text stops growing at the limit and scrolls')
  assert.ok(atBottom(await js(list)) || (await js(list)).max <= 200, 'the newest message stays in view while the composer grows')
  await screenshot('companion-chat-ux-composer.png')
  await fill('.companion-composer textarea', '')
  pass('the composer grows with its text up to a limit, keeping the newest message in view')
}

async function agentSessions() {
  // OpenCode keeps its own session: Regenerate and Edit start a new one from the text history.
  await click(`document.querySelector('[aria-label="New chat"]')`)
  await waitFor(`${ready} && document.querySelectorAll('.companion-message').length === 0`, 'new chat')
  await select('select[aria-label="Agent"]', 'opencode')
  await sendText('AGENT_A'); await waitFor(idle, 'agent A')
  await sendText('AGENT_B'); await waitFor(idle, 'agent B')
  const [a, b] = (await js(agentStarts)).slice(-2)
  assert.equal(a.sessionId, '', 'a new chat starts a session')
  assert.ok(b.sessionId.startsWith('v2:'), 'the next message continues it')
  await click(`(${lastAnswer}).querySelector('[data-message-regenerate]')`); await waitFor(idle, 'agent regenerate')
  const again = (await js(agentStarts)).at(-1)
  assert.equal(again.prompt, 'AGENT_B')
  assert.equal(again.sessionId, '', 'Regenerate starts a new session')
  assert.deepEqual(again.history.map(message => message.content.slice(0, 7)), ['AGENT_A', 'Hello f'], 'with the text history before the question')
  await click(`(${lastQuestion}).querySelector('[data-message-edit]')`)
  await waitFor(`document.querySelector('.companion-composer textarea').value === 'AGENT_B'`, 'agent edit')
  await sendText('AGENT_C'); await waitFor(idle, 'agent C')
  const edited = (await js(agentStarts)).at(-1)
  assert.equal(edited.sessionId, '', 'the message after an edit starts a new session')
  assert.equal(edited.history.some(message => message.content.includes('AGENT_B')), false, 'without the edited turn')
  pass('Regenerate and Edit start a new agent session from the text history')
}

async function historyTitle() {
  await click(`document.querySelector('[aria-label="New chat"]')`)
  await waitFor(`${ready} && document.querySelectorAll('.companion-message').length === 0`, 'new chat for the title')
  await select('select[aria-label="Agent"]', 'chat')
  await pasteFile('report.txt', 'TITLE_FILE_CONTENT')
  await waitFor(`!!document.querySelector('.companion-attachment')`, 'attachment for the title')
  await sendText('Summarize'); await waitFor(idle, 'title reply')
  await sleep(500)
  await click(`document.querySelector('[aria-label="Conversation history"]')`)
  await waitFor(`!!document.querySelector('[data-conversation-id]')`, 'history list')
  const title = await js(`document.querySelector('[data-conversation-id] [aria-current="true"] .truncate').textContent`)
  assert.equal(title, 'Summarize 📎 report.txt', 'the history title names the file instead of quoting it')
  await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
  await sleep(300)
  pass('history titles name attached files')
}

async function layouts() {
  await window.webContents.insertCSS('*,*::before,*::after{transition:none!important;animation:none!important}')
  for (let i = 0; i < 2; i++) { await sendText('Layout ' + i); await waitFor(idle, 'layout reply ' + i) }
  await js(`document.querySelector('.companion-messages').scrollTop = 200`)
  await waitFor(`(${list}).jump`, 'jump button for screenshots')
  for (const theme of ['light', 'dark']) {
    await js(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`)
    for (const width of [1280, 540]) {
      window.setSize(width, 860); await sleep(300)
      assert.equal(await js(`document.documentElement.scrollWidth > innerWidth + 1`), false, 'no sideways page scroll at ' + width)
      const box = await js(`(() => { const b = document.querySelector('.companion-jump-latest button').getBoundingClientRect(), l = document.querySelector('.companion-messages').getBoundingClientRect(); return { inside: b.left >= l.left && b.right <= l.right && b.bottom <= l.bottom && b.top >= l.top } })()`)
      assert.ok(box.inside, 'Jump to latest sits inside the list at ' + width)
      await screenshot(`companion-chat-ux-${theme}-${width}.png`)
    }
  }
  window.setSize(1280, 860)
  pass('Jump to latest stays inside the list in light and dark themes at 1280 and 540 px')
}

async function narrowAvatar() {
  // The window can be 800 px wide; between 701 and 920 px the avatar box is 220 px tall.
  await js(`document.documentElement.dataset.theme = 'light'`)
  for (const width of [900, 820, 600]) {
    window.setSize(width, 860); await sleep(300)
    const fit = await js(`(() => { const image = document.querySelector('.companion-octopus'), name = document.querySelector('.companion-name'); if (!image || !name) return null; return { imageBottom: Math.round(image.getBoundingClientRect().bottom), nameTop: Math.round(name.getBoundingClientRect().top) } })()`)
    assert.ok(fit && fit.imageBottom <= fit.nameTop + 1, 'the default avatar stays above the name at ' + width + ' px: ' + JSON.stringify(fit))
    if (width === 820) await screenshot('companion-chat-ux-avatar-820.png')
  }
  window.setSize(1280, 860)
  pass('the default avatar no longer covers the name and status in narrow windows')
}

app.whenReady().then(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  window = new BrowserWindow({ show: false, width: 1280, height: 860, webPreferences: { offscreen: true, preload: path.join(root, 'tests/renderer/fixtures/companion-preload.cjs'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, additionalArguments: ['--companion-qa-port=' + server.address().port] } })
  window.webContents.on('console-message', (_event, level, message) => { if (level === 3) errors.push(message) })
  await window.loadFile(path.join(root, 'out/renderer/index.html'))
  await waitFor(ready, 'assistant ready')
  await select('select[aria-label="Agent"]', 'chat')
  await select('select[aria-label="Choose a model"]', 'qa-model')
  await readingPosition()
  await stoppedAnswers()
  await regenerateAndHistory()
  await markdownDetails()
  await attachmentsFocusAndEdit()
  await composerGrowth()
  await agentSessions()
  await historyTitle()
  await layouts()
  await narrowAvatar()
  assert.deepEqual(errors, [])
  fs.writeFileSync(path.join(output, 'companion-chat-ux-results.json'), JSON.stringify({ passed: true, completedAt: new Date().toISOString(), checks, errors }, null, 2))
  console.log('PASS: assistant chat interaction (' + checks.length + ' groups)')
}).catch(async error => {
  console.error(error); process.exitCode = 1
  if (window) { fs.writeFileSync(path.join(output, 'companion-chat-ux-failure.json'), JSON.stringify({ checks, errors, text: await js('document.body.innerText').catch(() => '') }, null, 2)); await screenshot('companion-chat-ux-failure.png').catch(() => {}) }
}).finally(() => { window?.destroy(); server.closeAllConnections(); server.close(); app.exit(process.exitCode || 0) })
