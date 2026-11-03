import type { RecognitionAPI, RecognitionEvent } from '@shared/recognition'

/**
 * Microphone capture for live recognition: an AudioWorklet mixes the input to mono and posts 100 ms chunks, which go
 * to the recognition worker over one-way IPC. The worklet is loaded from a Blob, so no file has to be served next to
 * the bundle. Chunks captured while the session is still starting (the models can take seconds to load the first
 * time) are kept and sent once it has started, so the beginning of what was said is not lost.
 */
const WORKLET = `class DwmPcmCapture extends AudioWorkletProcessor {
  constructor() { super(); this.size = Math.max(128, Math.round(sampleRate / 10)); this.buffer = new Float32Array(this.size); this.length = 0 }
  process(inputs) {
    const input = inputs[0]
    if (input && input.length) {
      const frames = input[0].length
      for (let i = 0; i < frames; i++) {
        let value = 0
        for (let channel = 0; channel < input.length; channel++) value += input[channel][i]
        this.buffer[this.length++] = value / input.length
        if (this.length === this.size) { this.port.postMessage(this.buffer, [this.buffer.buffer]); this.buffer = new Float32Array(this.size); this.length = 0 }
      }
    }
    return true
  }
}
registerProcessor('dwm-pcm-capture', DwmPcmCapture)`

/** At most this much audio waits for a starting session (300 chunks of 100 ms). */
const MAX_PENDING_CHUNKS = 300

export interface LiveCapture {
  readonly analyser: AnalyserNode
  /** Ends the utterance now; the current segment is made final and an `end` event follows. */
  finish(): void
  /** Stops capture and discards the session. */
  cancel(): void
  /** Releases the microphone graph after the session ended (no message to the worker). */
  close(): void
}

/** Starts capturing `stream` into a live recognition session; `onEvent` receives this session's events only. */
export async function startLiveCapture(api: RecognitionAPI, stream: MediaStream, onEvent: (event: RecognitionEvent) => void): Promise<LiveCapture> {
  const context = new AudioContext()
  let session = ''
  let closed = false
  const pending: Float32Array[] = []
  const early: RecognitionEvent[] = []
  const unsubscribe = api.onEvent(event => {
    if (closed) return
    if (!session) early.push(event)
    else if (event.session === session) onEvent(event)
  })
  let node: AudioWorkletNode | undefined
  const close = () => {
    if (closed) return
    closed = true
    unsubscribe()
    if (node) { node.port.onmessage = null; node.disconnect() }
    void context.close().catch(error => console.error('[Voice] Live capture cleanup:', error))
  }
  try {
    await context.resume()
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }))
    try { await context.audioWorklet.addModule(url) } finally { URL.revokeObjectURL(url) }
    const source = context.createMediaStreamSource(stream)
    const analyser = context.createAnalyser()
    analyser.fftSize = 1024
    source.connect(analyser)
    node = new AudioWorkletNode(context, 'dwm-pcm-capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] })
    // A silent path to the output keeps the worklet running on every platform.
    const mute = context.createGain()
    mute.gain.value = 0
    source.connect(node).connect(mute).connect(context.destination)
    node.port.onmessage = message => {
      if (closed || !(message.data instanceof Float32Array)) return
      if (session) api.audio(session, message.data)
      else if (pending.length < MAX_PENDING_CHUNKS) pending.push(message.data)
    }
    session = await api.start(context.sampleRate)
    if (closed) { void api.cancel(session).catch(() => { /* Already ended. */ }); throw new Error('Speech request cancelled') }
    for (const chunk of pending.splice(0)) api.audio(session, chunk)
    for (const event of early.splice(0)) if (event.session === session) onEvent(event)
    return {
      analyser,
      finish: () => { if (!closed) void api.finish(session).catch(error => console.error('[Voice] Finish:', error)) },
      cancel: () => {
        if (closed) return
        const id = session
        close()
        void api.cancel(id).catch(error => console.error('[Voice] Cancel:', error))
      },
      close,
    }
  } catch (error) {
    close()
    throw error
  }
}
