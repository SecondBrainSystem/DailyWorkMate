// Live voice input end to end, on the real path: the assistant page from the Vite dev server (React development build),
// the real recognition IPC handlers and LocalRecognitionService in this main process, the real recognition worker with
// the installed X-ASR and Silero VAD models. Only the microphone is replaced: it plays real synthesized speech.
// Measures when text appears and how soon after the end of speech a message is sent. Console warnings fail the check.
//   node node_modules/electron/cli.js scripts/check-live-voice-dev.cjs
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const { fork } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { buildSync } = require('esbuild')
const root = path.resolve(__dirname, '..')
const runtime = path.join(root, 'companion', 'runtime', 'speech')
fs.mkdirSync(path.join(root, 'tmp'), { recursive: true })
const scratch = fs.mkdtempSync(path.join(root, 'tmp', 'live-voice-dev-'))
app.setPath('userData', path.join(scratch, 'profile'))
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
buildSync({ stdin: { contents: "export { LocalRecognitionService } from './src/main/companion/localRecognition'; export { registerRecognitionHandlers } from './src/main/companion/recognitionIpc'",
  resolveDir: root, loader: 'ts' }, outfile: path.join(scratch, 'recognition.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron'] })
const { LocalRecognitionService, registerRecognitionHandlers } = require(path.join(scratch, 'recognition.cjs'))

