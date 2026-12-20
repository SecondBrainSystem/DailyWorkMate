import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createTextThrottle, STREAM_TEXT_INTERVAL, STREAM_TEXT_INTERVAL_HIDDEN, streamTextInterval } from '../../src/renderer/src/lib/streamText.ts'
import { proseBlocks } from '../../src/renderer/src/lib/proseBlocks.ts'

/** A clock the test moves by hand. */
function manualClock() {
  let time = 1000, next = 1
  const timers = new Map<number, { at: number; run: () => void }>()
  return {
    now: () => time,
    setTimeout: (run: () => void, ms: number) => { const id = next++; timers.set(id, { at: time + ms, run }); return id },
    clearTimeout: (id: unknown) => { timers.delete(id as number) },
    advance(ms: number) {
      const end = time + ms
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0]); time = due[1].at; due[1].run()
      }
      time = end
    },
    pending: () => timers.size,
  }
}

test('streamed text is shown at once, then at most once per interval, always with the newest text', () => {
  const clock = manualClock(), shown: string[] = []
  const throttle = createTextThrottle(text => shown.push(text), () => 80, clock)
  throttle.push('H')
  clock.advance(0)
  assert.deepEqual(shown, ['H'], 'the first chunk does not wait')
  // 30 chunks a second for one second.
  let text = 'H'
  for (let index = 0; index < 30; index++) { text += 'x'; throttle.push(text); clock.advance(33) }
  assert.ok(shown.length >= 12 && shown.length <= 14, 'about 12 updates a second, got ' + shown.length)
  clock.advance(80)
  assert.equal(shown.at(-1), text, 'the last chunk is never left out')
  assert.equal(clock.pending(), 0, 'no timer stays behind once everything is shown')
})

test('flush shows pending text right away and cancel drops it', () => {
  const clock = manualClock(), shown: string[] = []
  const throttle = createTextThrottle(text => shown.push(text), () => 80, clock)
  throttle.push('a'); clock.advance(0)
  throttle.push('ab'); throttle.push('abc')
  throttle.flush()
  assert.deepEqual(shown, ['a', 'abc'])
  throttle.flush()
  clock.advance(500)
  assert.deepEqual(shown, ['a', 'abc'], 'nothing is shown twice')
  throttle.push('abcd'); throttle.cancel(); clock.advance(500)
  assert.deepEqual(shown, ['a', 'abc'])
  assert.equal(clock.pending(), 0)
  // An emptied text (a turn handed to the workspace agent) is applied like any other.
  throttle.push(''); throttle.flush()
  assert.equal(shown.at(-1), '')
})

test('text that is not on screen is updated less often', () => {
  const clock = manualClock(), shown: string[] = []
  let visible = false
  const throttle = createTextThrottle(text => shown.push(text), () => streamTextInterval(visible), clock)
  let text = ''
  for (let index = 0; index < 60; index++) { text += 'x'; throttle.push(text); clock.advance(33) }
  assert.ok(shown.length <= 5, 'two seconds off screen, got ' + shown.length + ' updates')
  // Shown again: the following update comes at the usual rate.
  visible = true
  const before = shown.length
  for (let index = 0; index < 30; index++) { text += 'x'; throttle.push(text); clock.advance(33) }
  assert.ok(shown.length - before >= 8)
  assert.equal(streamTextInterval(true), STREAM_TEXT_INTERVAL)
  assert.equal(streamTextInterval(false), STREAM_TEXT_INTERVAL_HIDDEN)
})

test('prose is cut only where text follows a blank line, and nothing is lost', () => {
  assert.deepEqual(proseBlocks('one\ntwo'), ['one\ntwo'])
  assert.deepEqual(proseBlocks('one\n\ntwo\n\n\nthree\n'), ['one\n', 'two\n\n', 'three\n'])
  // A table and its rows stay together; so does a list.
  assert.deepEqual(proseBlocks('| a | b |\n|---|---|\n| 1 | 2 |\n\n- x\n- y'), ['| a | b |\n|---|---|\n| 1 | 2 |\n', '- x\n- y'])
  for (const text of ['', '\n', '\n\n', 'a', ' \n \nb', 'a\n\n', '中文\n\n段落']) assert.equal(proseBlocks(text).join('\n'), text, JSON.stringify(text))
})

test('both chat pages show streamed text through the throttle, and the message renders in memoized blocks', () => {
  const companion = readFileSync(new URL('../../src/renderer/src/pages/Companion.tsx', import.meta.url), 'utf8')
  const chat = readFileSync(new URL('../../src/renderer/src/pages/Chat.tsx', import.meta.url), 'utf8')
  assert.match(companion, /createTextThrottle\(content => \{/)
  assert.doesNotMatch(companion, /requestAnimationFrame\(flushText\)/)
  assert.match(chat, /streamed\.push\(content\)/)
  assert.match(chat, /finally \{ streamed\.flush\(\) \}/)
  // The conversation is not written to storage between the chunks of a reply.
  assert.match(chat, /if \(!historyReady \|\| historyBusy \|\| isSending\) return/)
  const markdown = readFileSync(new URL('../../src/renderer/src/components/chat/MessageMarkdown.tsx', import.meta.url), 'utf8')
  assert.match(markdown, /const ProseBlock = memo\(/)
  assert.match(markdown, /const CodeBlock = memo\(/)
})
