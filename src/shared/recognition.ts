/**
 * Live local speech recognition: the renderer streams microphone audio to a dedicated recognition worker
 * (X-ASR streaming transducer for text, Silero VAD for pauses) and receives text while the user speaks.
 */

export interface RecognitionStatus {
  /** The live models (streaming recognizer and VAD) are installed. */
  streaming: boolean
  /** The worker has loaded them. */
  ready: boolean
  model?: string
  error?: string
}

export type RecognitionEndReason = 'silence' | 'finished' | 'nospeech' | 'limit' | 'cancelled' | 'error'

export type RecognitionEvent =
  /** Text of the segment still being spoken; replaces the previous partial. */
  | { session: string; type: 'partial'; text: string }
  /** A pause ended a segment: its text is final. */
  | { session: string; type: 'segment'; text: string }
  /**
   * Sent just before `end` when an utterance of several segments ended: the whole utterance recognized at once,
   * which replaces its segments (phrases recognized on their own lose words at their edges).
   */
  | { session: string; type: 'utterance'; text: string }
  | { session: string; type: 'end'; reason: RecognitionEndReason; error?: string }

/**
 * All durations in seconds of audio, so they hold however fast the worker decodes. Measured with X-ASR 160 ms and
 * Silero VAD: a segment is final 0.65–0.85 s after speech ends, the utterance ends 1.35–1.55 s after it.
 */
export const RECOGNITION_TIMING = {
  /** A pause this long ends a segment; its text becomes final. */
  segmentSilence: 0.5,
  /** A pause this long after a finished sentence (。？！ .?!) ends the whole utterance. */
  sessionSilence: 1.2,
  /**
   * After a phrase without sentence punctuation the speaker is usually still thinking: real speech pauses for
   * 1.6–2.8 s mid-thought (measured with the VAD on recorded speech), so wait this long instead.
   */
  openSentenceSilence: 2.5,
  /** Nothing said for this long ends the session as "no speech". */
  noSpeech: 12,
  /** A segment never grows beyond this; the text so far is made final. */
  maxSegment: 25,
  maxSession: 120,
} as const

/** Longest audio chunk accepted per message (0.5 s at 96 kHz). */
export const RECOGNITION_MAX_CHUNK = 48_000

export interface RecognitionAPI {
  /** Loads the live models in the background; resolves with what is available. */
  prepare(): Promise<RecognitionStatus>
  /** Starts a session for audio at `sampleRate`; resolves with its id once the worker accepted it. */
  start(sampleRate: number): Promise<string>
  /** Mono samples in [-1, 1] at the session's sample rate. Fire-and-forget. */
  audio(session: string, samples: Float32Array): void
  /** Ends the session now; the current segment is made final first. */
  finish(session: string): Promise<void>
  cancel(session: string): Promise<void>
  onEvent(listener: (event: RecognitionEvent) => void): () => void
}

/**
 * Words the final recognition pass is biased toward (hot words), always applied. Natural casing matters: measured on
 * mixed Chinese-English speech, this list cut errors from 14.8% to 11.2% and recovered 79.6% instead of 74.2% of
 * English words, with no word inserted that was not said (scripts/compare-recognition.cjs).
 */
export const DEFAULT_RECOGNITION_WORDS: readonly string[] = [
  'Terminal', 'Codex', 'OpenCode', 'Claude Code', 'README', 'git', 'commit', 'pull request', 'review', 'bug', 'log',
  'API', 'JSON', 'Python', 'script', 'function', 'Docker', 'container', 'response', 'meeting', '待办', '终端',
]
export const MAX_RECOGNITION_WORDS = 100

/** The user's own words (settings): one per line, or separated by commas; at most 100, each up to 40 characters. */
export function parseRecognitionWords(text: string | undefined): string[] {
  const words = String(text || '').split(/[\n,，、;；]+/).map(word => word.replace(/[/:]/g, ' ').replace(/\s+/g, ' ').trim()).filter(word => word && word.length <= 40)
  return [...new Set(words)].slice(0, MAX_RECOGNITION_WORDS)
}

/** Joins recognized pieces: no space between Chinese characters or after Chinese punctuation, one space otherwise. */
export function joinSpeech(left: string, right: string): string {
  if (!left) return right
  if (!right) return left
  const tight = /[\p{Script=Han}　-〿＀-￯]$/u.test(left) || /^[\p{Script=Han}　-〿＀-￯]/u.test(right)
  return tight ? left.replace(/\s+$/, '') + right.replace(/^\s+/, '') : left.replace(/\s+$/, '') + ' ' + right.replace(/^\s+/, '')
}
