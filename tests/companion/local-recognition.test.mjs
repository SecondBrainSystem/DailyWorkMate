// LocalRecognitionService (src/main/companion/localRecognition.ts) against a scripted worker that speaks the
// protocol of scripts/local-recognition-worker.cjs.
import test, { before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

let LocalRecognitionService, SpeechService, runtime
const electron = {
  name: 'electron-test', setup(builder) {
    builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'test' }))
    builder.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: 'export const app = {isPackaged:false,getAppPath:()=>process.cwd()}' }))
  },
}
before(async () => {
  await mkdir(path.resolve('tmp/qa'), { recursive: true })
  runtime = await mkdtemp(path.resolve('tmp/qa/local-recognition-test-'))
  await build({ entryPoints: ['src/main/companion/localRecognition.ts'], outfile: path.join(runtime, 'service.mjs'), bundle: true, platform: 'node', format: 'esm', plugins: [electron] })
  LocalRecognitionService = (await import(pathToFileURL(path.join(runtime, 'service.mjs')).href)).LocalRecognitionService
  await build({ entryPoints: ['src/main/companion/speech.ts'], outfile: path.join(runtime, 'speech.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['axios'], plugins: [electron] })
  SpeechService = (await import(pathToFileURL(path.join(runtime, 'speech.cjs')).href)).default.SpeechService
  for (const directory of ['models/live', 'models/stt', 'models/tts', 'models/fast/espeak-ng-data', 'node_modules/sherpa-onnx-node']) await mkdir(path.join(runtime, directory), { recursive: true })
  for (const file of ['models/live/e.onnx', 'models/live/d.onnx', 'models/live/j.onnx', 'models/live/tokens.txt', 'models/vad.onnx', 'models/stt/model.onnx', 'models/stt/tokens.txt',
    'models/tts/model.onnx', 'models/tts/voices.bin', 'models/fast/model.onnx', 'models/fast/vocoder.onnx', 'models/fast/tokens.txt', 'models/fast/lexicon.txt', 'node_modules/sherpa-onnx-node/package.json']) await writeFile(path.join(runtime, file), '')
  await writeFile(path.join(runtime, 'runtime-manifest.json'), JSON.stringify({ engine: 'sherpa-onnx', platform: process.platform, arch: process.arch,
    directory: 'models/tts', file: 'model.onnx', fast: { family: 'matcha', directory: 'models/fast', file: 'model.onnx', vocoder: 'vocoder.onnx' },
    recognition: { directory: 'models/stt', file: 'model.onnx' },
    streaming: { family: 'transducer', directory: 'models/live', encoder: 'e.onnx', decoder: 'd.onnx', joiner: 'j.onnx', model: 'QA live' }, vad: { file: 'models/vad.onnx' } }))
  // Counts loads, echoes audio length as text; a 11025 Hz session crashes the worker; 'slow' delays prepare.
  await writeFile(path.join(runtime, 'worker.cjs'), `let prepares=0,session='',heard=0
process.on('message',m=>{
  if(m.op==='prepare'){prepares++;setTimeout(()=>process.send({id:m.id,status:{streaming:true,ready:true,model:'QA live',prepares,pid:process.pid}}),50);return}
  if(m.op==='transcribe'){setTimeout(()=>process.send({id:m.id,text:'batch '+m.audio.length+' '+process.pid}),m.audio.length===99?300:0);return}
  if(m.op==='start'){if(m.sampleRate===11025)process.exit(3);if(session)process.send({event:{session,type:'end',reason:'cancelled'}});session=m.session;heard=0;process.send({id:m.id,started:true});if(m.sampleRate===22050)process.send({event:{session,type:'partial',text:'words:'+m.hotwords.join('|')}});return}
  if(m.op==='audio'&&m.session===session){heard+=m.samples.length;process.send({event:{session,type:'partial',text:'heard '+heard}});return}
  if(m.op==='finish'&&m.session===session){process.send({event:{session,type:'segment',text:'final '+heard}});process.send({event:{session,type:'end',reason:'finished'}});session='';return}
  if(m.op==='cancel'&&m.session===session){process.send({event:{session,type:'end',reason:'cancelled'}});session='';return}
});process.on('disconnect',()=>process.exit());process.send({ready:true})`)
})
const create = (options = {}) => new LocalRecognitionService({ runtimeDirectory: runtime, workerPath: path.join(runtime, 'worker.cjs'), execPath: process.execPath, timeout: 3000, ...options })
const until = async (check, label, timeout = 3000) => { const end = Date.now() + timeout; while (!check()) { if (Date.now() > end) throw new Error('Timeout: ' + label); await new Promise(resolve => setTimeout(resolve, 10)) } }

test('the runtime on disk is checked without loading anything', async () => {
  const service = create()
  try {
    assert.deepEqual(await service.installed(), { streaming: true, batch: true, model: 'QA live' })
    const missing = new LocalRecognitionService({ runtimeDirectory: path.join(runtime, 'nowhere'), workerPath: path.join(runtime, 'worker.cjs'), execPath: process.execPath })
    const status = await missing.installed()
    assert.equal(status.streaming, false)
    assert.match(status.error, /companion:speech:live/)
    assert.deepEqual(await missing.prepare(), { streaming: false, ready: false, error: status.error })
  } finally { service.dispose() }
})

test('concurrent prepares share one model load', async () => {
  const service = create()
  try {
    const [first, second] = await Promise.all([service.prepare(), service.prepare()])
    assert.equal(first.prepares, 1); assert.equal(second.prepares, 1)
    assert.equal((await service.prepare()).prepares, 1, 'a loaded worker is reused')
  } finally { service.dispose() }
})

test('a live session streams partial text, then the final segment and its end', async () => {
  const service = create()
  const events = []
  try {
    const session = await service.start(48000, event => events.push(event))
    assert.match(session, /^[0-9a-f-]{36}$/)
    service.audio(session, new Float32Array(4800))
    service.audio(session, new Float32Array(4800))
    await until(() => events.some(event => event.text === 'heard 9600'), 'partials')
    service.finish(session)
    await until(() => events.some(event => event.type === 'end'), 'end')
    assert.deepEqual(events.map(event => event.type + ':' + (event.text || event.reason)), ['partial:heard 4800', 'partial:heard 9600', 'segment:final 9600', 'end:finished'])
    assert.ok(events.every(event => event.session === session))
    service.audio(session, new Float32Array(4800))
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(events.length, 4, 'audio after the end is dropped')
    assert.doesNotThrow(() => service.audio('x', new Float32Array(1)), 'unknown sessions are ignored')
  } finally { service.dispose() }
})

test('audio is validated and a new session cancels the running one', async () => {
  const service = create()
  const first = [], second = []
  try {
    const a = await service.start(16000, event => first.push(event))
    assert.throws(() => service.audio(a, new Float32Array(48_001)), /Invalid recognition audio/)
    assert.throws(() => service.audio(a, [0.1, 0.2]), /Invalid recognition audio/)
    await assert.rejects(service.start(4000, () => {}), /sample rate/)
    const b = await service.start(16000, event => second.push(event))
    assert.notEqual(a, b)
    assert.deepEqual(first, [{ session: a, type: 'end', reason: 'cancelled' }])
    service.audio(b, new Float32Array(1600))
    await until(() => second.length === 1, 'second session hears audio')
    assert.equal(first.length, 1, "the old session's later events are not delivered")
    service.cancel(b)
    await until(() => second.at(-1).type === 'end', 'cancelled')
    assert.equal(second.at(-1).reason, 'cancelled')
  } finally { service.dispose() }
})

test('the words to recognize reach the worker with each session', async () => {
  const service = create()
  const events = []
  try {
    await service.start(22050, event => events.push(event), ['Claude Code', '待办', 'x'.repeat(81), 7])
    await until(() => events.length === 1, 'words echoed')
    assert.equal(events[0].text, 'words:Claude Code|待办', 'over-long and non-text entries are dropped')
  } finally { service.dispose() }
})

test('a session without audio ends instead of hanging (closed or reloaded page)', async () => {
  const service = create({ stallTimeout: 150 })
  const events = []
  try {
    await service.start(16000, event => events.push(event))
    await until(() => events.length === 1, 'stall end', 2000)
    assert.equal(events[0].reason, 'error')
    assert.match(events[0].error, /No microphone audio/)
  } finally { service.dispose() }
})

test('a crashed worker ends the session with an error and the next session starts a new one', async () => {
  const service = create()
  const events = []
  try {
    await assert.rejects(service.start(11025, event => events.push(event)), /exited/)
    const again = []
    const session = await service.start(16000, event => again.push(event))
    service.audio(session, new Float32Array(1600))
    await until(() => again.length === 1, 'new worker hears audio')
  } finally { service.dispose() }
})

test('batch transcription survives an abandoned request, and cancelling speech output never touches recognition', async () => {
  const recognition = create()
  const speech = new SpeechService({ runtimeDirectory: runtime, execPath: process.execPath }, recognition)
  const events = []
  try {
    const first = await recognition.transcribe(new Uint8Array(48))
    const controller = new AbortController()
    const abandoned = recognition.transcribe(new Uint8Array(99), controller.signal)
    controller.abort()
    await assert.rejects(abandoned, /cancelled/)
    const second = await recognition.transcribe(new Uint8Array(48))
    assert.equal(first.split(' ')[2], second.split(' ')[2], 'the same worker answered after the abandoned request')
    const session = await recognition.start(16000, event => events.push(event))
    speech.cancel()
    recognition.audio(session, new Float32Array(1600))
    await until(() => events.length === 1, 'live session continues after speech.cancel()')
    assert.equal(events[0].type, 'partial')
    assert.equal((await speech.localStatus()).streamingAvailable, true)
  } finally { speech.dispose() }
})

test('dispose ends a running session', async () => {
  const service = create()
  const events = []
  await service.start(16000, event => events.push(event))
  service.dispose()
  assert.equal(events.at(-1).reason, 'error')
  await assert.rejects(service.prepare(), /closed/)
  await rm(path.join(runtime, 'service.mjs'), { force: true })
})
