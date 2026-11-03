import test from 'node:test'
import assert from 'node:assert/strict'
import { SessionAffinity, sameTarget, sessionAffinityKey } from '../../src/main/proxy/sessionAffinity.ts'

const user = (content: unknown) => ({ messages: [{ role: 'system', content: 'rules' }, { role: 'user', content }] })

test('native OpenCode routing hints are bounded and scoped by session and model', () => {
  const key = sessionAffinityKey({ 'x-opencode-session-id': 'ses_abc123' }, undefined, 'gemma')
  assert.ok(key)
  assert.notEqual(key, sessionAffinityKey({ 'x-opencode-session-id': 'ses_other' }, undefined, 'gemma'))
  assert.notEqual(key, sessionAffinityKey({ 'x-opencode-session-id': 'ses_abc123' }, undefined, 'minimax'))
  for (const value of [undefined, ['ses_abc'], 'ses_', 'other', 'ses_a\n', 'ses_' + 'x'.repeat(161)]) {
    assert.equal(sessionAffinityKey({ 'x-opencode-session-id': value }, undefined, 'gemma'), undefined)
  }
})

test('every client session source names the conversation, in priority order', () => {
  const scope = 'group/coding'
  const byHeader = sessionAffinityKey({ 'x-session-id': 'abc-1' }, user('hi'), scope)
  assert.ok(byHeader)
  assert.equal(byHeader, sessionAffinityKey({ 'x-session-id': 'abc-1', 'x-claude-code-session-id': 'other' }, user('different'), scope), 'x-session-id wins over later sources')
  assert.equal(sessionAffinityKey({ 'x-claude-code-session-id': 'abc-1' }, undefined, scope), byHeader, 'the session id, not the header name, keys it')
  assert.equal(sessionAffinityKey({}, { ...user('x'), session_id: 'abc-1' }, scope), byHeader, 'the body session_id is the last explicit source')
  for (const bad of ['', ' spaced', 'a\nb', 'x'.repeat(201), 42]) {
    assert.notEqual(sessionAffinityKey({ 'x-session-id': bad }, user('hi'), scope), byHeader)
  }
})

test('without a session id, the first user message and the client key name the conversation', () => {
  const first = sessionAffinityKey({ authorization: 'Bearer one' }, user('Translate this file'), 'model')
  assert.ok(first)
  const laterTurn = { messages: [...user('Translate this file').messages, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'and the next' }] }
  assert.equal(sessionAffinityKey({ authorization: 'Bearer one' }, laterTurn, 'model'), first, 'later turns share the first turn key')
  assert.equal(sessionAffinityKey({ authorization: 'Bearer one' }, user([{ type: 'text', text: 'Translate this file' }]), 'model'), first, 'content parts read as text')
  assert.notEqual(sessionAffinityKey({ authorization: 'Bearer two' }, user('Translate this file'), 'model'), first, 'other clients do not share it')
  assert.notEqual(sessionAffinityKey({ authorization: 'Bearer one' }, user('Translate this file'), 'other-model'), first, 'scoped by model')
  assert.equal(sessionAffinityKey({}, { messages: [{ role: 'system', content: 'only rules' }] }, 'model'), undefined)
  assert.equal(sessionAffinityKey({}, user('   '), 'model'), undefined)
  assert.doesNotMatch(first!, /Translate|Bearer/, 'keys never hold the raw text or credential')
})

test('routing bindings expire and bound memory without losing a recently successful session', () => {
  let clock = 0
  const cache = new SessionAffinity(2, 100, () => clock)
  cache.remember('a', 'one'); cache.remember('b', 'two')
  clock = 10
  cache.remember('a', 'one'); cache.remember('c', 'three')
  assert.equal(cache.get('a'), 'one')
  assert.equal(cache.get('b'), undefined)
  assert.equal(cache.get('c'), 'three')
  clock = 110
  assert.equal(cache.get('a'), undefined)
})

test('an older failed request cannot erase a newer successful failover binding', () => {
  const cache = new SessionAffinity()
  cache.remember('session', 'old')
  cache.remember('session', 'new')
  cache.forget('session', 'old')
  assert.equal(cache.get('session'), 'new')
  cache.forget('session', 'new')
  assert.equal(cache.get('session'), undefined)
  cache.remember(undefined, 'ignored')
  assert.equal(cache.get(undefined), undefined)
})

test('member and account bindings are forgotten only for the same member and account', () => {
  const cache = new SessionAffinity(10, 1000, Date.now, sameTarget)
  cache.remember('s', { member: 'b', accountId: 'acc-2' })
  cache.forget('s', { member: 'a', accountId: 'acc-2' })
  cache.forget('s', { member: 'b', accountId: 'acc-1' })
  assert.deepEqual(cache.get('s'), { member: 'b', accountId: 'acc-2' })
  cache.forget('s', { member: 'b', accountId: 'acc-2' })
  assert.equal(cache.get('s'), undefined)
  cache.remember('free', { member: 'kilo-free/x' })
  cache.forget('free', { member: 'kilo-free/x' })
  assert.equal(cache.get('free'), undefined)
})

test('Codex session_id header names the session; earlier headers still win, the body field comes last', () => {
  const scope = 'gpt-5'
  const codex = { messages: [{ role: 'user', content: '<environment_context><cwd>/repo</cwd></environment_context>' }] }
  const one = sessionAffinityKey({ session_id: '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b' }, codex, scope)
  const two = sessionAffinityKey({ session_id: '0199a1b2-c3d4-7e5f-8a9b-ffffffffffff' }, codex, scope)
  assert.ok(one && two)
  assert.notEqual(one, two, 'sessions sharing the workspace first message are kept apart')
  assert.notEqual(one, sessionAffinityKey({}, codex, scope))
  assert.equal(sessionAffinityKey({ 'x-session-id': 'a', session_id: 'b' }, codex, scope), sessionAffinityKey({ 'x-session-id': 'a' }, undefined, scope))
  assert.equal(sessionAffinityKey({ 'x-opencode-session-id': 'ses_a', session_id: 'b' }, undefined, scope), sessionAffinityKey({ 'x-opencode-session-id': 'ses_a' }, undefined, scope))
  assert.equal(sessionAffinityKey({ session_id: 'b' }, { ...codex, session_id: 'c' }, scope), sessionAffinityKey({ session_id: 'b' }, undefined, scope), 'the header wins over the body session_id')
  assert.equal(sessionAffinityKey({ session_id: 'bad value' }, codex, scope), sessionAffinityKey({}, codex, scope), 'an invalid header falls through')
})
