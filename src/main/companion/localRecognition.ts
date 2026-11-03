import { app } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { RECOGNITION_MAX_CHUNK, RECOGNITION_TIMING, type RecognitionEvent, type RecognitionStatus } from '../../shared/recognition'

export interface LocalRecognitionOptions {
  runtimeDirectory?: string
  workerPath?: string
  execPath?: string
  /** Model loading and batch transcription. X-ASR takes about 9 s to load on a laptop CPU. */
  timeout?: number
  /** The worker keeps its models loaded this long after the last use. */
  idleTimeout?: number
  /** A live session that receives no audio for this long is ended (a closed or reloaded page). */
  stallTimeout?: number
  /** Diagnostic recordings: each live utterance is saved here as WAV + recognized text (newest 30 kept). */
  samplesDirectory?: string
}

interface Pending { resolve: (reply: WorkerReply) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
interface WorkerReply { id?: string; status?: RecognitionStatus; text?: unknown; started?: boolean; error?: unknown; event?: RecognitionEvent }
interface Installed { streaming: boolean; batch: boolean; model?: string; error?: string }

const missing = '本地实时语音识别资源尚未安装（npm run companion:speech:live）。 / Live speech recognition resources are missing (npm run companion:speech:live).'
const cancelled = () => new Error('Speech request cancelled')

/**
 * Local speech recognition in its own child process (scripts/local-recognition-worker.cjs), apart from speech
 * synthesis: cancelling or warming up a voice never stops recognition. Live sessions stream microphone audio and
 * report text while the user speaks; batch transcription serves runtimes without the live models.
 */
export class LocalRecognitionService {
  private worker: ChildProcess | undefined
  private requests = new Map<string, Pending>()
  private session: { id: string; listener: (event: RecognitionEvent) => void; stall?: ReturnType<typeof setTimeout> } | undefined
  private preparing: Promise<RecognitionStatus> | undefined
  private loaded: RecognitionStatus | undefined
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  private readonly directory: string
  private readonly workerPath: string
  private readonly execPath: string

  constructor(private readonly options: LocalRecognitionOptions = {}) {
    this.directory = options.runtimeDirectory || (app.isPackaged ? path.join(process.resourcesPath, 'speech-runtime') : path.join(app.getAppPath(), 'companion', 'runtime', 'speech'))
    // From source the worker runs straight from scripts/, so a change needs no runtime reinstall.
    this.workerPath = options.workerPath || (app.isPackaged ? path.join(this.directory, 'local-recognition-worker.cjs') : path.join(app.getAppPath(), 'scripts', 'local-recognition-worker.cjs'))
    this.execPath = options.execPath || path.join(this.directory, 'bin', 'node.exe')
  }

  private inside(relative: unknown): string {
    if (typeof relative !== 'string' || !relative) throw new Error('Invalid recognition manifest')
    const resolved = path.resolve(this.directory, relative)
    const rest = path.relative(this.directory, resolved)
    if (!rest || rest.startsWith('..') || path.isAbsolute(rest)) throw new Error('Invalid recognition model path')
    return resolved
  }

  /** What the runtime on disk offers; nothing is loaded. */
  async installed(): Promise<Installed> {
    try {
      const manifest = JSON.parse(await fs.readFile(path.join(this.directory, 'runtime-manifest.json'), 'utf8'))
      if (manifest.engine !== 'sherpa-onnx' || manifest.platform !== process.platform || manifest.arch !== process.arch) throw new Error('Local speech runtime does not match this device')
      await Promise.all([this.workerPath, this.execPath, path.join(this.directory, 'node_modules', 'sherpa-onnx-node', 'package.json')].map(file => fs.access(file)))
      const exists = async (files: string[]) => { try { await Promise.all(files.map(file => fs.access(file))); return true } catch { return false } }
      const live = manifest.streaming
      const directory = live?.family === 'transducer' ? this.inside(live.directory) : ''
      const streaming = !!directory && !!manifest.vad && await exists([...[live.encoder, live.decoder, live.joiner, 'tokens.txt'].map(name => path.join(directory, path.basename(String(name)))), this.inside(manifest.vad.file)])
      const batch = !!manifest.recognition && await exists([path.join(this.inside(manifest.recognition.directory), path.basename(String(manifest.recognition.file))), path.join(this.inside(manifest.recognition.directory), 'tokens.txt')])
      const final = manifest.final
      const finalDirectory = final?.family === 'transducer' ? this.inside(final.directory) : ''
      const refined = !!finalDirectory && await exists([final.encoder, final.decoder, final.joiner, 'tokens.txt'].map(name => path.join(finalDirectory, path.basename(String(name)))))
      const model = String(live?.model || 'X-ASR zh-en') + (refined ? ' + ' + String(final.model || 'X-ASR zh-en offline') : '')
      return { streaming, batch, ...(streaming ? { model } : { error: missing }) }
    } catch (error) {
      return { streaming: false, batch: false, error: error instanceof Error && !('code' in error) ? error.message : missing }
    }
  }

