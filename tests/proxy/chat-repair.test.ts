import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  MISSING_TOOL_RESULT,
  ensureToolCallIds,
  placedCallId,
  repairToolPairing,
} from '../../src/main/proxy/protocol/chatRepair.ts'
import { preprocessChatRequest } from '../../src/main/proxy/requestPipeline.ts'

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const nested of Object.values(value)) deepFreeze(nested)
    Object.freeze(value)
  }
  return value
}

const call = (id: string | undefined, name = 'read', args = '{}') => ({
  ...(id === undefined ? {} : { id }), type: 'function', function: { name, arguments: args },
}) as any
const assistant = (...calls: any[]) => ({ role: 'assistant', content: null, tool_calls: calls }) as any
const result = (id: string | undefined, content: any = 'ok') => ({ role: 'tool', ...(id === undefined ? {} : { tool_call_id: id }), content }) as any
const user = (content: string) => ({ role: 'user', content }) as any
const repair = (messages: any[]) => repairToolPairing(ensureToolCallIds(messages))

test('a request without tool messages, or with a well-formed tool history, comes back as the same object', () => {
  const plain = deepFreeze({ model: 'm', messages: [{ role: 'system', content: 's' }, user('hi'), { role: 'assistant', content: 'hello' }] }) as any
  assert.equal(preprocessChatRequest(plain), plain)
  const wellFormed = deepFreeze({
    model: 'm',
    messages: [user('go'), assistant(call('a'), call('b', 'write')), result('a'), result('b'), { role: 'assistant', content: 'done' }],
  }) as any
  assert.equal(preprocessChatRequest(wellFormed), wellFormed)
  assert.equal(ensureToolCallIds(wellFormed.messages), wellFormed.messages)
  assert.equal(repairToolPairing(wellFormed.messages), wellFormed.messages)
  const noMessages = { model: 'm' } as any
  assert.equal(preprocessChatRequest(noMessages), noMessages)
})

test('calls without ids get deterministic call_ + 24 hex ids from position, name and arguments', () => {
  const messages = deepFreeze([user('go'), assistant(call(undefined, 'read', '{"p":1}'), call('', 'write', '{"p":2}'), call(null as any, 'list'))])
  const first = ensureToolCallIds(messages)
  const second = ensureToolCallIds(messages)
  assert.deepEqual(first, second)
  assert.equal(JSON.stringify(first), JSON.stringify(second))
  const ids = first[1].tool_calls!.map(c => c.id)
  const expected = (msg: number, index: number, name: string, args: string) =>
    'call_' + createHash('sha256').update(`${msg}.${index}\0${name}\0${args}`).digest('hex').slice(0, 24)
  assert.deepEqual(ids, [expected(1, 0, 'read', '{"p":1}'), expected(1, 1, 'write', '{"p":2}'), expected(1, 2, 'list', '{}')])
  for (const id of ids) assert.match(id, /^call_[0-9a-f]{24}$/)
  assert.equal(placedCallId(1, 0, 'read', '{"p":1}'), ids[0])
  // The same call at another place gets another id.
  assert.notEqual(placedCallId(3, 0, 'read', '{"p":1}'), ids[0])
  assert.notEqual(placedCallId(1, 1, 'read', '{"p":1}'), ids[0])
  // Non-string arguments are hashed as their JSON.
  const objectArgs = ensureToolCallIds([assistant({ type: 'function', function: { name: 'read', arguments: { p: 1 } } })])
  assert.equal(objectArgs[0].tool_calls![0].id, expected(0, 0, 'read', '{"p":1}'))
  // The input was not changed (it is frozen, so a mutation would have thrown).
  assert.equal(messages[1].tool_calls[0].id, undefined)
})

test('results without tool_call_id take the turn\'s unclaimed calls in order', () => {
  const messages = deepFreeze([assistant(call(undefined, 'a'), call('kept', 'b'), call(undefined, 'c')), result(undefined, '1'), result('kept', '2'), result(undefined, '3')])
  const named = ensureToolCallIds(messages)
  const [first, , third] = named[0].tool_calls!.map(c => c.id)
  assert.deepEqual(named.slice(1).map(m => m.tool_call_id), [first, 'kept', third])
  assert.equal(repairToolPairing(named), named, 'the repaired history needs nothing more')

  // A result that names its call explicitly claims it, so an unnamed result takes the next free call.
  const claimed = ensureToolCallIds([assistant(call('x'), call('y')), result(undefined, 'for y'), result('x', 'for x')] as any)
  assert.deepEqual(claimed.slice(1).map(m => m.tool_call_id), ['y', 'x'])
  assert.deepEqual(repairToolPairing(claimed).slice(1).map(m => [m.tool_call_id, m.content]), [['x', 'for x'], ['y', 'for y']])

  // Ids are not carried past the result region: a later unnamed tool message stays unnamed.
  const later = ensureToolCallIds([assistant(call(undefined)), user('interrupt'), result(undefined)] as any)
  assert.equal(later[2].tool_call_id, undefined)
})

