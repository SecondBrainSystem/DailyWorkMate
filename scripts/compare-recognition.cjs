// Compares speech recognition models on the same recordings: mixed error rate over Chinese characters and English
// words, how many reference English words were recovered, and decode time. Recordings without a reference (for
// example the diagnostic recordings of real use in tmp/qa/recognition-samples) are listed side by side.
//   companion/runtime/speech/bin/node.exe scripts/compare-recognition.cjs <candidatesDir> <clipsDir>... [--models=a,b] [--out=file.json]
// Each clips folder may hold references.json ({ "file.wav": "text" }). Candidates are the extracted sherpa-onnx
// archives (folder per model); the installed runtime supplies the current models.
const path = require('node:path')
const fs = require('node:fs')
const args = process.argv.slice(2)
const option = name => args.find(arg => arg.startsWith('--' + name + '='))?.split('=').slice(1).join('=')
const positional = args.filter(arg => !arg.startsWith('--'))
const runtime = path.resolve(__dirname, '..', 'companion', 'runtime', 'speech')
const candidates = path.resolve(positional[0])
const clipDirs = positional.slice(1).map(dir => path.resolve(dir))
const sherpa = require(path.join(runtime, 'node_modules', 'sherpa-onnx-node'))
const manifest = JSON.parse(fs.readFileSync(path.join(runtime, 'runtime-manifest.json'), 'utf8'))
const now = () => Number(process.hrtime.bigint()) / 1e6
const THREADS = 4

function find(prefix) {
  const folder = fs.readdirSync(candidates).find(name => name.startsWith(prefix) && fs.existsSync(path.join(candidates, name, '.verified')))
  if (!folder) return undefined
  const outer = path.join(candidates, folder)
  const inner = fs.readdirSync(outer).find(name => fs.statSync(path.join(outer, name)).isDirectory())
  return inner ? path.join(outer, inner) : outer
}
const pick = (dir, pattern) => { const file = fs.readdirSync(dir).find(name => pattern.test(name)); if (!file) throw new Error('No ' + pattern + ' in ' + dir); return path.join(dir, file) }
const offline = modelConfig => new sherpa.OfflineRecognizer({ featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig: { numThreads: THREADS, provider: 'cpu', debug: 0, ...modelConfig } })

