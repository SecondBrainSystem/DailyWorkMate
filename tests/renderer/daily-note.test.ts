import test from 'node:test'
import assert from 'node:assert/strict'
import { closeNote, noteDocked, noteFloats, noteShown, toggleNote, type NoteState } from '../../src/renderer/src/lib/dailyNote.ts'

const state = (hidden: boolean, floating: boolean, chat: boolean): NoteState => ({ hidden, floating, chat })

test('beside the chat the button closes and opens the note in its own place', () => {
  const open = state(false, false, true)
  assert.equal(noteDocked(open), true)
  const closed = toggleNote(open)
  assert.deepEqual(closed, state(true, false, true)); assert.equal(noteShown(closed), false)
  assert.deepEqual(toggleNote(closed), open)
})

test('over another page the button opens a floating note and leaves the place beside the chat alone', () => {
  for (const hidden of [false, true]) {
    const page = state(hidden, false, false)
    assert.equal(noteShown(page), false, 'nothing is shown unasked')
    const open = toggleNote(page)
    assert.deepEqual(open, state(hidden, true, false)); assert.equal(noteFloats(open), true)
    assert.deepEqual(toggleNote(open), page); assert.deepEqual(closeNote(open), page)
  }
})

test('there is one note: beside the chat it does not float too, and one click closes it everywhere', () => {
  const back = state(false, true, true)
  assert.deepEqual([noteDocked(back), noteFloats(back)], [true, false])
  assert.deepEqual(toggleNote(back), state(true, false, true))
  // Closed beside the chat but opened over another page: it stays open when the chat comes back.
  const floating = state(true, true, true)
  assert.deepEqual([noteDocked(floating), noteFloats(floating), noteShown(floating)], [false, true, true])
  assert.deepEqual(toggleNote(floating), state(true, false, true))
})