  /** Starts the worker and loads the live models; repeated calls share one load. */
  async prepare(): Promise<RecognitionStatus> {
    if (this.disposed) throw new Error('Local recognition is closed')
    if (this.loaded?.ready && this.worker && !this.worker.killed) { this.armIdleTimer(); return this.loaded }
    this.preparing ||= (async () => {
      const installed = await this.installed()
      if (!installed.streaming) return { streaming: false, ready: false, error: installed.error }
      const reply = await this.request({ op: 'prepare' })
      const status = reply.status && typeof reply.status === 'object' ? reply.status : { streaming: true, ready: false, error: 'Live recognition did not start' }
      this.loaded = status.ready ? status : undefined
      return status
    })().finally(() => { this.preparing = undefined; this.armIdleTimer() })
    return this.preparing
  }

  async transcribe(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength < 46 || bytes.byteLength > 7 * 1024 * 1024) throw new Error('Invalid local recording')
    const installed = await this.installed()
    if (signal?.aborted) throw cancelled()
    if (!installed.batch) throw new Error('本地语音识别资源尚未安装 / Local recognition resources are missing')
    // Abandoning a request leaves the worker running: recognition takes a fraction of a second.
    const reply = await this.request({ op: 'transcribe', audio: bytes }, signal)
    if (typeof reply.text !== 'string' || reply.text.length > 32000) throw new Error('Local recognition returned invalid text')
    return reply.text
  }

