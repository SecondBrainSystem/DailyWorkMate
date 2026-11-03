// The live session logic of scripts/local-recognition-worker.cjs with stand-ins for the recognizer and the VAD.
// Durations are counted in samples, so these tests are exact.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createSession, timingFrom, tidy, hotwordString, SAMPLE_RATE } = require('../../scripts/local-recognition-worker.cjs')
const { vocabulary } = require('../../scripts/bpe-vocab.cjs')

test('recognizer spellings are tidied: spelled capitals and terminal references', () => {
  assert.equal(tidy('这个 A P I 的 response 有问题。'), '这个 API 的 response 有问题。')
  assert.equal(tidy('帮我在 T 一的 terminal 里运行 codex。'), '帮我在 T1的 terminal 里运行 codex。')
  assert.equal(tidy('发到 t二'), '发到 T2')
  // Not a reference: a letter inside a word, or a larger number.
  assert.equal(tidy('app 一下'), 'app 一下')
  assert.equal(tidy('T一百个'), 'T一百个')
  assert.equal(tidy('I am here'), 'I am here')
})

test('hot words are written the way the BPE vocabulary encodes them', () => {
  assert.equal(hotwordString(['Claude Code', '待办', 'DailyToDo', 'a/b:c', 'Claude Code', '', 42]), 'Claude Code/待 办/DailyToDo/a b c')
  assert.equal(hotwordString(undefined), '')
})

test('the BPE vocabulary is read from a SentencePiece model', () => {
  // ModelProto { pieces: [{ piece: "<blk>", score: 0 }, { piece: "▁hi", score: -1.5 }], trainer_spec: {...} }
  const piece = (text, score) => { const bytes = Buffer.from(text); const body = Buffer.concat([Buffer.from([0x0a, bytes.length]), bytes, Buffer.from([0x15]), Buffer.alloc(4), Buffer.from([0x18, 0x01])]); body.writeFloatLE(score, bytes.length + 3); return Buffer.concat([Buffer.from([0x0a, body.length]), body]) }
  const model = Buffer.concat([piece('<blk>', 0), piece('▁hi', -1.5), Buffer.from([0x12, 0x02, 0x08, 0x01])])
  assert.deepEqual(vocabulary(model), [['<blk>', 0], ['▁hi', -1.5]])
})
const TIMING = timingFrom({})
const CHUNK = SAMPLE_RATE / 10

/** A recognizer that writes one character per loud chunk it hears; `heard` is false for audio it cannot decode. */
function fakes({ vadHears = true, recognizerHears = true } = {}) {
  let loud = false
  const vad = { acceptWaveform: samples => { loud = vadHears && samples.some(value => Math.abs(value) > 0.1) }, isEmpty: () => true, pop() {}, isDetected: () => loud }
  const online = {
    createStream: () => ({ text: '', acceptWaveform({ samples }) { if (recognizerHears && samples.some(value => Math.abs(value) > 0.1)) this.text += '字' } }),
    isReady: () => false, decode() {}, getResult: stream => ({ text: stream.text }), reset: stream => { stream.text = '' },
  }
  return { vad, online }
}
const speech = seconds => Array.from({ length: Math.round(seconds * 10) }, () => new Float32Array(CHUNK).fill(0.5))
const silence = seconds => Array.from({ length: Math.round(seconds * 10) }, () => new Float32Array(CHUNK))

function run(chunks, options = {}) {
  const events = []
  let fed = 0
  const session = createSession({ ...fakes(options), resampler: options.resampler, finalize: options.finalize }, TIMING, event => events.push({ ...event, at: +(fed / 10).toFixed(1) }))
  for (const chunk of chunks) { if (session.ended) break; fed++; session.audio(chunk) }
  return { events, session }
}
/** A final pass that finishes the sentence, as X-ASR offline does with punctuation. */
const sentence = () => '一句话。'

test('text arrives while speaking; a pause makes the segment final; a longer pause ends the utterance', () => {
  const { events } = run([...speech(1), ...silence(3)], { finalize: sentence })
  const partials = events.filter(event => event.type === 'partial')
  assert.equal(partials[0].at, 0.1, 'the first word shows after the first chunk')
  assert.equal(partials.at(-1).text, '字'.repeat(10))
  const segment = events.find(event => event.type === 'segment')
  assert.deepEqual(segment, { type: 'segment', text: '一句话。', at: 1.5 }, 'final after 0.5 s of silence')
  assert.deepEqual(events.at(-1), { type: 'end', reason: 'silence', at: 2.2 }, 'a finished sentence ends the utterance after 1.2 s of silence')
})

test('after a phrase without sentence punctuation (a thinking pause) the utterance waits 2.5 s', () => {
  const { events } = run([...speech(1), ...silence(2), ...speech(0.5), ...silence(3)])
  assert.deepEqual(events.filter(event => event.type === 'segment').map(event => event.text), ['字'.repeat(10), '字'.repeat(5)], 'the 2 s pause did not end it')
  assert.deepEqual(events.at(-1), { type: 'end', reason: 'silence', at: 6 }, 'ended 2.5 s after the last words')
})

