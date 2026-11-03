// WP19: pure helpers that apply models.dev metadata (output limits, free flags) to API providers.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ANTHROPIC_FALLBACK_MAX_TOKENS, anthropicDefaultMaxTokens, apiCatalogIds, apiModelMeta, capMaxTokens, freeModelsUpdate, isFreeApiModel, isFreeListedModel,
} from '../../src/main/providers/apiProviders.ts'
import { hasFreeSuffix, inProviderFreeList } from '../../src/shared/freeModels.ts'
import { anthropicApiBody, anthropicMaxTokens, anthropicNativeBody } from '../../src/main/proxy/adapters/anthropicApi.ts'

const api = (fields: Record<string, unknown>) => ({ upstreamKind: 'api' as const, apiEndpoint: 'https://example.test/v1', ...fields })

test('catalogue ids come from the region, then the preset; custom addresses and other providers have none', () => {
  assert.deepEqual(apiCatalogIds(api({ apiPreset: 'openai' })), ['openai'])
  // Kimi's plan regions name their own models.dev provider.
  assert.deepEqual(apiCatalogIds(api({ apiPreset: 'kimi-code', apiRegion: 'cn', apiEndpoint: 'https://api.kimi.com/coding/v1' })), ['kimi-code-plan-cn'])
  assert.equal(apiCatalogIds(api({ apiPreset: 'openai-compatible' })), undefined)
  assert.equal(apiCatalogIds(api({ apiPreset: 'cline' })), undefined)
  assert.equal(apiCatalogIds({ upstreamKind: 'ollama', apiPreset: 'openai', apiEndpoint: 'x' } as never), undefined)
})

test('metadata is looked up live with the provider catalogue, never across catalogues', () => {
  const calls: unknown[][] = []
  const lookup = (id: string, ids?: readonly string[]) => { calls.push([id, ids]); return { id, outputLimit: 10 } }
  assert.deepEqual(apiModelMeta(api({ apiPreset: 'openai' }), 'gpt-x', lookup), { id: 'gpt-x', outputLimit: 10 })
  assert.deepEqual(calls, [['gpt-x', ['openai']]])
  assert.equal(apiModelMeta(api({ apiPreset: 'openai-compatible' }), 'gpt-x', lookup), undefined)
  assert.equal(calls.length, 1)
  // A failing lookup is logged and treated as unknown.
  const warn = test.mock.method(console, 'warn', () => {})
  try {
    assert.equal(apiModelMeta(api({ apiPreset: 'openai' }), 'gpt-x', () => { throw new Error('boom') }), undefined)
    assert.equal(warn.mock.callCount(), 1)
  } finally { warn.mock.restore() }
})

test('free: a :free id, the provider free list, or models.dev at 0', () => {
  assert.equal(isFreeApiModel(api({}), 'vendor/model:free'), true)
  assert.equal(isFreeApiModel(api({}), 'vendor/model:FREE'), true)
  assert.equal(isFreeApiModel(api({ apiFreeModels: ['cline-free/a'] }), 'cline-free/a'), true)
  assert.equal(isFreeApiModel(api({ apiFreeModels: ['cline-free/a'] }), 'cline-free/b'), false)
  assert.equal(isFreeApiModel(api({}), 'm', { free: true }), true)
  assert.equal(isFreeApiModel(api({}), 'm', { free: false }), false)
  assert.equal(isFreeApiModel(api({}), 'm'), false)
  // Web providers have no free list or catalogue; only the id suffix counts.
  assert.equal(isFreeApiModel({ upstreamKind: undefined, apiFreeModels: ['m'] }, 'm', { free: true }), false)
  assert.equal(isFreeApiModel({}, 'x:free'), true)
})

test('a listed model is free only when every serving provider serves it free', () => {
  const free = { provider: api({ apiFreeModels: ['a'] }), actualModel: 'a' }
  const paid = { provider: api({}), actualModel: 'a', meta: { free: false } }
  assert.equal(isFreeListedModel('a', [free]), true)
  assert.equal(isFreeListedModel('a', [free, paid]), false)
  assert.equal(isFreeListedModel('a', []), false)
  assert.equal(isFreeListedModel('alias:free', []), true)
  // The provider's own id decides: an alias for a :free model is free.
  assert.equal(isFreeListedModel('alias', [{ provider: api({}), actualModel: 'x/y:free' }]), true)
})