/** name -> () => recognize(samples, sampleRate) */
const MODELS = {
  // Exactly what the app produces: the recognition worker's live session (streaming, VAD, final pass with the built-in
  // hot words, tidying), fed in 100 ms chunks and followed by silence until the utterance ends.
  'app pipeline': () => {
    const { createWorker } = require('./local-recognition-worker.cjs')
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'shared', 'recognition.ts'), 'utf8')
    const words = [...(/DEFAULT_RECOGNITION_WORDS[^=]*=\s*\[([\s\S]*?)\]/.exec(source)?.[1] || '').matchAll(/'([^']+)'/g)].map(match => match[1])
    const worker = createWorker(runtime)
    let session = 0
    return (samples, sampleRate) => {
      const id = 'compare-' + ++session
      const segments = []
      let ended = false, utterance = ''
      const send = message => {
        if (message.event?.type === 'segment') segments.push(message.event.text)
        if (message.event?.type === 'utterance') utterance = message.event.text
        if (message.event?.type === 'end') ended = true
        if (message.error) throw new Error(message.error)
      }
      worker.handle({ id: 'start', op: 'start', session: id, sampleRate, hotwords: words }, send)
      const chunk = sampleRate / 10
      const padded = new Float32Array(samples.length + sampleRate * 2)
      padded.set(samples)
      for (let offset = 0; offset < padded.length && !ended; offset += chunk) worker.handle({ op: 'audio', session: id, samples: padded.slice(offset, offset + chunk) }, send)
      if (!ended) worker.handle({ op: 'finish', session: id }, send)
      if (utterance) return utterance
      return segments.reduce((text, segment) => !text ? segment : /[\p{Script=Han}，。？！]$/u.test(text) || /^\p{Script=Han}/u.test(segment) ? text + segment : text + ' ' + segment, '')
    }
  },
  'x-asr-160ms-stream (current)': () => {
    const live = manifest.streaming, dir = path.join(runtime, live.directory)
    const recognizer = new sherpa.OnlineRecognizer({ featConfig: { sampleRate: 16000, featureDim: 80 }, decodingMethod: 'greedy_search', enableEndpoint: 0,
      modelConfig: { transducer: { encoder: path.join(dir, live.encoder), decoder: path.join(dir, live.decoder), joiner: path.join(dir, live.joiner) }, tokens: path.join(dir, 'tokens.txt'), numThreads: 2, provider: 'cpu', debug: 0 } })
    return (samples, sampleRate) => {
      const stream = recognizer.createStream()
      const chunk = sampleRate / 10
      for (let offset = 0; offset < samples.length; offset += chunk) { stream.acceptWaveform({ sampleRate, samples: samples.subarray(offset, offset + chunk) }); while (recognizer.isReady(stream)) recognizer.decode(stream) }
      // As in the app: a segment ends after 0.5 s of silence, then 0.4 s of silent tail is decoded.
      stream.acceptWaveform({ sampleRate, samples: new Float32Array(Math.round(sampleRate * 0.9)) })
      while (recognizer.isReady(stream)) recognizer.decode(stream)
      return recognizer.getResult(stream).text
    }
  },
  'x-asr-offline': () => {
    const dir = find('sherpa-onnx-x-asr-zipformer-transducer-zh-en-punct-int8')
    return decodeWith(offline({ transducer: { encoder: pick(dir, /^encoder.*\.onnx$/), decoder: pick(dir, /^decoder.*\.onnx$/), joiner: pick(dir, /^joiner.*\.onnx$/) }, tokens: path.join(dir, 'tokens.txt') }))
  },
  'x-asr-offline-beam': () => {
    const dir = find('sherpa-onnx-x-asr-zipformer-transducer-zh-en-punct-int8')
    return decodeWith(new sherpa.OfflineRecognizer({ featConfig: { sampleRate: 16000, featureDim: 80 }, decodingMethod: 'modified_beam_search', maxActivePaths: 4,
      modelConfig: { transducer: { encoder: pick(dir, /^encoder.*\.onnx$/), decoder: pick(dir, /^decoder.*\.onnx$/), joiner: pick(dir, /^joiner.*\.onnx$/) }, tokens: path.join(dir, 'tokens.txt'), numThreads: THREADS, provider: 'cpu', debug: 0 } }))
  },
  'x-asr-offline-hotwords': () => {
    const dir = find('sherpa-onnx-x-asr-zipformer-transducer-zh-en-punct-int8')
    const hotwords = option('hotwords')
    if (!hotwords) throw new Error('Pass --hotwords=<file> (one phrase per line; Chinese characters separated by spaces)')
    if (!fs.existsSync(path.join(dir, 'bpe.vocab'))) fs.writeFileSync(path.join(dir, 'bpe.vocab'), require('./bpe-vocab.cjs').vocabulary(fs.readFileSync(path.join(dir, 'bpe.model'))).map(([piece, score]) => piece + '\t' + score).join('\n') + '\n')
    return decodeWith(new sherpa.OfflineRecognizer({ featConfig: { sampleRate: 16000, featureDim: 80 }, decodingMethod: 'modified_beam_search', maxActivePaths: 4,
      hotwordsFile: path.resolve(hotwords), hotwordsScore: Number(option('score') || 1.5),
      modelConfig: { transducer: { encoder: pick(dir, /^encoder.*\.onnx$/), decoder: pick(dir, /^decoder.*\.onnx$/), joiner: pick(dir, /^joiner.*\.onnx$/) }, tokens: path.join(dir, 'tokens.txt'),
        modelingUnit: 'bpe', bpeVocab: path.join(dir, 'bpe.vocab'), numThreads: THREADS, provider: 'cpu', debug: 0 } }))
  },
  'sensevoice-2024 (fallback)': () => {
    const dir = path.join(runtime, manifest.recognition.directory)
    return decodeWith(offline({ senseVoice: { model: path.join(dir, manifest.recognition.file), useInverseTextNormalization: 1 }, tokens: path.join(dir, 'tokens.txt') }))
  },
  'sensevoice-2025': () => {
    const dir = find('sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025')
    return decodeWith(offline({ senseVoice: { model: pick(dir, /^model.*\.onnx$/), useInverseTextNormalization: 1 }, tokens: path.join(dir, 'tokens.txt') }))
  },
  'qwen3-asr-0.6b': () => {
    const dir = find('sherpa-onnx-qwen3-asr')
    const has = name => fs.existsSync(path.join(dir, name))
    return decodeWith(offline({ qwen3Asr: { convFrontend: pick(dir, /^conv.*\.onnx$/), encoder: pick(dir, /^encoder.*\.onnx$/), decoder: pick(dir, /^decoder.*\.onnx$/),
      tokenizer: has('tokenizer') ? path.join(dir, 'tokenizer') : dir, maxTotalLen: 512, maxNewTokens: 256, temperature: 1e-6, topP: 0.8, seed: 42 } }))
  },
  'fire-red-asr2': () => {
    const dir = find('sherpa-onnx-fire-red-asr2-zh_en')
    return decodeWith(offline({ fireRedAsr: { encoder: pick(dir, /^encoder.*\.onnx$/), decoder: pick(dir, /^decoder.*\.onnx$/) }, tokens: path.join(dir, 'tokens.txt') }))
  },
  'funasr-nano': () => {
    const dir = find('sherpa-onnx-funasr-nano')
    const has = name => fs.existsSync(path.join(dir, name))
    return decodeWith(offline({ funasrNano: { encoderAdaptor: pick(dir, /^encoder.*\.onnx$/), llm: pick(dir, /^llm.*\.onnx$/), embedding: pick(dir, /^embedding.*\.onnx$/),
      tokenizer: has('Qwen3-0.6B') ? path.join(dir, 'Qwen3-0.6B') : dir, maxNewTokens: 256, temperature: 1e-6, topP: 0.8, seed: 42 } }))
  },
}
function decodeWith(recognizer) {
  return (samples, sampleRate) => {
    const stream = recognizer.createStream()
    stream.acceptWaveform({ sampleRate, samples })
    recognizer.decode(stream)
    return recognizer.getResult(stream).text
  }
}

