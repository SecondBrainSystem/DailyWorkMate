// WP14 / WP9 follow-up: user input recorded by the server's fallback request log.
import test from 'node:test'
import assert from 'node:assert/strict'

import { fallbackUserInput } from '../../src/main/proxy/requestLogInput.ts'

test('Completions prompt and Chat messages keep their previous form', () => {
  assert.equal(fallbackUserInput({ prompt: 'complete me' }), 'complete me')
  const messages = [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'a' }, { role: 'user', content: 'last' }]
  assert.equal(fallbackUserInput({ messages }), JSON.stringify([{ role: 'user', content: 'last' }]))
  assert.equal(fallbackUserInput({ messages: [] }), '[]')
  assert.equal(fallbackUserInput(undefined), '[]')
})

test('Responses input: a string, or the last user message text parts', () => {
  assert.equal(fallbackUserInput({ input: 'plain text' }), 'plain text')
  assert.equal(fallbackUserInput({ input: [
    { type: 'message', role: 'user', content: 'earlier' },
    { type: 'function_call_output', call_id: 'c1', output: 'tool result' },
    { role: 'user', content: [{ type: 'input_text', text: 'look at' }, { type: 'input_image', image_url: 'data:...' }, { type: 'input_text', text: 'this' }] },
  ] }), 'look at this')
  // No user text: fall back to the messages form rather than inventing input.
  assert.equal(fallbackUserInput({ input: [{ type: 'function_call_output', call_id: 'c1', output: 'x' }] }), '[]')
  assert.equal(fallbackUserInput({ input: 42 }), '[]')
})