test('max_tokens is only ever lowered to a known output limit', () => {
  assert.equal(capMaxTokens(10000, 4000), 4000)
  assert.equal(capMaxTokens(3000, 4000), 3000)
  assert.equal(capMaxTokens(10000, undefined), 10000)
  assert.equal(capMaxTokens(undefined, 4000), undefined)
  assert.equal(capMaxTokens('10000', 4000), '10000')
  assert.equal(capMaxTokens(10000, 0), 10000)
  assert.equal(capMaxTokens(10000, 1.5), 10000)
})

test('Anthropic default max_tokens: min(output limit, 32000), else 8192', () => {
  assert.equal(anthropicDefaultMaxTokens(64000), 32000)
  assert.equal(anthropicDefaultMaxTokens(4096), 4096)
  assert.equal(anthropicDefaultMaxTokens(undefined), ANTHROPIC_FALLBACK_MAX_TOKENS)
  assert.equal(ANTHROPIC_FALLBACK_MAX_TOKENS, 8192)
  assert.equal(anthropicMaxTokens(undefined, 4096), 4096)
  assert.equal(anthropicMaxTokens(null, undefined), 8192)
  assert.equal(anthropicMaxTokens(10000, 4096), 4096)
  // A thinking budget that would no longer fit keeps the value as sent.
  assert.equal(anthropicMaxTokens(10000, 4096, { type: 'enabled', budget_tokens: 5000 }), 10000)
  assert.equal(anthropicMaxTokens(10000, 8000, { type: 'enabled', budget_tokens: 5000 }), 8000)
})

test('Anthropic bodies: converted requests get the default; native bodies change only max_tokens', () => {
  assert.equal(anthropicApiBody({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }, 'claude-x').max_tokens, 8192)
  assert.equal(anthropicApiBody({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }, 'claude-x', 64000).max_tokens, 32000)
  assert.equal(anthropicApiBody({ model: 'm', messages: [{ role: 'user', content: 'hi' }], max_completion_tokens: 9000 }, 'claude-x', 4096).max_tokens, 4096)
  const native = { model: 'client', max_tokens: 100000, messages: [{ role: 'user', content: 'hi' }] }
  assert.deepEqual(anthropicNativeBody(native, 'routed', 4096), { ...native, model: 'routed', max_tokens: 4096 })
  assert.deepEqual(anthropicNativeBody(native, 'routed'), { ...native, model: 'routed' })
  assert.deepEqual(anthropicNativeBody({ model: 'client', messages: [] }, 'routed'), { model: 'routed', messages: [], max_tokens: 8192 })
  assert.equal(native.model, 'client', 'the client body is not modified')
})

test('the saved free list follows the upstream list; a fallback keeps it', () => {
  // Read from the upstream: replaces, so a model no longer free drops out.
  assert.deepEqual(freeModelsUpdate({ apiFreeModels: ['old', 'a'] }, { freeModels: ['a', 'b', 'a'] }), { apiFreeModels: ['a', 'b'] })
  // Built-in fallback: the saved list stays as it is, neither cleared nor widened.
  assert.deepEqual(freeModelsUpdate({ apiFreeModels: ['old'] }, { freeModels: ['fallback'], staticList: true }), {})
  assert.deepEqual(freeModelsUpdate({ apiFreeModels: [] }, { freeModels: ['fallback'], staticList: true }), {})
  // Nothing saved yet: the fallback is all there is.
  assert.deepEqual(freeModelsUpdate({}, { freeModels: ['fallback'], staticList: true }), { apiFreeModels: ['fallback'] })
  // Presets without a free list leave it alone.
  assert.deepEqual(freeModelsUpdate({ apiFreeModels: ['old'] }, {}), {})
})

test('shared free rules used by the main process and the model list', () => {
  assert.equal(hasFreeSuffix(' a/b:free '), true)
  assert.equal(hasFreeSuffix('a/b:freebie'), false)
  assert.equal(inProviderFreeList({ upstreamKind: 'api', apiFreeModels: ['m'] }, 'm'), true)
  assert.equal(inProviderFreeList({ upstreamKind: 'ollama', apiFreeModels: ['m'] }, 'm'), false)
  assert.equal(inProviderFreeList({ upstreamKind: 'api' }, 'm'), false)
})
