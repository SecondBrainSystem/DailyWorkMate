import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { markVoiceUsed, voiceUsedRecently, PRELOAD_DAYS } from '../../src/renderer/src/lib/voiceUse.ts'

const DAY = 24 * 60 * 60 * 1000
const memory = () => {
  const values = new Map<string, string>()
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) }, values }
}

test('the recognition models are loaded ahead of time only after recent microphone use', () => {
  const store = memory()
  const now = Date.UTC(2026, 10, 25)
  assert.equal(voiceUsedRecently(now, store), false, 'never used')
  markVoiceUsed(now, store)
  assert.equal(voiceUsedRecently(now, store), true)
  assert.equal(voiceUsedRecently(now + (PRELOAD_DAYS - 1) * DAY, store), true)
  assert.equal(voiceUsedRecently(now + PRELOAD_DAYS * DAY, store), false, 'not used for the whole period')
  // A clock that was set back must not turn the preload off for a regular user.
  assert.equal(voiceUsedRecently(now - 3 * DAY, store), true)
})

test('a damaged or unavailable store means no preload and never throws', () => {
  for (const value of ['', 'soon', 'NaN', '-5', '0']) {
    const store = memory()
    store.values.set('dailyworkmate.voice.lastUsed', value)
    assert.equal(voiceUsedRecently(Date.now(), store), false, JSON.stringify(value))
  }
  const broken = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('full') } }
  assert.equal(voiceUsedRecently(Date.now(), broken), false)
  const warn = console.warn
  console.warn = () => {}
  try { assert.doesNotThrow(() => markVoiceUsed(Date.now(), broken)) } finally { console.warn = warn }
  assert.equal(voiceUsedRecently(Date.now(), undefined), false)
})

test('the voice hook gates the preload and records use when the microphone opens', () => {
  const source = readFileSync(new URL('../../src/renderer/src/components/companion/useVoice.ts', import.meta.url), 'utf8')
  assert.match(source, /status\.streamingAvailable && voiceUsedRecently\(\)\) void recognition\.prepare\(\)/)
  // Every start of a live session counts as use, before the (possibly slow) model load.
  const live = source.slice(source.indexOf('const startLive = async'))
  assert.ok(live.indexOf('markVoiceUsed()') > 0 && live.indexOf('markVoiceUsed()') < live.indexOf('await startLiveCapture('))
})
