// Renderer helpers behind the gateway UI: forcing a model from any source, the client
// configuration snippets of the API key page, and the cooldown selectors.
import test from 'node:test'
import assert from 'node:assert/strict'
import { forcedRouting, forcedTarget, ollamaModelNodes, savedKind, DEFAULT_ROUTING } from '../../src/renderer/src/lib/forcedModel.ts'
import { clientConfigText, serverOrigin } from '../../src/renderer/src/lib/clientConfig.ts'
import { clientListenerUrl } from '../../src/renderer/src/components/proxy/listener-utils.ts'

test('forcing a provider model routes it like a client request and ends route-original-model', () => {
  const current = { ...DEFAULT_ROUTING, routeOriginalModel: true, providerId: 'node-1' }
  const next = forcedRouting(current, { id: 'deepseek-chat', kind: 'provider' })
  assert.deepEqual(next, { ...current, forceModel: true, routeOriginalModel: false, model: 'deepseek-chat', forceModelScope: 'any', providerId: '' }, 'no node stays pinned')
  assert.deepEqual(forcedTarget(next), { id: 'deepseek-chat', kind: 'provider' })
  // Only selecting a model keeps the switch as it was.
  assert.equal(forcedRouting(DEFAULT_ROUTING, { id: 'deepseek-chat', kind: 'provider' }, false).forceModel, false)
})

test('forcing an Ollama model keeps a node that serves it, else picks one or switches to automatic', () => {
  const base = { ...DEFAULT_ROUTING, providerId: 'node-2', autoSelectUrl: false }
  assert.equal(forcedRouting(base, { id: 'qwen3:8b', kind: 'ollama', nodeIds: ['node-1', 'node-2'] }).providerId, 'node-2')
  const moved = forcedRouting(base, { id: 'qwen3:8b', kind: 'ollama', nodeIds: ['node-1'] })
  assert.equal(moved.providerId, 'node-1')
  assert.equal(moved.forceModelScope, 'ollama')
  const automatic = forcedRouting(base, { id: 'qwen3:8b', kind: 'ollama', nodeIds: [] })
  assert.equal(automatic.autoSelectUrl, true)
  assert.equal(forcedTarget(automatic)?.kind, 'ollama')
})

test('free pools and routing groups clear the node pin, like provider models', () => {
  for (const option of [{ id: 'kilo-free/x', kind: 'free' as const }, { id: 'group/main', kind: 'group' as const }]) {
    const next = forcedRouting({ ...DEFAULT_ROUTING, providerId: 'node-1' }, option)
    assert.equal(next.providerId, '')
    assert.equal(next.forceModelScope, 'any')
  }
})

test('saved kinds: free pools and groups by id, an absent scope is Ollama (older configs)', () => {
  assert.equal(savedKind('kilo-free/x', undefined), 'free')
  assert.equal(savedKind('group/main', 'any'), 'group')
  assert.equal(savedKind('qwen3:8b', undefined), 'ollama')
  assert.equal(savedKind('deepseek-chat', 'any'), 'provider')
  assert.equal(forcedTarget({ ...DEFAULT_ROUTING, model: 'x' }), undefined, 'not forced while the switch is off')
})

test('Ollama models are offered only from enabled nodes that can serve them', () => {
  const node = (id: string, enabled: boolean, models: Record<string, unknown>, disabledModels: string[] = []) => ({
    id, enabled, disabledModels, ollamaModels: models, status: 'online',
  })
  const usable = { name: 'qwen3:8b', endpoint: 'chat', testStatus: 'passed' }
  const map = ollamaModelNodes([
    node('a', true, { 'qwen3:8b': usable }),
    node('b', false, { 'qwen3:8b': usable }),
    node('c', true, { 'qwen3:8b': usable }, ['qwen3:8b']),
  ] as never)
  assert.deepEqual([...map.entries()], [['qwen3:8b', ['a']]])
})