test('a call with no result gets an error result, in the calls\' order', () => {
  const messages = deepFreeze([user('go'), assistant(call('a'), call('b'), call('c')), result('b', 'B'), user('next')])
  const repaired = repair(messages)
  assert.deepEqual(repaired, [
    user('go'),
    assistant(call('a'), call('b'), call('c')),
    { role: 'tool', tool_call_id: 'a', content: MISSING_TOOL_RESULT },
    result('b', 'B'),
    { role: 'tool', tool_call_id: 'c', content: MISSING_TOOL_RESULT },
    user('next'),
  ])
  assert.equal(MISSING_TOOL_RESULT, 'Error: no result was recorded for this tool call.')
  // A history ending on the call turn is answered the same way.
  assert.deepEqual(repair([assistant(call('z'))]).slice(1), [{ role: 'tool', tool_call_id: 'z', content: MISSING_TOOL_RESULT }])
})

test('a result that answers no call of its turn becomes user text after the results', () => {
  const messages = deepFreeze([
    result('early', 'before any call'),
    assistant(call('a')),
    result('ghost', 'G'),
    result('a', 'A'),
    result(undefined, [{ type: 'text', text: 'part' }]),
    user('u'),
    result('late', null),
  ])
  assert.deepEqual(repair(messages), [
    { role: 'user', content: '[tool result early] before any call' },
    assistant(call('a')),
    result('a', 'A'),
    { role: 'user', content: '[tool result ghost] G' },
    // 'a' already claimed the only call, so the unnamed result has no call to take; its typed
    // parts are kept after a text label.
    { role: 'user', content: [{ type: 'text', text: '[tool result]' }, { type: 'text', text: 'part' }] },
    user('u'),
    { role: 'user', content: '[tool result late]' },
  ])
  // A result for a call of an earlier turn does not answer this turn.
  assert.deepEqual(repair([assistant(call('a')), result('a'), user('u'), assistant(call('b')), result('a', 'stale')] as any).slice(3), [
    assistant(call('b')),
    { role: 'tool', tool_call_id: 'b', content: MISSING_TOOL_RESULT },
    { role: 'user', content: '[tool result a] stale' },
  ])
})

test('duplicate results keep the first, results are reordered to the calls, duplicate calls keep the first', () => {
  const messages = deepFreeze([assistant(call('a'), call('b')), result('b', 'B1'), result('a', 'A1'), result('b', 'B2')])
  assert.deepEqual(repair(messages), [assistant(call('a'), call('b')), result('a', 'A1'), result('b', 'B1')])
  const twice = deepFreeze([assistant(call('a', 'read'), call('a', 'write')), result('a', 'A')])
  assert.deepEqual(repair(twice), [assistant(call('a', 'read')), result('a', 'A')])
})

test('repair is pure and deterministic, and preprocessChatRequest keeps every other field', () => {
  const request = deepFreeze({
    model: 'm', stream: true, temperature: 0.2, tools: [{ type: 'function', function: { name: 'read' } }],
    messages: [user('go'), assistant(call(undefined, 'read', '{"x":1}')), user('oops'), result(undefined, 'r')],
  }) as any
  const first = preprocessChatRequest(request)
  const second = preprocessChatRequest(request)
  assert.notEqual(first, request)
  assert.equal(JSON.stringify(first), JSON.stringify(second))
  assert.equal(first.model, 'm')
  assert.equal(first.stream, true)
  assert.equal(first.temperature, 0.2)
  assert.equal(first.tools, request.tools)
  const id = placedCallId(1, 0, 'read', '{"x":1}')
  assert.deepEqual(first.messages, [
    user('go'),
    assistant({ ...call(undefined, 'read', '{"x":1}'), id }),
    { role: 'tool', tool_call_id: id, content: MISSING_TOOL_RESULT },
    user('oops'),
    { role: 'user', content: '[tool result] r' },
  ])
  // Repairing the repaired request changes nothing more.
  assert.equal(preprocessChatRequest(first), first)
})
