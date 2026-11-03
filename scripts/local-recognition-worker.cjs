// Local speech recognition in its own child process, apart from speech synthesis: a long synthesis, its warmup or
// its cancellation never delays or kills recognition.
//   Live sessions: X-ASR streaming transducer (text while the user speaks) and Silero VAD (pauses end segments).
//   Batch: SenseVoiceSmall on a whole WAV recording, for runtimes without the live models.
// Started as `node local-recognition-worker.cjs <speech runtime directory>`; never on the Electron UI thread.
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const SAMPLE_RATE = 16000
/**
 * Silence decoded after a segment so the transducer emits its last word. Measured with X-ASR 160 ms: 0.4 s gives the
 * same text as 0.8 s at half the compute (scripts/check-live-recognition.cjs).
 */
const TAIL_SECONDS = 0.4
/** Audio kept before a segment's speech for the final pass. */
const PREROLL_SECONDS = 0.5
/** Utterances up to this long are re-recognized as a whole when they end. */
const MAX_UTTERANCE_SECONDS = 30

const NUMERALS = { 零: '0', 一: '1', 二: '2', 两: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9' }
/**
 * Recognizer spellings tidied for this app: spelled-out capitals become one word ("A P I" -> "API") and a single
 * letter followed by a Chinese digit becomes a name like a terminal reference ("T 一" -> "T1", "t二" -> "T2").
 */
function tidy(text) {
  return String(text || '')
    .replace(/(?<![A-Za-z])[A-Z](?: [A-Z])+(?![A-Za-z])/g, letters => letters.replace(/ /g, ''))
    .replace(/(?<![A-Za-z])([A-Za-z]) ?([零一二两三四五六七八九])(?![零一二两三四五六七八九十百千万亿])/gu, (_, letter, numeral) => letter.toUpperCase() + NUMERALS[numeral])
    .trim()
}

/**
 * Hot words for one stream, as sherpa-onnx reads them with a BPE vocabulary: phrases separated by "/", Chinese
 * characters separated by spaces (each is its own token in X-ASR), English words as typed.
 */
function hotwordString(words) {
  if (!Array.isArray(words)) return ''
  const phrases = words.filter(word => typeof word === 'string').map(word => word.replace(/[/:]/g, ' ').replace(/(\p{Script=Han})/gu, ' $1 ').replace(/\s+/g, ' ').trim())
  return [...new Set(phrases.filter(phrase => phrase && phrase.length <= 80))].slice(0, 130).join('/')
}

/**
 * One live session. `online` is a sherpa OnlineRecognizer, `vad` a sherpa Vad, `resampler` converts the input rate
 * to 16 kHz (absent when the input already is 16 kHz). Every duration is counted in samples, so behaviour does not
 * depend on how fast the machine decodes. `tap` receives the 16 kHz audio (diagnostic recordings).
 * `finalize` (optional) re-recognizes a finished segment's audio with a stronger offline model; the streaming text
 * is kept when it returns nothing.
 */
function createSession({ online, vad, resampler, tap, finalize }, timing, emit) {
  const stream = online.createStream()
  let total = 0
  let lastSpeech = 0
  let segmentStart = 0
  let segmentVoiced = false
  let sessionVoiced = false
  let partial = ''
  let ended = false
  let segmentAudio = []
  // A phrase that ended without sentence punctuation is probably a thinking pause: wait longer before ending.
  let sentenceOpen = false
  // The whole utterance from its first words, for one more final pass when it ends: phrases recognized on their own
  // lose words at their edges ("today is 礼拜二" -> "Today is."), the whole utterance does not.
  let utterance
  let utteranceLength = 0
  let segments = 0
  const seconds = samples => samples / SAMPLE_RATE
  const decode = () => { while (online.isReady(stream)) online.decode(stream) }
  const text = () => String(online.getResult(stream).text || '').trim()

  function commit() {
    stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples: new Float32Array(Math.round(TAIL_SECONDS * SAMPLE_RATE)) })
    decode()
    const streamed = text()
    online.reset(stream)
    const audio = segmentAudio
    segmentAudio = []
    partial = ''
    segmentVoiced = false
    segmentStart = total
    if (!streamed && !finalize) return
    let final = streamed
    if (finalize) {
      const length = audio.reduce((sum, chunk) => sum + chunk.length, 0)
      const joined = new Float32Array(length)
      let offset = 0
      for (const chunk of audio) { joined.set(chunk, offset); offset += chunk.length }
      try { final = String(finalize(joined) || '').trim() || streamed } catch { final = streamed }
    }
    final = tidy(final)
    if (!final) return
    segments++
    sentenceOpen = !/[。？！.?!…]["”’）)]*$/u.test(final)
    emit({ type: 'segment', text: final })
  }
  function end(reason, error) {
    if (ended) return
    ended = true
    if (finalize && utterance && segments > 1 && ['silence', 'finished', 'limit'].includes(reason)) {
      const joined = new Float32Array(utteranceLength)
      let offset = 0
      for (const chunk of utterance) { joined.set(chunk, offset); offset += chunk.length }
      let text = ''
      try { text = tidy(String(finalize(joined) || '')) } catch { /* The phrases already shown stay. */ }
      if (text) emit({ type: 'utterance', text })
    }
    emit({ type: 'end', reason, ...(error ? { error } : {}) })
  }
  return {
    get ended() { return ended },
    audio(input) {
      if (ended) return
      const samples = resampler ? resampler.resample(input) : input
      if (!samples.length) return
      tap?.(samples)
      const copy = finalize ? Float32Array.from(samples) : undefined
      if (copy) segmentAudio.push(copy)
      total += samples.length
      vad.acceptWaveform(samples)
      while (!vad.isEmpty()) vad.pop()
      if (vad.isDetected()) { lastSpeech = total; segmentVoiced = true; sessionVoiced = true }
      // undefined: not started; null: over 30 s, so a longer utterance keeps its phrases.
      if (copy && sessionVoiced && utterance !== null) {
        if (utterance === undefined) { utterance = [...segmentAudio]; utteranceLength = utterance.reduce((sum, chunk) => sum + chunk.length, 0) }
        else if (utteranceLength < MAX_UTTERANCE_SECONDS * SAMPLE_RATE) { utterance.push(copy); utteranceLength += copy.length }
        else utterance = null
      }
      // Before speech starts, keep only a short lead-in: long silence makes offline models invent words.
      if (finalize && !segmentVoiced) {
        let kept = 0
        for (let index = segmentAudio.length - 1; index >= 0; index--) { kept += segmentAudio[index].length; if (kept >= PREROLL_SECONDS * SAMPLE_RATE) { segmentAudio = segmentAudio.slice(index); break } }
      }
      stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples })
      decode()
      const current = text()
      if (current !== partial) {
        partial = current
        emit({ type: 'partial', text: tidy(current) })
        // Quiet speech the VAD missed still counts once the recognizer hears words.
        if (current && !segmentVoiced) { lastSpeech = total; segmentVoiced = true; sessionVoiced = true }
      }
      const silence = seconds(total - lastSpeech)
      if (segmentVoiced && (silence >= timing.segmentSilence || seconds(total - segmentStart) >= timing.maxSegment)) commit()
      if (seconds(total) >= timing.maxSession) { if (segmentVoiced) commit(); end('limit'); return }
      if (!sessionVoiced && seconds(total) >= timing.noSpeech) { end('nospeech'); return }
      if (sessionVoiced && !segmentVoiced && silence >= (sentenceOpen ? timing.openSentenceSilence : timing.sessionSilence)) end('silence')
    },
    finish() {
      if (ended) return
      if (segmentVoiced || partial) commit()
      end(sessionVoiced || partial ? 'finished' : 'nospeech')
    },
    cancel() { end('cancelled') },
  }
}

