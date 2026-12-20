/**
 * Whether the live recognition models are worth loading before the microphone is pressed.
 *
 * Loading them is expensive: measured on a 16-core laptop, 12 s of one CPU core at full load and 540 MB of memory
 * (5.6 s of it is ONNX Runtime enumerating hardware devices once per process, which cannot be switched off). Doing
 * that at every start made the fan spin for people who never speak to the assistant. So the models are loaded ahead
 * of time only when the microphone was used within PRELOAD_DAYS; otherwise they load on the first press, and what is
 * said meanwhile is kept and recognized once they are ready (lib/liveRecognition).
 */
const KEY = 'dailyworkmate.voice.lastUsed'
export const PRELOAD_DAYS = 14

type Store = Pick<Storage, 'getItem' | 'setItem'>
const defaultStore = (): Store | undefined => { try { return globalThis.localStorage } catch { return undefined } }

/** Records that the microphone was used now. */
export function markVoiceUsed(now = Date.now(), store: Store | undefined = defaultStore()): void {
  // Private mode or a full store: the models then simply load on the next press.
  try { store?.setItem(KEY, String(now)) } catch (error) { console.warn('[Voice] Could not record microphone use:', error) }
}

/** True when the microphone was used within the last PRELOAD_DAYS days. */
export function voiceUsedRecently(now = Date.now(), store: Store | undefined = defaultStore()): boolean {
  let saved: string | null | undefined
  try { saved = store?.getItem(KEY) } catch { return false }
  const at = Number(saved)
  // A clock set back leaves a time in the future: that still means recent use.
  return !!saved && Number.isFinite(at) && at > 0 && now - at < PRELOAD_DAYS * 24 * 60 * 60 * 1000
}
