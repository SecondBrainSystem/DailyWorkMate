// Spoken send commands in the assistant chat, with the renderer served by Vite in development mode (React development
// build). The microphone is a synthetic tone, so the real recorder, WAV conversion and composer run; the fixture's
// transcribe returns the transcript set in localStorage. Every console warning or error fails the check.
//   node node_modules/electron/cli.js scripts/check-voice-send-dev.cjs
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const root = path.resolve(__dirname, '..')
fs.mkdirSync(path.join(root, 'tmp'), { recursive: true })
const scratch = fs.mkdtempSync(path.join(root, 'tmp', 'voice-send-dev-'))
app.setPath('userData', path.join(scratch, 'profile'))
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Headers', '*')
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return }
  if (req.url === '/v1/models') { res.end(JSON.stringify({ data: [{ id: 'qa-model' }] })); return }
  if (req.url === '/v1/models/verify') { res.end(JSON.stringify({ model: 'qa-model', verified: true })); return }
  res.writeHead(404).end()
})

let window
const messages = []
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const js = code => window.webContents.executeJavaScript(code, true)
async function wait(code, label, timeout = 30000) { const end = Date.now() + timeout; while (!(await js(code))) { if (Date.now() > end) throw new Error('Timeout: ' + label); await sleep(100) } }
async function fill(value) {
  await js(`(() => { const el = document.querySelector('.companion-composer textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  await sleep(120)
}
const composer = () => js(`document.querySelector('.companion-composer textarea').value`)
const prompts = () => js(`JSON.parse(localStorage.getItem('companion-qa-api') || '[]').filter(item => item.operation === 'startAgent').map(item => item.input.prompt)`)
const idle = `!!document.querySelector('.companion-composer-footer button[aria-label="Start speaking"]:not(:disabled)') && ![...document.querySelectorAll('.companion-composer-footer button')].some(button => button.textContent.includes('Stop'))`

/** Records about a second of the synthetic microphone; the fixture then returns `transcript`. */
async function speak(transcript) {
  await wait(idle, 'microphone ready')
  await js(`localStorage.setItem('companion-qa-transcript', ${JSON.stringify(transcript)})`)
  await js(`document.querySelector('.companion-composer-footer button[aria-label="Start speaking"]').click()`)
  await wait(`!!document.querySelector('.companion-composer-footer button[aria-label="Finish recording"]')`, 'recording')
  await sleep(900)
  await js(`document.querySelector('.companion-composer-footer button[aria-label="Finish recording"]').click()`)
  await wait(idle, 'transcribed and settled', 30000)
  await sleep(300)
}

app.whenReady().then(async () => {
  let vite
  try {
    const { createServer } = await import('vite')
    const react = (await import('@vitejs/plugin-react')).default
    vite = await createServer({ configFile: false, root: path.join(root, 'src/renderer'), mode: 'development', logLevel: 'error', plugins: [react()],
      resolve: { alias: { '@': path.join(root, 'src/renderer/src'), '@shared': path.join(root, 'src/shared') } }, server: { port: 0, strictPort: false, host: '127.0.0.1' } })
    await vite.listen()
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    window = new BrowserWindow({ show: false, width: 1440, height: 1000, webPreferences: {
      offscreen: true, preload: path.join(root, 'tests/renderer/fixtures/companion-preload.cjs'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      additionalArguments: ['--companion-qa-port=' + server.address().port],
    } })
    window.webContents.on('console-message', (_event, level, message, line, source) => { if (level >= 2) messages.push({ level: level === 3 ? 'error' : 'warning', message: message.slice(0, 4000), source: source + ':' + line }) })
    window.webContents.on('render-process-gone', (_event, details) => messages.push({ level: 'error', message: 'renderer gone: ' + details.reason }))
    await window.loadURL(vite.resolvedUrls.local[0])
    await wait(`!!document.querySelector('[data-companion-ready="true"]')`, 'assistant ready', 60000)
    // A steady tone stands in for the microphone, loud enough for the level meter.
    await js(`navigator.mediaDevices.getUserMedia = async () => { const context = new AudioContext(); await context.resume(); const tone = context.createOscillator(); const gain = context.createGain(); gain.gain.value = 0.3
      const output = context.createMediaStreamDestination(); tone.connect(gain).connect(output); tone.start(); return output.stream }; void 0`)
    assert.match(await js(`document.querySelector('.companion-composer-footer button[aria-label="Start speaking"]').title`), /send.*run/i, 'the microphone tooltip names the send words')

    // 1. An ordinary sentence waits in the composer, as before.
    await speak('今天有什么安排')
    assert.equal(await composer(), '今天有什么安排')
    assert.deepEqual(await prompts(), [], 'nothing is sent without a send word')

    // 2. Saying only the command sends what the composer holds.
    await speak('好的，发送。')
    await wait(`document.querySelector('.companion-messages')?.textContent.includes('CHAT_QA_COMPLETE')`, 'reply to the composer text', 30000)
    assert.deepEqual(await prompts(), ['今天有什么安排'], 'the composer text is sent without the command')
    assert.equal(await composer(), '', 'the composer is cleared like the Send button does')

    // 3. A send word set off by a comma is dropped; typed text in the composer goes first.
    await wait(idle, 'first turn finished')
    await fill('先看日程')
    await speak('帮我总结今天的待办，发送')
    await wait(`(JSON.parse(localStorage.getItem('companion-qa-api') || '[]').filter(item => item.operation === 'startAgent').length === 2)`, 'second turn sent')
    assert.equal((await prompts())[1], '先看日程 帮我总结今天的待办')

    // 3b. The reported transcript: the recognizer put the question mark after the command.
    await wait(idle, 'second turn finished')
    await speak('当前都有哪些打开的终端发送？')
    await wait(`(JSON.parse(localStorage.getItem('companion-qa-api') || '[]').filter(item => item.operation === 'startAgent').length === 3)`, 'question with a send word sent')
    assert.equal((await prompts())[2], '当前都有哪些打开的终端？')
    // 3c. Punctuation alone is not speech: nothing is added, nothing is sent.
    await wait(idle, 'question turn finished')
    await speak('.')
    assert.equal(await composer(), '')
    assert.equal((await prompts()).length, 3)

    // 4. A run word at the start is part of the instruction and stays.
    await speak('运行测试并告诉我结果')
    await wait(`(JSON.parse(localStorage.getItem('companion-qa-api') || '[]').filter(item => item.operation === 'startAgent').length === 4)`, 'run turn sent')
    assert.equal((await prompts())[3], '运行测试并告诉我结果')

    // 5. A negation keeps the text in the composer.
    await wait(idle, 'run turn finished')
    await speak('先不要发送')
    assert.equal(await composer(), '先不要发送')
    assert.equal((await prompts()).length, 4)

    // 6. Only the command with an empty composer: a notice, nothing sent.
    await fill('')
    await speak('Send.')
    assert.equal((await prompts()).length, 4)
    assert.ok(await js(`document.body.textContent.includes('nothing to send')`), 'an empty composer is reported')

    fs.writeFileSync(path.join(scratch, 'final.png'), (await window.webContents.capturePage()).toPNG())
    const known = message => /Electron Security Warning|React Router Future Flag Warning/.test(message.message)
    console.log(JSON.stringify(messages.filter(message => !known(message)), null, 2))
    assert.deepEqual(messages.filter(message => !known(message)), [], 'no console warnings or errors in development mode')
    console.log('Screenshots: ' + scratch)
    console.log('VOICE SEND DEV CHECK PASSED')
    process.exitCode = 0
  } catch (error) {
    console.error('VOICE SEND DEV CHECK FAILED:', error && error.stack || error)
    try { fs.writeFileSync(path.join(scratch, 'failure.png'), (await window.webContents.capturePage()).toPNG()) } catch {}
    console.error(JSON.stringify(messages, null, 2))
    console.error('Scratch: ' + scratch)
    process.exitCode = 1
  } finally {
    server.close(); await vite?.close()
    app.exit(process.exitCode)
  }
})
