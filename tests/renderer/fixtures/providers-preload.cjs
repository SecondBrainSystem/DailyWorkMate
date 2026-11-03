// Providers page fixture: one web provider, one Ollama node (shown on its own page), official APIs added through the mock.
// The API mock follows src/main/providers/apiProviders.ts (provider id rule, header and key checks, updates); the
// preset data comes from the real src/shared/apiProviders.ts through the check script ('providers-qa:presets').
const { contextBridge, ipcRenderer } = require('electron')
// sessionStorage lets a check switch language across a reload; the command-line flag sets the first one.
const language = sessionStorage.getItem('providersQA.language') || (process.argv.includes('--providers-qa-zh') ? 'zh-CN' : 'en-US')
localStorage.setItem('i18nextLng', language)
const calls = []
const config = { proxyHost: '127.0.0.1', proxyPort: 11434, apiKeys: [], enableApiKey: false, theme: 'light', language, modelMappings: {}, modelFeatureDefaults: { vision: 'auto', thinking: 'auto' } }
let providers = [
  { id: 'deepseek', name: 'DeepSeek', type: 'builtin', authType: 'userToken', apiEndpoint: 'https://chat.deepseek.com', headers: {}, enabled: true, createdAt: 0, updatedAt: 0, supportedModels: ['deepseek-v4-flash'], status: 'online' },
  { id: 'ollama-node', name: 'Ollama 10.0.0.2:11434', type: 'custom', authType: 'token', apiEndpoint: 'http://10.0.0.2:11434', headers: {}, enabled: true, createdAt: 0, updatedAt: 0, supportedModels: ['qwen3:8b'], upstreamKind: 'ollama', status: 'online' },
]
let accounts = [{ id: 'web-1', providerId: 'deepseek', name: 'Web', status: 'active', credentials: {}, createdAt: 0, updatedAt: 0 }]

/** Providers set up behind the page's back (as by another window): the mock knows them, the page's list does not. */
const unseen = new Set()
const presets = ipcRenderer.sendSync('providers-qa:presets') || []
const CUSTOM = 'openai-compatible'
const DEEPSEEK_MODELS = ['deepseek-v4-flash', 'deepseek-chat', 'deepseek-reasoner']
// Errors cross IPC with this prefix, as from ipcMain.handle.
const remote = message => new Error("Error invoking remote method 'apiProviders:add': Error: " + message)
const remoteUpdate = message => new Error("Error invoking remote method 'apiProviders:update': Error: " + message)

function normalizeApiBaseUrl(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) throw new Error('Enter the API address')
  const url = new URL(value.trim())
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('The API address must start with https:// or http://')
  if (url.username || url.password) throw new Error('Do not put credentials in the API address')
  url.hash = ''; url.search = ''
  return url.toString().replace(/\/+$/, '')
}
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding'])
function validateApiHeaders(value) {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('请求头格式无效 / Invalid request headers')
  const entries = Object.entries(value)
  if (entries.length > 32) throw new Error('请求头最多 32 个 / At most 32 request headers are allowed')
  const seen = new Set()
  return Object.fromEntries(entries.map(([rawName, raw]) => {
    const name = rawName.trim()
    const shown = JSON.stringify(name.slice(0, 60))
    if (!name || name.length > 256 || !HEADER_NAME.test(name)) throw new Error(`请求头名称无效：${shown} / Invalid header name: ${shown}`)
    const lower = name.toLowerCase()
    if (FORBIDDEN_HEADERS.has(lower)) throw new Error(`不能自定义请求头 ${name} / The ${name} header cannot be set`)
    if (seen.has(lower)) throw new Error(`请求头重复：${name} / Duplicate header: ${name}`)
    seen.add(lower)
    if (typeof raw !== 'string') throw new Error(`请求头 ${name} 的值必须是文本 / The value of ${name} must be text`)
    if (/[\r\n\0]/.test(raw)) throw new Error(`请求头 ${name} 的值不能包含换行 / The value of ${name} cannot contain line breaks`)
    if (raw.length > 4096) throw new Error(`请求头 ${name} 的值过长（最多 4096 字符）/ The value of ${name} is too long (max 4096 characters)`)
    return [name, raw.trim()]
  }))
}
const sameHeaders = (a, b) => {
  const lower = headers => Object.entries(headers).map(([name, value]) => JSON.stringify([name.toLowerCase(), value])).sort().join()
  return lower(a) === lower(b)
}
const presetOf = id => presets.find(preset => preset.id === id)
function apiRegionOf(provider) {
  const preset = presetOf(provider.apiPreset)
  if (!preset) return undefined
  if (provider.apiRegion) return preset.regions.find(region => region.id === provider.apiRegion)
  return preset.regions.find(region => region.baseUrl === provider.apiEndpoint)
}
function migrateApiProvider(provider) {
  if (provider.upstreamKind !== 'api' || provider.apiRegion) return null
  const region = presetOf(provider.apiPreset)?.regions.find(item => item.baseUrl === provider.apiEndpoint)
  if (!region) return null
  return {
    apiRegion: region.id,
    ...(provider.apiAnthropicEndpoint === undefined && region.anthropicBaseUrl ? { apiAnthropicEndpoint: region.anthropicBaseUrl } : {}),
    ...(provider.apiResponsesEndpoint === undefined && region.responsesBaseUrl ? { apiResponsesEndpoint: region.responsesBaseUrl } : {}),
  }
}
async function addressHash(baseUrl) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(baseUrl))
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('').slice(0, 12)
}
async function apiProviderId(preset, baseUrl, region) {
  if (preset.id === CUSTOM) return 'api-custom-' + await addressHash(baseUrl)
  const base = 'api-' + preset.id
  if (!region) return base
  const isDefault = region.id === preset.regions[0]?.id
  const current = providers.find(item => item.id === base)
  if (!current) return isDefault ? base : base + '-' + region.id
  if (current.apiEndpoint === baseUrl) return base
  const currentRegion = apiRegionOf(current)
  if (currentRegion?.id === region.id || (!currentRegion && isDefault)) return base
  return base + '-' + region.id
}
const modelsFor = (preset, region) => preset.id === 'deepseek' ? DEEPSEEK_MODELS : region?.staticModels?.length ? region.staticModels : [preset.id + '-chat', preset.id + '-reasoner']
const identity = models => Object.fromEntries(models.map(model => [model, model]))
const otherModels = providerId => new Set(providers.filter(item => item.id !== providerId && item.enabled).flatMap(item => item.supportedModels || []))