function readWave(file) {
  const buffer = fs.readFileSync(file)
  const sampleRate = buffer.readUInt32LE(24)
  let offset = 12
  while (buffer.toString('ascii', offset, offset + 4) !== 'data') offset += 8 + buffer.readUInt32LE(offset + 4)
  const samples = new Float32Array(buffer.readUInt32LE(offset + 4) / 2)
  for (let i = 0; i < samples.length; i++) samples[i] = buffer.readInt16LE(offset + 8 + i * 2) / 32768
  return { sampleRate, samples }
}
const tokens = text => (String(text).toLowerCase().replace(/<\|[^|]*\|>/g, ' ').match(/\p{Script=Han}|[a-z0-9]+/gu) || [])
function distance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0]; row[0] = i
    for (let j = 1; j <= b.length; j++) { const saved = row[j]; row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1)); previous = saved }
  }
  return row[b.length]
}

async function main() {
  const wanted = option('models')?.split(',')
  const clips = clipDirs.flatMap(dir => {
    const references = fs.existsSync(path.join(dir, 'references.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'references.json'), 'utf8')) : {}
    return fs.readdirSync(dir).filter(file => file.endsWith('.wav')).sort().map(file => ({ name: path.basename(dir) + '/' + file, file: path.join(dir, file), reference: references[file] }))
  })
  const report = { clips: clips.map(clip => ({ name: clip.name, reference: clip.reference })), models: {} }
  for (const [name, create] of Object.entries(MODELS)) {
    if (wanted && !wanted.some(part => name.includes(part))) continue
    let recognize
    const started = now()
    try { recognize = create() } catch (error) { report.models[name] = { error: error.message }; console.log(name + ': ' + error.message); continue }
    const loadMs = Math.round(now() - started)
    let errors = 0, words = 0, english = 0, englishFound = 0, decodeMs = 0, audioSeconds = 0
    const outputs = []
    for (const clip of clips) {
      const { samples, sampleRate } = readWave(clip.file)
      const begin = now()
      const text = String(recognize(samples, sampleRate) || '').replace(/<\|[^|]*\|>/g, '').trim()
      const spent = now() - begin
      decodeMs += spent; audioSeconds += samples.length / sampleRate
      outputs.push({ text, ms: Math.round(spent) })
      if (clip.reference) {
        const ref = tokens(clip.reference), hyp = tokens(text)
        errors += distance(ref, hyp); words += ref.length
        const latin = ref.filter(token => /[a-z]/.test(token))
        english += latin.length
        const remaining = [...hyp]
        for (const word of latin) { const at = remaining.indexOf(word); if (at >= 0) { englishFound++; remaining.splice(at, 1) } }
      }
    }
    report.models[name] = { loadMs, errorRate: words ? +(errors / words * 100).toFixed(1) : null, englishRecovered: english ? +(englishFound / english * 100).toFixed(1) : null,
      realTimeFactor: +(decodeMs / 1000 / audioSeconds).toFixed(3), meanDecodeMs: Math.round(decodeMs / clips.length), rssMb: Math.round(process.memoryUsage().rss / 1048576), outputs }
    const summary = report.models[name]
    console.log(name.padEnd(30), 'error', String(summary.errorRate).padStart(5) + '%', '| English words', String(summary.englishRecovered).padStart(5) + '%', '| RTF', summary.realTimeFactor, '| mean', summary.meanDecodeMs + ' ms', '| load', loadMs + ' ms')
    recognize = undefined
    global.gc?.()
  }
  const out = option('out')
  if (out) fs.writeFileSync(path.resolve(out), JSON.stringify(report, null, 2))
}
main().catch(error => { console.error(error); process.exit(1) })
