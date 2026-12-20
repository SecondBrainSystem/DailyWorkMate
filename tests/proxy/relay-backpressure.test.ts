import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { relayResponseStream } from '../../src/main/proxy/responseStream.ts'

/** Reads like a client on a slow connection: one chunk, then a pause. */
async function readSlowly(stream: PassThrough): Promise<string> {
  let received = ''
  for await (const chunk of stream) { received += String(chunk); await sleep(2) }
  return received
}
const event = (index: number, size: number) => 'data: ' + JSON.stringify({ index, text: 'x'.repeat(size) }) + '\n\n'

test('a slow client receives the whole stream, including its last events', async () => {
  // Large events arriving at once at the end, as when a converted reply releases its tool calls: more than the
  // client-facing stream buffers, so the relay has to wait for the client before it may end.
  for (const [count, size] of [[2, 20_000], [40, 2_000], [4, 30_000], [1, 200_000]]) {
    const source = new PassThrough()
    const completed: Array<Error | undefined> = []
    const relayed = relayResponseStream(source, [], 'openai', error => { completed.push(error) })
    const sent = Array.from({ length: count }, (_, index) => event(index, size)).join('') + 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
    const reading = readSlowly(relayed)
    for (let index = 0; index < count; index++) source.write(event(index, size))
    source.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    const received = await reading
    assert.equal(received.length, sent.length, `${count} events of ${size} characters`)
    assert.ok(received.endsWith('data: [DONE]\n\n'), 'the end marker arrives')
    assert.deepEqual(completed, [undefined], 'reported once, as a success')
  }
})

test('an upstream failure is still framed for the client after what was already sent', async () => {
  const source = new PassThrough()
  const completed: Array<Error | undefined> = []
  const relayed = relayResponseStream(source, [], 'openai', error => { completed.push(error) })
  const reading = readSlowly(relayed)
  source.write(event(0, 100))
  await sleep(20)
  source.destroy(new Error('socket hang up'))
  const received = await reading
  assert.ok(received.startsWith(event(0, 100)))
  assert.match(received, /"message":"socket hang up"/)
  assert.ok(received.endsWith('data: [DONE]\n\n'))
  assert.equal(completed.length, 1)
  assert.match(String(completed[0]?.message), /socket hang up/)
})

test('a client that leaves ends the relay as a disconnect and releases the upstream', async () => {
  const source = new PassThrough()
  const completed: Array<Error | undefined> = []
  const relayed = relayResponseStream(source, [], 'claude', error => { completed.push(error) })
  source.write(event(0, 100))
  await sleep(10)
  relayed.destroy()
  await sleep(10)
  assert.equal(source.destroyed, true)
  assert.match(String(completed[0]?.message), /Client disconnected/)
})