async function addApiProvider(input) {
  calls.push({ operation: 'addApiProvider', input })
  await new Promise(resolve => setTimeout(resolve, 150))
  if (input.apiKey === 'sk-bad') throw remote('The API key was rejected (HTTP 401): Authentication Fails')
  try {
    const preset = presetOf(input.presetId)
    if (!preset) throw new Error('Unknown API provider')
    const region = preset.id === CUSTOM ? undefined : preset.regions.find(item => item.id === input.regionId) ?? preset.regions[0]
    const baseUrl = preset.id === CUSTOM || input.baseUrl?.trim() ? normalizeApiBaseUrl(input.baseUrl) : region.baseUrl
    const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
    if (!apiKey && !preset.keyOptional) throw new Error('Enter a valid API key')
    const headers = validateApiHeaders(input.headers)
    const providerId = await apiProviderId(preset, baseUrl, region)
    const existing = providers.find(item => item.id === providerId)
    if (existing && existing.upstreamKind !== 'api') throw new Error('Another provider already uses this ID')
    if (existing && existing.apiEndpoint !== baseUrl) throw new Error('This provider is already set up with ' + existing.apiEndpoint + '. Change its address or remove it first.')
    if (existing && Object.keys(headers).length && !sameHeaders(headers, existing.headers ?? {})) {
      throw new Error('这个供应商已经设置好了，请在供应商设置中修改请求头 / This provider is already set up. Change its request headers in the provider settings.')
    }
    const keys = accounts.filter(account => account.providerId === providerId).map(account => account.credentials.apiKey ?? '')
    if (existing && keys.includes(apiKey)) throw new Error(apiKey ? 'This API key has already been added' : '这个服务已经有一个不填 Key 的账号 / An account without a key has already been added')
    const atRegion = region && region.baseUrl === baseUrl ? region : undefined
    const models = modelsFor(preset, atRegion)
    const now = 1
    let all = models
    const name = existing?.name ?? (preset.id === CUSTOM
      ? (typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 50) : new URL(baseUrl).host)
      : providerId === 'api-' + preset.id || !region ? preset.name : preset.name + ' · ' + region.label)
    if (existing) {
      all = [...new Set([...(existing.supportedModels || []), ...models])].sort((a, b) => a.localeCompare(b))
      providers = providers.map(item => item.id === providerId ? { ...item, ...(migrateApiProvider(item) ?? {}), supportedModels: all, modelMappings: { ...identity(all), ...item.modelMappings } } : item)
    } else {
      providers = [...providers, {
        id: providerId, name, type: 'custom', authType: 'token', apiEndpoint: baseUrl, chatPath: preset.protocol === 'anthropic' ? '/v1/messages' : '/chat/completions', headers, enabled: true,
        createdAt: now, updatedAt: now, description: region?.label ?? new URL(baseUrl).host, supportedModels: models, modelMappings: identity(models), status: 'online',
        upstreamKind: 'api', apiPreset: preset.id, apiProtocol: preset.protocol,
        ...(atRegion ? { apiRegion: atRegion.id } : {}),
        ...(atRegion?.anthropicBaseUrl ? { apiAnthropicEndpoint: atRegion.anthropicBaseUrl } : {}),
        ...(atRegion?.responsesBaseUrl ? { apiResponsesEndpoint: atRegion.responsesBaseUrl } : {}),
        credentialFields: [{ name: 'apiKey', label: 'API Key', type: 'password', required: !preset.keyOptional, placeholder: preset.keyPlaceholder || 'API key' }],
      }]
    }
    const accountId = 'key-' + accounts.length
    accounts = [...accounts, { id: accountId, providerId, name: name + (apiKey ? ' ····' + apiKey.slice(-4) : ' · no key'), status: 'active', credentials: { apiKey }, createdAt: now, updatedAt: now }]
    const others = otherModels(providerId)
    return { providerId, accountId, models: all, addedKey: !!existing, sharedModels: models.filter(model => others.has(model)) }
  } catch (error) { throw remote(error.message) }
}