  /** Starts a live session; a session still running is cancelled first. `words` bias the final recognition pass. */
  async start(sampleRate: number, listener: (event: RecognitionEvent) => void, words: readonly string[] = []): Promise<string> {
    if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000) throw new Error('Invalid recognition sample rate')
    if (typeof listener !== 'function') throw new Error('Invalid recognition listener')
    const status = await this.prepare()
    if (!status.ready) throw new Error(status.error || missing)
    if (this.session) this.endSession(this.session.id, { reason: 'cancelled' }, true)
    const id = randomUUID()
    this.session = { id, listener }
    const record = this.options.samplesDirectory ? { directory: path.resolve(this.options.samplesDirectory), keep: 30 } : undefined
    const hotwords = Array.isArray(words) ? words.filter(word => typeof word === 'string' && word.length <= 80).slice(0, 130) : []
    try { await this.request({ op: 'start', session: id, sampleRate, timing: RECOGNITION_TIMING, hotwords, ...(record ? { record } : {}) }) }
    catch (error) { if (this.session?.id === id) this.session = undefined; throw error }
    if (this.session?.id !== id) throw cancelled()
    this.armStall()
    return id
  }

  audio(session: string, samples: Float32Array): void {
    if (!this.session || session !== this.session.id || !this.worker || this.worker.killed) return
    if (!(samples instanceof Float32Array) || samples.length === 0 || samples.length > RECOGNITION_MAX_CHUNK) throw new Error('Invalid recognition audio')
    this.armStall()
    this.worker.send({ op: 'audio', session, samples }, error => { if (error) this.crash(new Error('Local recognition worker disconnected')) })
  }

  finish(session: string): void { this.control('finish', session) }
  cancel(session: string): void { this.control('cancel', session) }

  dispose(): void {
    this.disposed = true
    clearTimeout(this.idleTimer)
    this.crash(new Error('Local recognition is closed'))
  }

  private control(op: 'finish' | 'cancel', session: string): void {
    if (!this.session || session !== this.session.id) return
    if (!this.worker || this.worker.killed) { this.endSession(session, { reason: op === 'cancel' ? 'cancelled' : 'error', ...(op === 'finish' ? { error: 'Local recognition worker is not running' } : {}) }); return }
    this.worker.send({ op, session }, error => { if (error) this.crash(new Error('Local recognition worker disconnected')) })
  }

  private endSession(id: string, end: { reason: Extract<RecognitionEvent, { type: 'end' }>['reason']; error?: string }, notifyWorker = false): void {
    const session = this.session
    if (!session || session.id !== id) return
    clearTimeout(session.stall)
    this.session = undefined
    if (notifyWorker && this.worker && !this.worker.killed) this.worker.send({ op: 'cancel', session: id }, () => { /* The worker may already be gone. */ })
    session.listener({ session: id, type: 'end', ...end })
    this.armIdleTimer()
  }

  private armStall(): void {
    const session = this.session
    if (!session) return
    clearTimeout(session.stall)
    session.stall = setTimeout(() => this.endSession(session.id, { reason: 'error', error: 'No microphone audio arrived' }, true), this.options.stallTimeout ?? 5000)
    session.stall.unref?.()
  }

  private armIdleTimer(): void {
    clearTimeout(this.idleTimer)
    const worker = this.worker
    if (!worker || this.session || this.requests.size || this.preparing) return
    this.idleTimer = setTimeout(() => { if (this.worker === worker && !this.session && !this.requests.size) this.crash(new Error('Local recognition idle')) }, this.options.idleTimeout ?? 30 * 60_000)
    this.idleTimer.unref?.()
  }

  private crash(error: Error): void {
    const worker = this.worker
    this.worker = undefined
    this.loaded = undefined
    clearTimeout(this.idleTimer)
    const requests = [...this.requests.values()]
    this.requests.clear()
    for (const pending of requests) { clearTimeout(pending.timer); pending.reject(error) }
    if (this.session) this.endSession(this.session.id, { reason: 'error', error: error.message })
    if (worker && !worker.killed) worker.kill()
  }

  private launch(): ChildProcess {
    if (this.disposed) throw new Error('Local recognition is closed')
    if (this.worker && !this.worker.killed) return this.worker
    const worker = spawn(this.execPath, [this.workerPath, this.directory], {
      env: { ...process.env }, cwd: this.directory, windowsHide: true, serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    this.worker = worker
    worker.on('message', (message: unknown) => {
      if (this.worker !== worker) return
      const reply = message as WorkerReply
      if (reply?.event && typeof reply.event === 'object') {
        const event = reply.event
        if (this.session?.id !== event.session) return
        if (event.type === 'end') this.endSession(event.session, { reason: event.reason, ...(event.error ? { error: String(event.error).slice(0, 500) } : {}) })
        else if ((event.type === 'partial' || event.type === 'segment' || event.type === 'utterance') && typeof event.text === 'string' && event.text.length <= 20000) this.session.listener(event)
        return
      }
      if (typeof reply?.id !== 'string') return
      const pending = this.requests.get(reply.id)
      if (!pending) return
      this.requests.delete(reply.id)
      clearTimeout(pending.timer)
      if (typeof reply.error === 'string') pending.reject(new Error('本地语音识别失败 / Local recognition failed: ' + reply.error.slice(0, 500)))
      else pending.resolve(reply)
      this.armIdleTimer()
    })
    worker.once('error', () => { if (this.worker === worker) this.crash(new Error('本地语音识别进程无法启动 / Cannot start the local recognition worker')) })
    worker.once('exit', code => { if (this.worker === worker) this.crash(new Error('本地语音识别进程已退出 / Local recognition worker exited (' + code + ')')) })
    return worker
  }

  private request(payload: Record<string, unknown>, signal?: AbortSignal): Promise<WorkerReply> {
    if (signal?.aborted) return Promise.reject(cancelled())
    clearTimeout(this.idleTimer)
    const worker = this.launch()
    const id = randomUUID()
    return new Promise<WorkerReply>((resolve, reject) => {
      const abort = () => { const pending = this.requests.get(id); if (!pending) return; this.requests.delete(id); clearTimeout(pending.timer); reject(cancelled()); this.armIdleTimer() }
      const timer = setTimeout(() => {
        // A worker that does not answer in time is stuck in native code: replace it.
        if (this.requests.has(id)) this.crash(new Error('本地语音识别超时 / Local recognition timed out'))
      }, this.options.timeout ?? 90_000)
      this.requests.set(id, { resolve: reply => { signal?.removeEventListener('abort', abort); resolve(reply) }, reject: error => { signal?.removeEventListener('abort', abort); reject(error) }, timer })
      signal?.addEventListener('abort', abort, { once: true })
      worker.send({ id, ...payload }, error => { if (error) this.crash(new Error('Local recognition worker disconnected')) })
    })
  }
}