test('a short pause inside the utterance splits segments but does not end it', () => {
  const { events } = run([...speech(0.5), ...silence(0.7), ...speech(0.5), ...silence(3)])
  assert.deepEqual(events.filter(event => event.type === 'segment').map(event => event.text), ['字'.repeat(5), '字'.repeat(5)])
  assert.equal(events.filter(event => event.type === 'end').length, 1)
  assert.equal(events.at(-1).reason, 'silence')
})

test('nothing said ends the session as no speech after 12 s', () => {
  const { events } = run(silence(13))
  assert.deepEqual(events, [{ type: 'end', reason: 'nospeech', at: 12 }])
})

test('finishing while speaking makes the current segment final first', () => {
  const { events, session } = run(speech(0.8))
  session.finish()
  assert.deepEqual(events.slice(-2).map(event => event.type + ':' + (event.text || event.reason)), ['segment:' + '字'.repeat(8), 'end:finished'])
  session.audio(new Float32Array(CHUNK).fill(0.5))
  assert.equal(events.at(-1).reason, 'finished', 'audio after the end is ignored')
})

test('a long monologue is cut into segments of at most 25 s', () => {
  const { events } = run(speech(26))
  const segment = events.find(event => event.type === 'segment')
  assert.equal(segment.at, 25)
  assert.equal(segment.text.length, 250)
})

test('quiet speech the VAD misses still counts once the recognizer hears words', () => {
  const { events } = run([...speech(1), ...silence(4)], { vadHears: false })
  assert.ok(events.some(event => event.type === 'segment'))
  assert.equal(events.at(-1).reason, 'silence')
})

test('durations are measured after resampling to 16 kHz', () => {
  const resampler = { resample: samples => samples.subarray(0, samples.length / 3) }
  const chunk48 = loud => new Float32Array(CHUNK * 3).fill(loud ? 0.5 : 0)
  const { events } = run([...Array.from({ length: 10 }, () => chunk48(true)), ...Array.from({ length: 30 }, () => chunk48(false))], { resampler })
  assert.equal(events.find(event => event.type === 'segment').at, 1.5)
})

test('a final pass re-recognizes each segment from its own audio, with a short lead-in only', () => {
  const lengths = []
  const finalize = audio => { lengths.push(audio.length); return audio.length > 1000 ? '最终文本' : '' }
  const events = []
  const session = createSession({ ...fakes(), finalize }, TIMING, event => events.push(event))
  for (const chunk of [...silence(3), ...speech(1), ...silence(0.6), ...speech(0.3), ...silence(2)]) session.audio(chunk)
  const segments = events.filter(event => event.type === 'segment').map(event => event.text)
  assert.deepEqual(segments, ['最终文本', '最终文本'])
  // 3 s of silence before speaking is cut to the 0.5 s lead-in: 0.5 + 1 + 0.5 s of audio.
  assert.equal(lengths[0], 2 * SAMPLE_RATE)
})

test('the streaming text is kept when the final pass returns nothing or fails', () => {
  for (const finalize of [() => '', () => { throw new Error('native failure') }]) {
    const events = []
    const session = createSession({ ...fakes(), finalize }, TIMING, event => events.push(event))
    for (const chunk of [...speech(0.5), ...silence(2)]) session.audio(chunk)
    assert.deepEqual(events.filter(event => event.type === 'segment').map(event => event.text), ['字'.repeat(5)])
  }
})

test('an utterance of several phrases is recognized once more as a whole when it ends', () => {
  const heard = []
  const finalize = audio => { heard.push(audio.length); return heard.length <= 2 ? '片段' + heard.length : '整句' }
  const { events } = run([...speech(1), ...silence(0.7), ...speech(1), ...silence(3)], { finalize })
  assert.deepEqual(events.filter(event => event.type !== 'partial').map(event => event.type + ':' + (event.text || event.reason)), ['segment:片段1', 'segment:片段2', 'utterance:整句', 'end:silence'])
  // From the first words (nothing before them here): 1 s + 0.7 s pause + 1 s + the 2.5 s before the end (no sentence punctuation).
  assert.equal(heard[2], 5.2 * SAMPLE_RATE)
})

test('a single phrase, a cancelled utterance or one over 30 s gets no whole-utterance pass', () => {
  for (const [chunks, cancel] of [[[...speech(1), ...silence(4)], false], [[...speech(1), ...silence(0.7), ...speech(1)], true], [[...speech(20), ...silence(0.7), ...speech(12), ...silence(4)], false]]) {
    const passes = []
    const finalize = audio => { passes.push(audio.length); return '文本' }
    const { events, session } = run(chunks, { finalize })
    if (cancel) session.cancel()
    assert.equal(events.filter(event => event.type === 'utterance').length, 0)
  }
})

test('timing from the main process is validated', () => {
  assert.deepEqual(timingFrom({ segmentSilence: -1, sessionSilence: 'x', noSpeech: 9999, maxSegment: 10 }), { ...TIMING, maxSegment: 10 })
})