function optionalAddress(value, field) {
  if (value === undefined) return undefined
  if (value === null || (typeof value === 'string' && !value.trim())) return null
  try { return normalizeApiBaseUrl(value) } catch (error) { throw new Error(`${field} 地址无效 / Invalid ${field} address: ${error.message}`) }
}
async function updateApiProvider(update) {
  calls.push({ operation: 'updateApiProvider', update })
  await new Promise(resolve => setTimeout(resolve, 100))
  try {
    const provider = providers.find(item => item.id === update?.providerId)
    if (!provider || provider.upstreamKind !== 'api') throw new Error('找不到这个 API 供应商 / API provider not found')
    const headers = update.headers === undefined ? undefined : validateApiHeaders(update.headers)
    const anthropic = optionalAddress(update.anthropicBaseUrl, 'Anthropic')
    const responses = optionalAddress(update.responsesBaseUrl, 'Responses')
    const changes = {
      ...(migrateApiProvider(provider) ?? {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(anthropic !== undefined ? { apiAnthropicEndpoint: anthropic ?? undefined } : {}),
      ...(responses !== undefined ? { apiResponsesEndpoint: responses ?? undefined } : {}),
    }
    const next = { ...provider, ...changes }
    providers = providers.map(item => item.id === provider.id ? next : item)
    return {
      providerId: provider.id, headers: { ...(next.headers ?? {}) },
      ...(next.apiAnthropicEndpoint ? { anthropicBaseUrl: next.apiAnthropicEndpoint } : {}),
      ...(next.apiResponsesEndpoint ? { responsesBaseUrl: next.apiResponsesEndpoint } : {}),
    }
  } catch (error) { throw remoteUpdate(error.message) }
}

contextBridge.exposeInMainWorld('electronAPI', {
  config: { get: async () => config, update: async () => true, onConfigChanged: () => () => {} },
  proxy: { getStatus: async () => ({ isRunning: true, port: 11434, host: '127.0.0.1' }), onStatusChanged: () => () => {}, start: async () => true, stop: async () => true },
  providers: {
    getAll: async () => providers.filter(item => !unseen.has(item.id)), getBuiltin: async () => [providers[0]],
    update: async (id, updates) => { providers = providers.map(item => item.id === id ? { ...item, ...updates } : item); return providers.find(item => item.id === id) },
    checkStatus: async id => ({ providerId: id, status: 'online', latency: 1 }),
    updateModels: async id => { calls.push({ operation: 'updateModels', id }); return { success: true, modelsCount: 3 } },
    delete: async id => { providers = providers.filter(item => item.id !== id); return true },
  },
  accounts: { getAll: async () => accounts },
  app: {
    openExternal: async url => { calls.push({ operation: 'openExternal', url }) },
    addApiProvider,
    updateApiProvider,
  },
})
contextBridge.exposeInMainWorld('providersQA', {
  calls: () => calls,
  provider: id => providers.find(item => item.id === id),
  accounts: providerId => accounts.filter(account => account.providerId === providerId).map(account => ({ name: account.name, apiKey: account.credentials.apiKey })),
  /** Adds a provider behind the page's back, as another window would; the page's list does not show it. */
  seedProvider: provider => { providers = [...providers, provider]; unseen.add(provider.id) },
})