// E: one sentence with a 0.8 s pause in the middle, so it arrives as two phrases and is then recognized as a whole.
// Spoken by a Kokoro voice: the Matcha voice slurs the "T" of "T1" (also seen in scripts/compare-recognition.cjs runs).
const VOICES = { E: { engine: 'kokoro', sid: 3 } }
const CLIPS = { A: '当前都有哪些打开的终端，发送。', B: '帮我看一下今天的待办。', D: '发送。', C: '运行测试并告诉我结果。', E: ['帮我在 T1 的 terminal 里', '运行 codex。'] }
const clips = {}
const wave = (data, rate) => {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVEfmt ', 8); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}
async function synthesize() {
  const worker = fork(path.join(runtime, 'local-speech-worker.cjs'), [], { execPath: path.join(runtime, 'bin', 'node.exe'), cwd: runtime, serialization: 'advanced', stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const pending = new Map()
  await new Promise(resolve => worker.on('message', message => {
    if (message?.ready) return resolve()
    const entry = pending.get(message?.id); if (!entry) return
    pending.delete(message.id); message.error ? entry.reject(new Error(message.error)) : entry.resolve(message)
  }))
  const call = payload => new Promise((resolve, reject) => { const id = randomUUID(); pending.set(id, { resolve, reject }); worker.send({ id, ...payload }) })
  for (const [name, text] of Object.entries(CLIPS)) {
    const parts = []
    let rate = 16000
    for (const [index, part] of [text].flat().entries()) {
      const reply = await call({ operation: 'synthesize', engine: 'fast', sid: 0, speed: 1, ...VOICES[name], text: part })
      rate = reply.sampleRate
      if (index) parts.push(Buffer.alloc(Math.round(rate * 0.8) * 2))
      parts.push(Buffer.from(reply.audio).subarray(44))
    }
    const wav = wave(Buffer.concat(parts), rate)
    let last = 0
    for (let i = 44; i < wav.length; i += 2) if (Math.abs(wav.readInt16LE(i)) > 0.02 * 32768) last = (i - 44) / 2
    clips[name] = { wav, speechEnd: last / rate }
  }
  worker.kill()
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Headers', '*')
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return }
  const clip = /^\/qa-clip\/([A-Z])$/.exec(req.url || '')?.[1]
  if (clip && clips[clip]) { res.writeHead(200, { 'Content-Type': 'audio/wav' }).end(clips[clip].wav); return }
  if (req.url === '/v1/models') { res.end(JSON.stringify({ data: [{ id: 'qa-model' }] })); return }
  if (req.url === '/v1/models/verify') { res.end(JSON.stringify({ model: 'qa-model', verified: true })); return }
  res.writeHead(404).end()
})

let window
const messages = []
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const js = code => window.webContents.executeJavaScript(code, true)
async function wait(code, label, timeout = 30000) { const end = Date.now() + timeout; while (!(await js(code))) { if (Date.now() > end) throw new Error('Timeout: ' + label); await sleep(50) } }
const prompts = () => js(`JSON.parse(localStorage.getItem('companion-qa-api') || '[]').filter(item => item.operation === 'startAgent').map(item => item.input.prompt)`)
const composer = () => js(`document.querySelector('.companion-composer textarea').value`)
const idle = `!!document.querySelector('.companion-composer-footer button[aria-label="Start speaking"]:not(:disabled)') && ![...document.querySelectorAll('.companion-composer-footer button')].some(button => button.textContent.includes('Stop'))`

/** Plays clip `name` into the microphone and records, in the page's clock, when text appears, a message is sent and the microphone closes. */
async function speak(name) {
  await wait(idle, 'ready for ' + name)
  await js(`window.qaClip = ${JSON.stringify(name)}; window.qaSpeechEnd = ${clips[name].speechEnd}; void 0`)
  await js(`(() => {
    const count = () => JSON.parse(localStorage.getItem('companion-qa-api') || '[]').filter(item => item.operation === 'startAgent').length
    const shown = () => document.querySelectorAll('.companion-message.is-user').length
    const sent0 = count(), shown0 = shown(), times = window.qaTimes = {}
    clearInterval(window.qaWatch)
    window.qaWatch = setInterval(() => {
      const now = performance.now(), area = document.querySelector('.companion-composer textarea')
      if (!times.partial && area?.dataset.livePartial) { times.partial = now; times.partialText = area.value }
      if (!times.shown && shown() > shown0) times.shown = now
      if (!times.sent && count() > sent0) times.sent = now
      if (times.partial && !times.micOff && !document.querySelector('.companion-composer-footer button[aria-label="Finish recording"]')) times.micOff = now
    }, 10)
    document.querySelector('.companion-composer-footer button[aria-label="Start speaking"]').click()
  })()`)
  await wait(`!!window.qaTimes.micOff`, 'microphone closes after ' + name, 30000)
  await sleep(300)
  const times = await js(`({ ...window.qaTimes, clipStart: window.qaClipStart })`)
  const speechEnd = times.clipStart + clips[name].speechEnd * 1000
  return { partialAfterClipStartMs: Math.round(times.partial - times.clipStart), partialBeforeSpeechEnd: times.partial < speechEnd, partialText: times.partialText,
    shownAfterSpeechEndMs: times.shown ? Math.round(times.shown - speechEnd) : null,
    sentAfterSpeechEndMs: times.sent ? Math.round(times.sent - speechEnd) : null, micOffAfterSpeechEndMs: Math.round(times.micOff - speechEnd) }
}

app.whenReady().then(async () => {
  let vite, removeHandlers, service
  try {
    await synthesize()
    const { createServer } = await import('vite')
    const react = (await import('@vitejs/plugin-react')).default
    vite = await createServer({ configFile: false, root: path.join(root, 'src/renderer'), mode: 'development', logLevel: 'error', plugins: [react()],
      resolve: { alias: { '@': path.join(root, 'src/renderer/src'), '@shared': path.join(root, 'src/shared') } }, server: { port: 0, strictPort: false, host: '127.0.0.1' } })
    await vite.listen()
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    window = new BrowserWindow({ show: false, width: 1440, height: 1000, webPreferences: {
      offscreen: true, preload: path.join(root, 'tests/renderer/fixtures/companion-preload.cjs'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      additionalArguments: ['--companion-qa-port=' + server.address().port, '--live-recognition'],
    } })
    service = new LocalRecognitionService({ runtimeDirectory: runtime, workerPath: path.join(root, 'scripts', 'local-recognition-worker.cjs'), execPath: path.join(runtime, 'bin', 'node.exe') })
    removeHandlers = registerRecognitionHandlers(window, service)
    window.webContents.on('console-message', (_event, level, message, line, source) => { if (level >= 2) messages.push({ level: level === 3 ? 'error' : 'warning', message: message.slice(0, 4000), source: source + ':' + line }) })
    window.webContents.on('render-process-gone', (_event, details) => messages.push({ level: 'error', message: 'renderer gone: ' + details.reason }))
    await window.loadURL(vite.resolvedUrls.local[0])
    await wait(`!!document.querySelector('[data-companion-ready="true"]')`, 'assistant ready', 60000)
    // The microphone: the chosen clip, 0.3 s after the microphone opens, then silence.
    await js(`navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext(); await context.resume()
      const buffer = await context.decodeAudioData(await (await fetch('http://127.0.0.1:${server.address().port}/qa-clip/' + window.qaClip)).arrayBuffer())
      const source = context.createBufferSource(); source.buffer = buffer
      const output = context.createMediaStreamDestination(); source.connect(output)
      source.start(context.currentTime + 0.3)
      window.qaClipStart = performance.now() + 300
      return output.stream
    }; void 0`)
    const loadStarted = Date.now()
    const status = await js(`window.electronAPI.recognition.prepare()`)
    assert.equal(status.ready, true, 'live models load: ' + status.error)
    const loadMs = Date.now() - loadStarted
    // useVoice checks availability 1.5 s after the page settles.
    await sleep(2000)

    const results = {}
    results.A = await speak('A')
    assert.deepEqual(await prompts(), ['当前都有哪些打开的终端'], 'a question ending in 发送 is sent at once, without the command')
    assert.ok(results.A.partialBeforeSpeechEnd, 'text appears while the clip is still playing')
    assert.ok(results.A.sentAfterSpeechEndMs < 1500, 'sent within 1.5 s of the end of speech: ' + results.A.sentAfterSpeechEndMs)
    await wait(idle, 'reply finished')

    results.B = await speak('B')
    assert.equal((await prompts()).length, 1, 'dictation without a send word is not sent')
    // 待办 and its homophone 代办 are both heard for this synthetic voice; the check is about the path, not the model.
    assert.match(await composer(), /^帮我看一下今天的[待代]办/)
    assert.ok(results.B.micOffAfterSpeechEndMs < 2500, 'the microphone closes after the utterance: ' + results.B.micOffAfterSpeechEndMs)

    results.D = await speak('D')
    assert.match((await prompts())[1], /^帮我看一下今天的[待代]办/, 'saying only 发送 sends what the composer holds')
    assert.equal(await composer(), '')
    assert.ok(results.D.sentAfterSpeechEndMs < 1500, 'sent within 1.5 s: ' + results.D.sentAfterSpeechEndMs)
    await wait(idle, 'second reply finished')

    results.C = await speak('C')
    assert.match((await prompts())[2], /^运行测试并告诉我结果/, 'a leading run word sends when the utterance ends')
    assert.ok(results.C.sentAfterSpeechEndMs < 2200, 'sent at the end of the utterance: ' + results.C.sentAfterSpeechEndMs)
    await wait(idle, 'third reply finished')

    // A pause inside the sentence: two phrases appear, then the whole utterance replaces them (no duplicated text).
    results.E = await speak('E')
    assert.equal((await prompts()).length, 3, 'no send word, nothing sent')
    const whole = await composer()
    results.E.composer = whole
    assert.match(whole, /T1/)
    assert.match(whole, /codex/i)
    assert.equal(whole.split('帮我').length, 2, 'the phrases were replaced, not repeated')

    fs.writeFileSync(path.join(scratch, 'final.png'), (await window.webContents.capturePage()).toPNG())
    console.log(JSON.stringify({ loadMs, results, prompts: await prompts() }, null, 2))
    const known = message => /Electron Security Warning|React Router Future Flag Warning/.test(message.message)
    assert.deepEqual(messages.filter(message => !known(message)), [], 'no console warnings or errors in development mode')
    console.log('Screenshots: ' + scratch)
    console.log('LIVE VOICE DEV CHECK PASSED')
    process.exitCode = 0
  } catch (error) {
    console.error('LIVE VOICE DEV CHECK FAILED:', error && error.stack || error)
    try { fs.writeFileSync(path.join(scratch, 'failure.png'), (await window.webContents.capturePage()).toPNG()) } catch {}
    try { console.error('prompts:', JSON.stringify(await prompts()), 'composer:', JSON.stringify(await composer()), 'times:', JSON.stringify(await js('window.qaTimes'))) } catch {}
    console.error(JSON.stringify(messages, null, 2))
    console.error('Scratch: ' + scratch)
    process.exitCode = 1
  } finally {
    removeHandlers?.(); service?.dispose(); server.close(); await vite?.close()
    app.exit(process.exitCode)
  }
})
