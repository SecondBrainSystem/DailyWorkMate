// Live local recognition resources, all from the official sherpa-onnx release with pinned SHA-256 digests:
//   streaming: X-ASR zh-en streaming transducer (160 ms chunks, punctuation, int8) for text while the user speaks;
//   final:     X-ASR zh-en offline transducer (punctuation, int8), which re-recognizes each finished phrase;
//   vad:       Silero VAD, which hears the pauses.
//   As a module: require('./setup-live-stt.cjs')(runtimeRoot) -> { streaming, final, vad } manifest entries.
//   As a command (npm run companion:speech:live): adds them to an existing runtime from npm run companion:speech:setup,
//   updates runtime-manifest.json, the recognition worker and the license notices.
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawnSync } = require('node:child_process')
const { Readable } = require('node:stream')
const { pipeline } = require('node:stream/promises')

const RELEASE = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/'
const ORIGIN = { origin: 'https://github.com/Gilgamesh-J/X-ASR', license: 'Apache-2.0' }
const STREAMING = {
  name: 'sherpa-onnx-x-asr-160ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05', size: '128 MB',
  sha: '8a6fca056e1a342546edd78be4d50274e2c01898e7b8ae8fc336f6410319c399',
  files: { encoder: 'encoder.int8.onnx', decoder: 'decoder.onnx', joiner: 'joiner.int8.onnx' }, extra: ['tokens.txt', 'bpe.model', 'README.md'],
  model: 'X-ASR zh-en (160 ms streaming, punctuation)',
}
const FINAL = {
  name: 'sherpa-onnx-x-asr-zipformer-transducer-zh-en-punct-int8-2026-06-03', size: '130 MB',
  sha: '5d02c36d7b44e886b7c8f0d8e051f8713acab96c264bb6ef9e718be39a6a2224',
  files: { encoder: 'encoder-epoch-99-avg-1.int8.onnx', decoder: 'decoder-epoch-99-avg-1.onnx', joiner: 'joiner-epoch-99-avg-1.int8.onnx' }, extra: ['tokens.txt', 'bpe.model', 'README.md'],
  model: 'X-ASR zh-en (offline, punctuation)',
  // Hot words need the BPE vocabulary as text, which the archive does not ship: written from bpe.model.
  vocab: true,
}
const VAD = 'silero_vad.onnx'
const VAD_SHA = '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6'

async function hash(file) { const digest = crypto.createHash('sha256'); for await (const chunk of fs.createReadStream(file)) digest.update(chunk); return digest.digest('hex') }
async function download(url, file, label) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15 * 60_000) })
  if (!response.ok || !response.body) throw new Error(label + ' download failed: HTTP ' + response.status)
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(file))
}

