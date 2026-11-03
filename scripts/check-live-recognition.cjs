// Live recognition with the installed models: the recognition worker's real session logic (X-ASR + Silero VAD) fed
// in 100 ms chunks at 48 kHz, like the microphone path. Reports when text appears, when each segment becomes final
// relative to the end of speech, the per-chunk compute time, and the text.
//   companion/runtime/speech/bin/node.exe scripts/check-live-recognition.cjs [runtimeDir]
const path = require('node:path')
const fs = require('node:fs')
const assert = require('node:assert/strict')
const { fork } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { createWorker } = require('./local-recognition-worker.cjs')

const runtime = path.resolve(process.argv[2] || path.join(__dirname, '..', 'companion', 'runtime', 'speech'))
const INPUT_RATE = 48000
const now = () => Number(process.hrtime.bigint()) / 1e6

function readWave(buffer) {
  const sampleRate = buffer.readUInt32LE(24)
  let offset = 12
  while (buffer.toString('ascii', offset, offset + 4) !== 'data') offset += 8 + buffer.readUInt32LE(offset + 4)
  const samples = new Float32Array(buffer.readUInt32LE(offset + 4) / 2)
  for (let i = 0; i < samples.length; i++) samples[i] = buffer.readInt16LE(offset + 8 + i * 2) / 32768
  return { sampleRate, samples }
}
function upsample({ sampleRate, samples }, rate) {
  const ratio = rate / sampleRate
  const output = new Float32Array(Math.floor(samples.length * ratio))
  for (let i = 0; i < output.length; i++) {
    const position = i / ratio, index = Math.floor(position), fraction = position - index
    output[i] = samples[index] * (1 - fraction) + (samples[Math.min(index + 1, samples.length - 1)] || 0) * fraction
  }
  return output
}
function speechBounds(samples, rate) {
  let first = -1, last = 0
  for (let i = 0; i < samples.length; i++) if (Math.abs(samples[i]) > 0.02) { last = i; if (first < 0) first = i }
  return { start: first / rate, end: last / rate }
}

async function ttsClips(texts) {
  const worker = fork(path.join(runtime, 'local-speech-worker.cjs'), [], { execPath: process.execPath, cwd: runtime, serialization: 'advanced', stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const pending = new Map()
  await new Promise(resolve => worker.on('message', message => {
    if (message?.ready) return resolve()
    const entry = pending.get(message?.id); if (!entry) return
    pending.delete(message.id); message.error ? entry.reject(new Error(message.error)) : entry.resolve(message)
  }))
  const call = payload => new Promise((resolve, reject) => { const id = randomUUID(); pending.set(id, { resolve, reject }); worker.send({ id, ...payload }) })
  const clips = []
  for (const text of texts) clips.push({ name: text, ...readWave(Buffer.from((await call({ operation: 'synthesize', engine: 'fast', sid: 0, speed: 1, text })).audio)) })
  worker.kill()
  return clips
}

async function main() {
  const worker = createWorker(runtime)
  let events = []
  const send = message => { if (message.event) events.push({ ...message.event, at: now() }); else replies.push(message) }
  const replies = []
  let started = now()
  worker.handle({ id: 'p', op: 'prepare' }, send)
  const status = replies.pop().status
  const loadMs = Math.round(now() - started)
  assert.equal(status.ready, true, 'live models load: ' + status.error)

  const xasrTests = path.join(runtime, 'models', 'sherpa-onnx-x-asr-160ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05', 'test_wavs')
  const clips = [
    ...await ttsClips(['当前都有哪些打开的终端，发送。', '帮我总结一下今天的待办事项，然后发送。', '发送。', '运行测试并告诉我结果。']),
    ...(fs.existsSync(xasrTests) ? fs.readdirSync(xasrTests).sort().map(file => ({ name: 'X-ASR sample ' + file, ...readWave(fs.readFileSync(path.join(xasrTests, file))) })) : []),
  ]
  // A noisy room: the first sentence again with steady background noise about 34 dB below full scale.
  const noisy = { ...clips[0], name: clips[0].name + ' (background noise)', samples: clips[0].samples.map(value => value + (Math.random() * 2 - 1) * 0.02) }
  clips.push(noisy)

  const results = []
  for (const clip of clips) {
    const bounds = speechBounds(clip.samples, clip.sampleRate)
    const input = upsample(clip, INPUT_RATE)
    const padded = new Float32Array(input.length + INPUT_RATE * 4)
    padded.set(input)
    if (clip === noisy) for (let i = input.length; i < padded.length; i++) padded[i] = (Math.random() * 2 - 1) * 0.02
    events = []
    worker.handle({ id: 's', op: 'start', session: 'qa', sampleRate: INPUT_RATE }, send)
    assert.equal(replies.pop().started, true)
    const chunk = INPUT_RATE / 10
    let fed = 0, worst = 0, total = 0, chunks = 0
    for (let offset = 0; offset < padded.length && !events.some(event => event.type === 'end'); offset += chunk) {
      started = now()
      worker.handle({ op: 'audio', session: 'qa', samples: padded.slice(offset, offset + chunk) }, message => send({ ...message, audioTime: (offset + chunk) / INPUT_RATE }))
      const spent = now() - started
      worst = Math.max(worst, spent); total += spent; chunks++
      fed = (offset + chunk) / INPUT_RATE
      for (const event of events) event.audioTime ??= fed
    }
    const partials = events.filter(event => event.type === 'partial' && event.text)
    const segments = events.filter(event => event.type === 'segment')
    const end = events.find(event => event.type === 'end')
    results.push({ clip: clip.name, speech: [+bounds.start.toFixed(2), +bounds.end.toFixed(2)],
      firstTextAfterSpeechStartMs: partials[0] ? Math.round((partials[0].audioTime - bounds.start) * 1000) : null,
      segments: segments.map(event => ({ text: event.text, afterSpeechEndMs: Math.round((event.audioTime - bounds.end) * 1000) })),
      end: end && { reason: end.reason, afterSpeechEndMs: Math.round((end.audioTime - bounds.end) * 1000) },
      chunkComputeMs: { mean: +(total / chunks).toFixed(1), max: Math.round(worst) } })
  }
  console.log(JSON.stringify({ runtime, loadMs, model: status.model, results }, null, 2))
  const short = results.find(result => result.clip === '发送。')
  assert.match(short.segments.map(segment => segment.text).join(''), /发送/, 'a short command is recognized')
  for (const result of results.slice(0, 4)) {
    assert.ok(result.segments.length, result.clip + ': a segment is produced')
    assert.ok(result.segments.at(-1).afterSpeechEndMs < 1200, result.clip + ': the last segment is final within 1.2 s of the end of speech')
  }
  console.log('LIVE RECOGNITION CHECK PASSED')
}
main().catch(error => { console.error('LIVE RECOGNITION CHECK FAILED:', error.stack || error); process.exit(1) })