/**
 * Diagnostic recordings (development builds, or DAILYWORKMATE_RECOGNITION_SAMPLES): each live utterance is saved as a
 * 16 kHz WAV with its recognized segments, so recognition can be compared across models on the user's own speech.
 * Only the newest `keep` utterances are kept.
 */
function createRecorder(directory, keep) {
  const chunks = []
  let length = 0
  const segments = []
  return {
    tap(samples) { if (length < SAMPLE_RATE * 130) { chunks.push(Float32Array.from(samples)); length += samples.length } },
    event(event) { if (event.type === 'segment') segments.push({ text: event.text, endSeconds: +(length / SAMPLE_RATE).toFixed(2) }) },
    save(reason, model) {
      if (!length) return
      fs.mkdirSync(directory, { recursive: true })
      const name = new Date().toISOString().replace(/[:.]/g, '-')
      const wav = Buffer.alloc(44 + length * 2)
      wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
      wav.writeUInt32LE(SAMPLE_RATE, 24); wav.writeUInt32LE(SAMPLE_RATE * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(length * 2, 40)
      let offset = 44
      for (const chunk of chunks) for (const value of chunk) { wav.writeInt16LE(Math.round(Math.max(-1, Math.min(1, value)) * 32767), offset); offset += 2 }
      fs.writeFileSync(path.join(directory, name + '.wav'), wav)
      fs.writeFileSync(path.join(directory, name + '.json'), JSON.stringify({ model, reason, seconds: +(length / SAMPLE_RATE).toFixed(2), segments }, null, 2))
      const saved = fs.readdirSync(directory).filter(file => file.endsWith('.wav')).sort()
      for (const old of saved.slice(0, Math.max(0, saved.length - keep))) for (const file of [old, old.replace(/\.wav$/, '.json')]) fs.rmSync(path.join(directory, file), { force: true })
    },
  }
}

/** Same values as RECOGNITION_TIMING in src/shared/recognition.ts; the main process sends those. */
const DEFAULT_TIMING = { segmentSilence: 0.5, sessionSilence: 1.2, openSentenceSilence: 2.5, noSpeech: 12, maxSegment: 25, maxSession: 120 }
function timingFrom(input) {
  const result = { ...DEFAULT_TIMING }
  for (const key of Object.keys(DEFAULT_TIMING)) {
    const value = input?.[key]
    if (Number.isFinite(value) && value > 0 && value <= 600) result[key] = value
  }
  return result
}

function threads(wanted) { return Math.max(1, Math.min(wanted, os.availableParallelism?.() || os.cpus().length)) }

function createWorker(root) {
  let sherpa
  let manifest
  let live
  let offline
  let session
  let sessionId = ''
  const load = () => {
    sherpa ||= require(path.join(root, 'node_modules', 'sherpa-onnx-node'))
    manifest ||= JSON.parse(fs.readFileSync(path.join(root, 'runtime-manifest.json'), 'utf8'))
    return { sherpa, manifest }
  }
  const inside = relative => {
    if (typeof relative !== 'string' || !relative) throw new Error('Invalid recognition manifest')
    const resolved = path.resolve(root, relative)
    const rest = path.relative(root, resolved)
    if (!rest || rest.startsWith('..') || path.isAbsolute(rest)) throw new Error('Invalid recognition model path')
    return resolved
  }
  const file = (directory, name) => {
    if (typeof name !== 'string' || !name || path.basename(name) !== name) throw new Error('Invalid recognition manifest')
    return path.join(directory, name)
  }
  function liveModels() {
    if (live) return live
    const { sherpa, manifest } = load()
    const model = manifest.streaming
    if (!model || model.family !== 'transducer' || !manifest.vad) throw new Error('Live recognition resources are missing')
    const directory = inside(model.directory)
    live = {
      online: new sherpa.OnlineRecognizer({
        featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
        modelConfig: { transducer: { encoder: file(directory, model.encoder), decoder: file(directory, model.decoder), joiner: file(directory, model.joiner) },
          tokens: file(directory, 'tokens.txt'), numThreads: threads(2), provider: 'cpu', debug: 0 },
        decodingMethod: 'greedy_search', enableEndpoint: 0,
      }),
      vad: new sherpa.Vad({ sileroVad: { model: inside(manifest.vad.file), threshold: 0.5, minSilenceDuration: 0.1, minSpeechDuration: 0.1, windowSize: 512, maxSpeechDuration: 30 },
        sampleRate: SAMPLE_RATE, numThreads: 1, provider: 'cpu', debug: 0 }, 30),
      model: model.model || 'X-ASR zh-en',
      ...finalModel(sherpa, manifest.final),
    }
    return live
  }
  /**
   * The offline model that re-recognizes each finished phrase, with beam search and hot words. Measured on mixed
   * Chinese-English speech (scripts/compare-recognition.cjs): 11.2% errors and 79.6% of English words recovered,
   * against 23% and 62% for the 160 ms streaming model alone, in about 80 ms per phrase. Without its BPE vocabulary
   * (bpe.vocab, written at setup) it runs without hot words; without the model, the streaming text is final.
   */
  function finalModel(sherpa, model) {
    if (!model || model.family !== 'transducer') return {}
    try {
      const directory = inside(model.directory)
      const vocab = typeof model.bpeVocab === 'string' && fs.existsSync(path.join(directory, path.basename(model.bpeVocab))) ? file(directory, model.bpeVocab) : ''
      const recognizer = new sherpa.OfflineRecognizer({ featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 }, decodingMethod: 'modified_beam_search', maxActivePaths: 4, hotwordsScore: 1.5, modelConfig: {
        transducer: { encoder: file(directory, model.encoder), decoder: file(directory, model.decoder), joiner: file(directory, model.joiner) },
        tokens: file(directory, 'tokens.txt'), numThreads: threads(4), provider: 'cpu', debug: 0, ...(vocab ? { modelingUnit: 'bpe', bpeVocab: vocab } : {}),
      } })
      const finalize = (samples, hotwords) => {
        if (samples.length < SAMPLE_RATE * 0.2) return ''
        const stream = vocab && hotwords ? recognizer.createStream(hotwords) : recognizer.createStream()
        stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples })
        recognizer.decode(stream)
        return String(recognizer.getResult(stream).text || '').trim()
      }
      return { finalize, finalModel: model.model || 'X-ASR zh-en offline' }
    } catch (error) {
      // Live text still works with the streaming model alone.
      return { finalError: error instanceof Error ? error.message : 'Final recognition model failed to load' }
    }
  }
  function status() {
    try {
      const models = liveModels()
      return { streaming: true, ready: true, model: models.finalModel ? models.model + ' + ' + models.finalModel : models.model, ...(models.finalError ? { error: models.finalError } : {}) }
    }
    catch (error) {
      const message = error instanceof Error ? error.message : 'Live recognition failed to load'
      let installed = false
      try { installed = !!load().manifest.streaming } catch { /* reported below */ }
      return { streaming: installed, ready: false, error: message }
    }
  }
  function recognize(bytes) {
    const buffer = Buffer.from(bytes)
    // The renderer sends a canonical PCM16 mono WAV, so no codec, temp file or network is needed.
    if (buffer.length < 46 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 16) !== 'WAVEfmt '
      || buffer.readUInt32LE(16) !== 16 || buffer.readUInt16LE(20) !== 1 || buffer.readUInt16LE(22) !== 1
      || buffer.readUInt16LE(34) !== 16 || buffer.toString('ascii', 36, 40) !== 'data') throw new Error('Local recognition requires PCM16 mono WAV')
    const sampleRate = buffer.readUInt32LE(24)
    const length = buffer.readUInt32LE(40)
    if (sampleRate < 8000 || sampleRate > 96000 || length % 2 || length + 44 !== buffer.length || length / 2 / sampleRate > 35) throw new Error('Recording must be at most 35 seconds')
    const samples = new Float32Array(length / 2)
    for (let i = 0; i < samples.length; i++) samples[i] = buffer.readInt16LE(44 + i * 2) / 32768
    if (!offline) {
      const { sherpa, manifest } = load()
      if (!manifest.recognition) throw new Error('Local recognition resources are missing')
      const directory = inside(manifest.recognition.directory)
      offline = new sherpa.OfflineRecognizer({ featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 }, modelConfig: {
        senseVoice: { model: file(directory, manifest.recognition.file), useInverseTextNormalization: 1 },
        tokens: path.join(directory, 'tokens.txt'), numThreads: threads(4), provider: 'cpu', debug: false,
      } })
    }
    const stream = offline.createStream()
    stream.acceptWaveform({ sampleRate, samples })
    offline.decode(stream)
    return offline.getResult(stream).text.replace(/<\|[^|]+\|>/g, '').trim()
  }
  function handle(message, send) {
    const id = message?.id
    const fail = error => send({ id, error: error instanceof Error ? error.message.slice(0, 500) : 'Local recognition failed' })
    try {
      switch (message?.op) {
        case 'prepare': send({ id, status: status() }); return
        case 'transcribe':
          if (!(message.audio instanceof Uint8Array) || message.audio.byteLength > 7 * 1024 * 1024) throw new Error('Invalid local recording')
          send({ id, text: recognize(message.audio) }); return
        case 'start': {
          if (typeof message.session !== 'string' || !Number.isInteger(message.sampleRate) || message.sampleRate < 8000 || message.sampleRate > 96000) throw new Error('Invalid recognition session')
          session?.cancel()
          const models = liveModels()
          models.vad.reset()
          const current = message.session
          sessionId = current
          const record = message.record
          const recorder = record && typeof record.directory === 'string' && path.isAbsolute(record.directory)
            ? createRecorder(record.directory, Math.min(100, Math.max(1, Number(record.keep) || 30))) : undefined
          const hotwords = hotwordString(message.hotwords)
          const finalize = models.finalize ? samples => models.finalize(samples, hotwords) : undefined
          session = createSession({ online: models.online, vad: models.vad, resampler: message.sampleRate === SAMPLE_RATE ? undefined : new sherpa.LinearResampler(message.sampleRate, SAMPLE_RATE), tap: recorder?.tap, finalize },
            timingFrom(message.timing), event => {
              recorder?.event(event)
              if (event.type === 'end' && recorder) { try { recorder.save(event.reason, models.model) } catch { /* A diagnostic recording never affects recognition. */ } }
              send({ event: { session: current, ...event } })
            })
          send({ id, started: true }); return
        }
        case 'audio':
          if (message.session !== sessionId || !session || session.ended) return
          if (!(message.samples instanceof Float32Array) || message.samples.length > 48_000) throw new Error('Invalid recognition audio')
          session.audio(message.samples); return
        case 'finish': if (message.session === sessionId) session?.finish(); return
        case 'cancel': if (message.session === sessionId) session?.cancel(); return
        default: throw new Error('Unknown recognition request')
      }
    } catch (error) {
      if (id !== undefined) { fail(error); return }
      // Audio and control messages carry no id: a failure ends the live session instead.
      if (session && !session.ended && message?.session === sessionId) {
        session = undefined
        send({ event: { session: sessionId, type: 'end', reason: 'error', error: error instanceof Error ? error.message.slice(0, 500) : 'Local recognition failed' } })
      }
    }
  }
  return { handle }
}

module.exports = { createSession, createWorker, timingFrom, tidy, hotwordString, SAMPLE_RATE, TAIL_SECONDS }

if (require.main === module) {
  const worker = createWorker(path.resolve(process.argv[2] || __dirname))
  process.on('message', message => worker.handle(message, reply => process.send?.(reply)))
  process.on('disconnect', () => process.exit())
  process.send?.({ ready: true })
}
