// WP10: the free channels cannot switch accounts, but an error before the first streamed byte must
// still reach the client as a proper HTTP status instead of a 200 that breaks. Real public route.
import test, { before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { startFreeProxy } from '../fixtures/free-proxy.cjs'

// These tests stub the global fetch; the OpenCode lane would otherwise send through a real Bun child.
process.env.DAILYWORKMATE_OPENCODE_TRANSPORT = 'node'

const transportFetch = globalThis.fetch
const model = { id: 'opencode-free/stream-start', apiModel: 'stream-start', name: 'OpenCode Stream Start', protocol: 'chat-completions',
  temperature: true, contextLimit: 10000, outputLimit: 1000, toolCall: true, vision: false, reasoning: false }
let proxy, mode
before(async () => {
  proxy = await startFreeProxy(path.resolve('tmp/qa/free-stream-start'))
  test.mock.method(proxy.api.OpenCodeFreeModelCatalogue.prototype, 'get', async () => ({ models: [model], stale: false, updatedAt: 1000 }))
  test.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, 'https://opencode.ai/inference/openai/v1/chat/completions')
    const frame = data => 'data: ' + JSON.stringify(data) + '\n\n'
    if (mode === 'limit') return new Response(frame({ error: { message: 'Daily free limit reached on model stream-start. Try again in 23h 59m', code: 429 } }))
    if (mode === 'overflow') return new Response(frame({ error: { message: 'prompt is too long: 20000 tokens > 10000 maximum', code: 400 } }))
    return new Response(frame({ id: 'r', created: 1, choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n')
  })
})
beforeEach(() => {
  mode = 'ok'
  proxy.api.state.config = { ...proxy.api.state.config, ollamaRouting: { forceModel: false, model: '', autoSelectUrl: false, providerId: '' } }
})
after(async () => { await proxy?.close() })

const chat = () => transportFetch(proxy.endpoint + '/v1/chat/completions', {
  method: 'POST', headers: { Authorization: 'Bearer ' + proxy.key, 'Content-Type': 'application/json' },
  body: JSON.stringify({ model: model.id, stream: true, messages: [{ role: 'user', content: 'hello' }] }),
})

test('a free stream that fails before its first output answers with the upstream status', async () => {
  const ok = await chat()
  assert.equal(ok.status, 200)
  assert.match(await ok.text(), /OK/)

  mode = 'limit'
  const limited = await chat()
  assert.equal(limited.status, 429)
  assert.match((await limited.json()).error.message, /Daily free limit reached/)

  mode = 'overflow'
  const overflow = await chat()
  assert.equal(overflow.status, 400)
  assert.match((await overflow.json()).error.message, /^prompt is too long/)
})
