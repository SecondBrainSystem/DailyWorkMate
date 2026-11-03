import test from 'node:test'
import assert from 'node:assert/strict'
import { API_PRESETS, CUSTOM_API_PRESET, apiPreset } from '../../src/shared/apiProviders.ts'
import {
  ApiKeyRejected, addApiProvider, apiProviderId, checkApiKey, listApiModels, migrateApiProvider, modelListUrls, refreshApiModels,
  resolveApiTarget, updateApiProvider, validateApiHeaders, type ApiProviderStore,
} from '../../src/main/providers/apiProviders.ts'
import type { Provider } from '../../src/main/store/types.ts'

const LOCAL_HTTP = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//

test('presets: unique ids, valid addresses, plan regions have a key page', () => {
  const ids = API_PRESETS.map(preset => preset.id)
  assert.equal(new Set(ids).size, ids.length)
  for (const preset of API_PRESETS) {
    assert.ok(['vendor', 'relay', 'local'].includes(preset.kind), preset.id)
    const regionIds = preset.regions.map(region => region.id)
    assert.equal(new Set(regionIds).size, regionIds.length, preset.id + ' region ids')
    if (preset.id !== CUSTOM_API_PRESET) assert.ok(preset.regions.length > 0, preset.id)
    for (const region of preset.regions) {
      for (const url of [region.baseUrl, region.anthropicBaseUrl, region.responsesBaseUrl].filter(Boolean) as string[]) {
        assert.doesNotThrow(() => new URL(url), url)
        assert.ok(url.startsWith('https://') || (preset.kind === 'local' && LOCAL_HTTP.test(url + '/')), `${preset.id}/${region.id}: ${url}`)
        assert.ok(!url.endsWith('/'), url)
      }
      assert.match(region.keyUrl, /^https:\/\//, `${preset.id}/${region.id} keyUrl`)
      if (region.plan) assert.ok(region.keyUrl, `${preset.id}/${region.id} plan keyUrl`)
    }
    if (preset.noList) assert.ok(preset.regions.some(region => region.staticModels?.length), preset.id + ' noList has static models')
    if (preset.note) assert.ok(preset.note.zh && preset.note.en, preset.id + ' note')
  }
  // Every preset the plan asks for, and none of the deferred ones.
  for (const id of ['kimi-code', 'zhipu', 'zai', 'stepfun', 'xiaomi', 'volcengine', 'baidu-qianfan', 'tencent-cloud', 'huaweicloud', 'qwen-token-plan', 'bailian-token-plan',
    'mistral', 'groq', 'ollama-cloud', 'nous', 'openrouter', 'opencode-go', 'siliconflow', 'nvidia', 'modelscope', 'together', 'fireworks', 'aihubmix', '302ai', 'cherryin',
    'lmstudio', 'omlx', 'mlx-serve']) assert.ok(apiPreset(id), id)
  for (const id of ['vertex', 'bedrock', 'azure']) assert.equal(API_PRESETS.some(preset => preset.id.includes(id)), false, id)
  assert.ok(apiPreset('zhipu')!.regions.find(region => region.id === 'coding')?.plan)
  assert.deepEqual(apiPreset('volcengine')!.regions.filter(region => region.plan).map(region => region.id), ['coding', 'agent'])
  // Anthropic addresses added to the existing presets.
  assert.equal(apiPreset('deepseek')!.regions[0].anthropicBaseUrl, 'https://api.deepseek.com/anthropic')
  assert.equal(apiPreset('xai')!.regions[0].anthropicBaseUrl, 'https://api.x.ai')
  assert.equal(apiPreset('moonshot')!.regions[0].anthropicBaseUrl, 'https://api.moonshot.cn/anthropic')
  assert.equal(apiPreset('minimax')!.regions[1].anthropicBaseUrl, 'https://api.minimax.io/anthropic')
  assert.equal(apiPreset('qwen')!.regions[0].anthropicBaseUrl, 'https://dashscope.aliyuncs.com/apps/anthropic')
  // Existing addresses are unchanged, so saved providers keep their region.
  assert.equal(apiPreset('deepseek')!.regions[0].baseUrl, 'https://api.deepseek.com')
  assert.deepEqual(apiPreset('zhipu')!.regions.map(region => region.id).filter(id => id !== 'coding'), ['cn', 'intl'])
  for (const preset of API_PRESETS.filter(item => item.kind === 'local')) assert.equal(preset.keyOptional, true, preset.id)
})

function memoryStore(initial: Provider[] = []) {
  const providers = new Map<string, Provider>(initial.map(provider => [provider.id, provider]))
  const keys = new Map<string, string[]>()
  const store: ApiProviderStore = {
    getProvider: id => providers.get(id),
    addProvider: provider => { providers.set(provider.id, provider) },
    updateProvider: (id, updates) => { providers.set(id, { ...providers.get(id)!, ...updates }) },
    keys: id => keys.get(id) || [],
    addKey: (id, _name, key) => { keys.set(id, [...(keys.get(id) || []), key]); return 'account-' + keys.get(id)!.length },
    otherModels: () => new Set(),
  }
  return { store, providers, keys }
}

const saved = (id: string, preset: string, apiEndpoint: string, extra: Partial<Provider> = {}): Provider => ({
  id, name: id, type: 'custom', authType: 'token', apiEndpoint, chatPath: '/chat/completions', headers: {}, enabled: true,
  createdAt: 0, updatedAt: 0, upstreamKind: 'api', apiPreset: preset, apiProtocol: 'openai', ...extra,
})

test('provider ids: default region keeps api-<preset>, other regions get a suffix, legacy ids are kept', () => {
  const zhipu = apiPreset('zhipu')!
  const region = (id: string) => zhipu.regions.find(item => item.id === id)!
  assert.equal(apiProviderId(zhipu, region('cn').baseUrl, region('cn')), 'api-zhipu')
  assert.equal(apiProviderId(zhipu, region('coding').baseUrl, region('coding')), 'api-zhipu-coding')
  // A provider saved before regions, at the international address, keeps its id.
  const legacy = saved('api-zhipu', 'zhipu', region('intl').baseUrl)
  const lookup = (id: string) => id === 'api-zhipu' ? legacy : undefined
  assert.equal(apiProviderId(zhipu, region('intl').baseUrl, region('intl'), lookup), 'api-zhipu')
  assert.equal(apiProviderId(zhipu, region('cn').baseUrl, region('cn'), lookup), 'api-zhipu-cn')
  assert.equal(apiProviderId(zhipu, region('coding').baseUrl, region('coding'), lookup), 'api-zhipu-coding')
  // Same region at another address: the id stays, so the add flow reports the conflict.
  const deepseek = apiPreset('deepseek')!
  const existing = saved('api-deepseek', 'deepseek', 'https://api.deepseek.com')
  assert.equal(apiProviderId(deepseek, 'https://proxy.example/v1', deepseek.regions[0], () => existing), 'api-deepseek')
  assert.match(apiProviderId(apiPreset(CUSTOM_API_PRESET)!, 'http://127.0.0.1:8000/v1'), /^api-custom-[0-9a-f]{12}$/)
})

test('pay as you go and a plan of one preset are two providers', async () => {
  const { store, providers } = memoryStore()
  const list = async () => ({ models: ['glm-5'], authHeader: 'bearer' as const })
  const payg = await addApiProvider({ presetId: 'zai', regionId: 'api', apiKey: 'k1' }, store, list)
  const plan = await addApiProvider({ presetId: 'zai', regionId: 'coding', apiKey: 'k2', headers: { 'X-Trace': 'on' } }, store, list)
  assert.deepEqual([payg.providerId, plan.providerId], ['api-zai', 'api-zai-coding'])
  const coding = providers.get('api-zai-coding')!
  assert.equal(coding.apiEndpoint, 'https://api.z.ai/api/coding/paas/v4')
  assert.deepEqual([coding.apiRegion, coding.apiResponsesEndpoint, coding.apiAnthropicEndpoint, coding.apiAuthHeader], ['coding', 'https://api.z.ai/api/v1', 'https://api.z.ai/api/anthropic', 'bearer'])
  assert.deepEqual(coding.headers, { 'X-Trace': 'on' })
  assert.match(coding.name, /Coding Plan/)
  assert.equal(providers.get('api-zai')!.name, 'Z.ai')
})

test('model list falls back through candidate addresses on 404', async () => {
  assert.deepEqual(modelListUrls('https://api.example.com/api/paas/v4'), [
    'https://api.example.com/api/paas/v4/models', 'https://api.example.com/api/paas/v4/v1/models', 'https://api.example.com/v1/models', 'https://api.example.com/models'])
  assert.deepEqual(modelListUrls('https://api.example.com/v1'), ['https://api.example.com/v1/models', 'https://api.example.com/models'])
  const urls: string[] = []
  const request = async (url: string) => {
    urls.push(url)
    return (url === 'https://api.example.com/models' ? { status: 200, data: { data: [{ id: 'm1' }] } } : { status: 404, data: 'not found' }) as any
  }
  assert.deepEqual(await listApiModels('openai', 'https://api.example.com/api/paas/v4', 'k', request), { models: ['m1'], authHeader: 'bearer' })
  assert.equal(urls.length, 4)
  // Every candidate 404: static models stand in; without them it is an error.
  const missing = async () => ({ status: 404, data: '' }) as any
  assert.deepEqual(await listApiModels('openai', 'https://x.example/v1', 'k', missing, { staticModels: ['a', 'b'] }), { models: ['a', 'b'], staticList: true })
  await assert.rejects(listApiModels('openai', 'https://x.example/v1', 'k', missing), /HTTP 404/)
})

test('model list learns the x-api-key header after a refused Bearer, and reuses the saved header', async () => {
  const calls: Array<Record<string, string>> = []
  const request = async (_url: string, config: any) => {
    calls.push(config.headers)
    return (config.headers['x-api-key'] === 'k' ? { status: 200, data: { data: [{ id: 'm1' }] } } : { status: 401, data: { error: { message: 'bad auth' } } }) as any
  }
  assert.deepEqual(await listApiModels('openai', 'https://gw.example/v1', 'k', request, { headers: { 'X-Custom': '1' } }), { models: ['m1'], authHeader: 'x-api-key' })
  assert.deepEqual(calls.map(headers => headers.Authorization ? 'bearer' : 'x-api-key'), ['bearer', 'x-api-key'])
  assert.equal(calls[1]['X-Custom'], '1')
  calls.length = 0
  await listApiModels('openai', 'https://gw.example/v1', 'k', request, { authHeader: 'x-api-key' })
  assert.equal(calls.length, 1)
  // Both headers refused: the key is reported as rejected.
  const refused = async () => ({ status: 403, data: { error: 'forbidden' } }) as any
  await assert.rejects(listApiModels('openai', 'https://gw.example/v1', 'k', refused), ApiKeyRejected)
})

test('model list follows has_more / last_id pages, at most 10', async () => {
  const afters: Array<string | undefined> = []
  const request = async (_url: string, config: any) => {
    const after = config.params?.after
    afters.push(after)
    const page = after ? Number(after.slice(1)) + 1 : 0
    return { status: 200, data: { data: [{ id: 'm' + page }], has_more: true, last_id: 'm' + page } } as any
  }
  const result = await listApiModels('openai', 'https://pages.example/v1', 'k', request)
  assert.equal(result.models.length, 10)
  assert.deepEqual(afters.slice(0, 3), [undefined, 'm0', 'm1'])
  const short = async (_url: string, config: any) => ({ status: 200, data: config.params?.after ? { data: [{ id: 'b' }], has_more: false } : { data: [{ id: 'a' }], has_more: true, last_id: 'a' } }) as any
  assert.deepEqual((await listApiModels('openai', 'https://pages.example/v1', 'k', short)).models, ['a', 'b'])
})

test('noList plans use static models without asking; status is unknown', async () => {
  let asked = 0
  const request = async () => { asked++; return { status: 200, data: { data: [{ id: 'general-model' }] } } as any }
  const { store, providers } = memoryStore()
  const result = await addApiProvider({ presetId: 'volcengine', regionId: 'agent', apiKey: 'ark-key' }, store, (...args) => listApiModels(args[0], args[1], args[2], request, args[4]))
  assert.equal(asked, 0)
  assert.equal(result.providerId, 'api-volcengine-agent')
  assert.ok(result.models.includes('ark-code-latest'))
  assert.equal(providers.get('api-volcengine-agent')!.status, 'unknown')
  // The pay-as-you-go region has no static list, so it is asked.
  await addApiProvider({ presetId: 'volcengine', regionId: 'api', apiKey: 'ark-key-2' }, store, (...args) => listApiModels(args[0], args[1], args[2], request, args[4]))
  assert.equal(asked, 1)
  assert.equal(providers.get('api-volcengine-api')!.status, 'online')
  assert.deepEqual(await checkApiKey(providers.get('api-volcengine-agent')!, 'ark-key'), { valid: true })
})

test('local servers accept an empty key, once per provider, and send no auth header', async () => {
  const seen: Array<Record<string, string>> = []
  const request = async (_url: string, config: any) => { seen.push(config.headers); return { status: 200, data: { data: [{ id: 'qwen3-coder' }] } } as any }
  const list = (...args: Parameters<typeof listApiModels>) => listApiModels(args[0], args[1], args[2], request, args[4])
  const { store, providers, keys } = memoryStore()
  const first = await addApiProvider({ presetId: 'lmstudio', apiKey: '' }, store, list)
  assert.equal(first.providerId, 'api-lmstudio')
  assert.deepEqual(keys.get('api-lmstudio'), [''])
  assert.deepEqual(seen[0], {})
  assert.equal(providers.get('api-lmstudio')!.apiAuthHeader, undefined)
  assert.equal(providers.get('api-lmstudio')!.credentialFields?.[0].required, false)
  await assert.rejects(addApiProvider({ presetId: 'lmstudio', apiKey: '  ' }, store, list), /without a key/)
  await addApiProvider({ presetId: 'lmstudio', apiKey: 'lm-key' }, store, list)
  assert.deepEqual(keys.get('api-lmstudio'), ['', 'lm-key'])
  assert.deepEqual(await refreshApiModels('api-lmstudio', store, list), ['qwen3-coder'])
  await assert.rejects(addApiProvider({ presetId: 'openai', apiKey: '' }, store, list), /valid API key/)
})

test('header validation rejects bad names, hop-by-hop headers, line breaks and long values', () => {
  assert.deepEqual(validateApiHeaders(undefined), {})
  const input = { 'HTTP-Referer': ' https://app.example ', 'X-OpenRouter-Title': 'Chat2API' }
  const output = validateApiHeaders(input)
  assert.deepEqual(output, { 'HTTP-Referer': 'https://app.example', 'X-OpenRouter-Title': 'Chat2API' })
  assert.notEqual(output, input)
  for (const name of ['Host', 'content-length', 'Connection', 'Transfer-Encoding']) assert.throws(() => validateApiHeaders({ [name]: 'x' }), /cannot be set/)
  assert.throws(() => validateApiHeaders({ 'bad name': 'x' }), /Invalid header name/)
  assert.throws(() => validateApiHeaders({ 'X:Y': 'x' }), /Invalid header name/)
  assert.throws(() => validateApiHeaders({ 'X-A': 'a\r\nInjected: 1' }), /line breaks/)
  assert.throws(() => validateApiHeaders({ 'X-A': 'a'.repeat(4097) }), /too long/)
  assert.throws(() => validateApiHeaders({ 'X-A': 1 }), /must be text/)
  assert.throws(() => validateApiHeaders({ 'x-a': '1', 'X-A': '2' }), /Duplicate/)
  assert.throws(() => validateApiHeaders(['x']), /Invalid request headers/)
  assert.doesNotThrow(() => validateApiHeaders({ 'X-A': 'a'.repeat(4096) }))
})

test('apiProviders:update sets headers and addresses; null clears them', () => {
  const { store, providers } = memoryStore([saved('api-openrouter', 'openrouter', 'https://openrouter.ai/api/v1', { apiRegion: 'global' })])
  const result = updateApiProvider({ providerId: 'api-openrouter', headers: { 'HTTP-Referer': 'https://me.example' }, anthropicBaseUrl: 'https://openrouter.ai/api/', responsesBaseUrl: 'https://openrouter.ai/api/v1' }, store)
  assert.deepEqual(result, { providerId: 'api-openrouter', headers: { 'HTTP-Referer': 'https://me.example' }, anthropicBaseUrl: 'https://openrouter.ai/api', responsesBaseUrl: 'https://openrouter.ai/api/v1' })
  assert.equal(providers.get('api-openrouter')!.apiAnthropicEndpoint, 'https://openrouter.ai/api')
  const cleared = updateApiProvider({ providerId: 'api-openrouter', responsesBaseUrl: null }, store)
  assert.equal(cleared.responsesBaseUrl, undefined)
  assert.equal(providers.get('api-openrouter')!.apiResponsesEndpoint, undefined)
  assert.deepEqual(providers.get('api-openrouter')!.headers, { 'HTTP-Referer': 'https://me.example' })
  assert.throws(() => updateApiProvider({ providerId: 'api-openrouter', headers: { Host: 'evil' } }, store), /cannot be set/)
  assert.throws(() => updateApiProvider({ providerId: 'api-openrouter', anthropicBaseUrl: 'ftp://x' }, store), /Invalid Anthropic address/)
  assert.throws(() => updateApiProvider({ providerId: 'missing' }, store), /not found/)
  assert.throws(() => updateApiProvider(null as any, store), /Invalid update request/)
})

test('refresh uses the saved auth header and migrates a provider saved before regions', async () => {
  const legacy = saved('api-deepseek', 'deepseek', 'https://api.deepseek.com', { apiAuthHeader: 'x-api-key' })
  const { store, providers, keys } = memoryStore([legacy])
  keys.set('api-deepseek', ['sk-1'])
  let options: any
  const models = await refreshApiModels('api-deepseek', store, async (...args) => { options = args[4]; return { models: ['deepseek-chat'], authHeader: 'x-api-key' as const } })
  assert.deepEqual(models, ['deepseek-chat'])
  assert.equal(options.authHeader, 'x-api-key')
  const migrated = providers.get('api-deepseek')!
  assert.deepEqual([migrated.apiRegion, migrated.apiAnthropicEndpoint, migrated.apiResponsesEndpoint], ['global', 'https://api.deepseek.com/anthropic', 'https://api.deepseek.com/v1'])
  // A custom address has no region: nothing to migrate.
  assert.equal(migrateApiProvider(saved('api-deepseek', 'deepseek', 'https://proxy.example/v1')), null)
  assert.equal(migrateApiProvider(migrated), null)
  assert.equal(resolveApiTarget({ presetId: 'kimi-code', regionId: 'cn' }).baseUrl, 'https://api.kimi.com/coding/v1')
})

test('refresh skips an empty key in favour of a real one; only key-optional presets fall back to no key', async () => {
  const { store, keys } = memoryStore([saved('api-openai', 'openai', 'https://api.openai.com/v1'), saved('api-lmstudio', 'lmstudio', 'http://localhost:1234/v1')])
  const used: string[] = []
  const list = async (...args: Parameters<typeof listApiModels>) => { used.push(args[2]); return { models: ['m'] } }
  keys.set('api-openai', ['', 'sk-real'])
  await refreshApiModels('api-openai', store, list)
  assert.deepEqual(used, ['sk-real'])
  keys.set('api-openai', [''])
  await assert.rejects(refreshApiModels('api-openai', store, list), /Add an API key first/)
  keys.set('api-lmstudio', ['', 'lm-key'])
  await refreshApiModels('api-lmstudio', store, list)
  keys.set('api-lmstudio', [''])
  await refreshApiModels('api-lmstudio', store, list)
  assert.deepEqual(used, ['sk-real', 'lm-key', ''])
})

test('adding a key to a set-up provider with different headers is refused, not ignored', async () => {
  const { store, keys } = memoryStore()
  const list = async () => ({ models: ['m'] })
  await addApiProvider({ presetId: 'openrouter', apiKey: 'k1', headers: { 'HTTP-Referer': 'https://a.example' } }, store, list)
  await assert.rejects(addApiProvider({ presetId: 'openrouter', apiKey: 'k2', headers: { 'HTTP-Referer': 'https://b.example' } }, store, list), /provider settings/)
  await assert.rejects(addApiProvider({ presetId: 'openrouter', apiKey: 'k2', headers: { 'X-Other': '1' } }, store, list), /provider settings/)
  assert.deepEqual(keys.get('api-openrouter'), ['k1'])
  // No headers, or the same ones (any case), join the provider as before.
  await addApiProvider({ presetId: 'openrouter', apiKey: 'k2' }, store, list)
  await addApiProvider({ presetId: 'openrouter', apiKey: 'k3', headers: { 'http-referer': 'https://a.example' } }, store, list)
  assert.deepEqual(keys.get('api-openrouter'), ['k1', 'k2', 'k3'])
})