/** Downloads, verifies and extracts one transducer archive; returns its manifest entry. Skips work already verified. */
async function installTransducer(root, spec) {
  const directory = path.join(root, 'models', spec.name)
  const marker = path.join(directory, 'verified-model.json')
  const vocabulary = async () => {
    if (!spec.vocab) return {}
    const target = path.join(directory, 'bpe.vocab')
    const pieces = require('./bpe-vocab.cjs').vocabulary(await fsp.readFile(path.join(directory, 'bpe.model')))
    await fsp.writeFile(target, pieces.map(([piece, score]) => piece + '\t' + score).join('\n') + '\n')
    return { bpeVocab: 'bpe.vocab' }
  }
  const entry = async saved => ({ family: 'transducer', directory: 'models/' + spec.name, ...spec.files, ...await vocabulary(), model: spec.model, ...ORIGIN, ...saved })
  if (fs.existsSync(marker)) {
    const saved = JSON.parse(await fsp.readFile(marker, 'utf8'))
    const intact = saved.archiveSha256 === spec.sha && saved.files && (await Promise.all(Object.entries(saved.files).map(async ([name, digest]) => fs.existsSync(path.join(directory, name)) && await hash(path.join(directory, name)) === digest))).every(Boolean)
    if (intact) return entry({ archiveSha256: saved.archiveSha256, files: saved.files, source: saved.source })
  }
  const archive = path.join(root, spec.name + '.tar.bz2')
  console.log('[Speech] Installing ' + spec.model + ' (' + spec.size + ')...')
  await download(RELEASE + spec.name + '.tar.bz2', archive, spec.model)
  if (await hash(archive) !== spec.sha) throw new Error(spec.model + ' checksum mismatch')
  // Relative paths from the runtime folder: GNU tar (Git Bash) would read "C:\..." as a remote host.
  const tar = args => spawnSync('tar', args, { cwd: root, encoding: 'utf8', windowsHide: true })
  const listing = tar(['-tjf', path.basename(archive)])
  const entries = listing.stdout.split(/\r?\n/).filter(Boolean)
  if (listing.status !== 0 || !entries.length || entries.some(item => !item.startsWith(spec.name + '/') || path.isAbsolute(item) || /(^|[\\/])\.\.([\\/]|$)/.test(item))) throw new Error('Unsafe archive: ' + spec.name + ' ' + (listing.stderr || '').slice(0, 300))
  const details = tar(['-tvjf', path.basename(archive)])
  if (details.status !== 0 || details.stdout.split(/\r?\n/).filter(Boolean).some(line => !/^[d-]/.test(line))) throw new Error('Unsupported archive links: ' + spec.name)
  await fsp.mkdir(path.join(root, 'models'), { recursive: true })
  const wanted = [...Object.values(spec.files), ...spec.extra]
  const extracted = tar(['-xjf', path.basename(archive), '-C', 'models', ...wanted.map(name => spec.name + '/' + name)])
  if (extracted.status !== 0 || wanted.some(name => !fs.existsSync(path.join(directory, name)))) throw new Error(spec.model + ' extraction failed')
  const files = Object.fromEntries(await Promise.all([...Object.values(spec.files), 'tokens.txt'].map(async name => [name, await hash(path.join(directory, name))])))
  const result = { archiveSha256: spec.sha, files, source: RELEASE + spec.name + '.tar.bz2' }
  await fsp.writeFile(marker, JSON.stringify({ ...result, model: spec.model, ...ORIGIN }, null, 2))
  await fsp.rm(archive)
  return entry(result)
}

async function installVad(root) {
  const directory = path.join(root, 'models', 'silero-vad')
  const file = path.join(directory, VAD)
  const entry = { file: 'models/silero-vad/' + VAD, sha256: VAD_SHA, source: RELEASE + VAD, model: 'Silero VAD', origin: 'https://github.com/snakers4/silero-vad', license: 'MIT' }
  if (fs.existsSync(file) && await hash(file) === VAD_SHA) return entry
  await fsp.mkdir(directory, { recursive: true })
  console.log('[Speech] Installing Silero VAD (0.6 MB)...')
  const partial = file + '.download'
  await download(RELEASE + VAD, partial, 'Silero VAD')
  if (await hash(partial) !== VAD_SHA) { await fsp.rm(partial, { force: true }); throw new Error('Silero VAD checksum mismatch') }
  await fsp.rename(partial, file)
  return entry
}

async function install(root) {
  const [streaming, final, vad] = await Promise.all([installTransducer(root, STREAMING), installTransducer(root, FINAL), installVad(root)])
  return { streaming, final, vad }
}
module.exports = install

if (require.main === module) {
  const root = path.resolve(__dirname, '..', 'companion', 'runtime', 'speech')
  ;(async () => {
    const manifestFile = path.join(root, 'runtime-manifest.json')
    if (!fs.existsSync(manifestFile)) throw new Error('Install the local speech runtime first: npm run companion:speech:setup')
    const live = await install(root)
    await require('./setup-speech-licenses.cjs')(root)
    await fsp.copyFile(path.join(__dirname, 'local-recognition-worker.cjs'), path.join(root, 'local-recognition-worker.cjs'))
    const manifest = JSON.parse(await fsp.readFile(manifestFile, 'utf8'))
    await fsp.writeFile(manifestFile, JSON.stringify({ ...manifest, ...live }, null, 2) + '\n')
    console.log('[Speech] Live recognition ready: ' + [live.streaming.model, live.final.model, live.vad.model].join(' + '))
  })().catch(error => { console.error('[Speech]', error.message); process.exitCode = 1 })
}