test('client configuration: OpenAI env, Anthropic env without /v1, and a quoted curl call', () => {
  const input = { baseUrl: 'http://127.0.0.1:11434/v1', apiKey: "sk-it's", model: 'deepseek-chat' }
  assert.equal(clientConfigText('openai-env', input), "OPENAI_BASE_URL=http://127.0.0.1:11434/v1\nOPENAI_API_KEY=sk-it's\nOPENAI_MODEL=deepseek-chat")
  assert.equal(clientConfigText('anthropic-env', input), "ANTHROPIC_BASE_URL=http://127.0.0.1:11434\nANTHROPIC_AUTH_TOKEN=sk-it's\nANTHROPIC_MODEL=deepseek-chat")
  const curl = clientConfigText('curl', input)
  assert.match(curl, /^curl 'http:\/\/127\.0\.0\.1:11434\/v1\/chat\/completions' \\/)
  assert.match(curl, /-H 'Authorization: Bearer sk-it'\\''s'/)
  assert.match(curl, /"model":"deepseek-chat"/)
  assert.equal(serverOrigin('http://[::1]:8080/v1/'), 'http://[::1]:8080')
})

test('a wildcard listener is copied as a loopback address clients can reach', () => {
  assert.equal(clientListenerUrl({ host: '0.0.0.0', port: 11434 }), 'http://127.0.0.1:11434/v1')
  assert.equal(clientListenerUrl({ host: '::', port: 11434 }), 'http://127.0.0.1:11434/v1')
  assert.equal(clientListenerUrl({ host: '192.168.1.5', port: 8080 }), 'http://192.168.1.5:8080/v1')
})

test('cooldown selectors: hard rests block, model rests block only their model, soft rests never block', async () => {
  const { accountRests, blockingRest, coolingAccountIds, selectCoolingAccountCount } = await import('../../src/renderer/src/stores/accountHealthStore.ts')
  const now = 1_000
  const rests = [
    { accountId: 'a', kind: 'auth', hard: true, until: 5_000 },
    { accountId: 'b', model: 'x/y', kind: 'quota', hard: true, until: 9_000 },
    { accountId: 'c', kind: 'rate', hard: false, until: 2_000 },
    { accountId: 'd', kind: 'credit', hard: true, until: 500 },
  ]
  assert.equal(blockingRest(rests, 'a', 'any', now)?.kind, 'auth')
  assert.equal(blockingRest(rests, 'b', 'X/Y', now)?.kind, 'quota', 'model names compare in lower case')
  assert.equal(blockingRest(rests, 'b', 'other', now), undefined)
  assert.equal(blockingRest(rests, 'c', 'any', now), undefined)
  assert.equal(blockingRest(rests, 'd', undefined, now), undefined, 'expired')
  assert.deepEqual([...coolingAccountIds(rests, now)].sort(), ['a', 'b'])
  assert.deepEqual(accountRests(rests, 'c', now).map(rest => rest.kind), ['rate'])
  assert.equal(selectCoolingAccountCount({ rests: rests.map(rest => ({ ...rest, until: Date.now() + 60_000 })) }), 3)
})

test('choosing a forced model while forcing is off leaves the node of "route the original model" alone', () => {
  // The reported failure: the fixed node was unpinned and every request answered 503.
  const routed = { ...DEFAULT_ROUTING, forceModel: false, routeOriginalModel: true, autoSelectUrl: false, providerId: 'node-1' }
  for (const option of [{ id: 'deepseek-chat', kind: 'provider' as const }, { id: 'group/fast', kind: 'group' as const }, { id: 'qwen3:8b', kind: 'ollama' as const, nodeIds: ['node-2'] }]) {
    const next = forcedRouting(routed, option, false)
    assert.equal(next.model, option.id)
    assert.deepEqual({ providerId: next.providerId, autoSelectUrl: next.autoSelectUrl, routeOriginalModel: next.routeOriginalModel, forceModel: next.forceModel },
      { providerId: 'node-1', autoSelectUrl: false, routeOriginalModel: true, forceModel: false }, option.id)
  }
  // Once forcing is on, a model the node does not serve still moves to a node that does.
  assert.equal(forcedRouting({ ...routed, forceModel: true, routeOriginalModel: false }, { id: 'qwen3:8b', kind: 'ollama', nodeIds: ['node-2'] }, false).providerId, 'node-2')
  assert.equal(forcedRouting(routed, { id: 'deepseek-chat', kind: 'provider' }).providerId, '')
})

test('the rest of the whole account is listed before rests of single models', async () => {
  const { accountRests } = await import('../../src/renderer/src/stores/accountHealthStore.ts')
  const rests = [
    { accountId: 'a', model: 'm1', kind: 'model_unavailable', hard: true, until: 9_000 },
    { accountId: 'a', kind: 'rate', hard: false, until: 9_500 },
    { accountId: 'a', kind: 'auth', hard: true, until: 3_000 },
    { accountId: 'a', model: 'm2', kind: 'quota', hard: true, until: 9_900 },
  ]
  // Lists show the first one or two: the rest that blocks every model must be among them.
  assert.deepEqual(accountRests(rests, 'a', 1_000).map(rest => rest.kind + (rest.model ? ':' + rest.model : '')), ['auth', 'quota:m2', 'model_unavailable:m1', 'rate'])
})
