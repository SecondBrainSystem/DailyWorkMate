import axios, { type AxiosResponse } from 'axios'
import { createHash } from 'node:crypto'
import {
  CLINE_CLIENT_HEADERS, CLINE_FREE_FALLBACK, CUSTOM_API_PRESET, apiPreset, chatModelIds,
  type ApiAuthHeader, type ApiModelList, type ApiPreset, type ApiProviderInput, type ApiProviderResult,
  type ApiProviderUpdate, type ApiProviderUpdateResult, type ApiRegion,
} from '../../shared/apiProviders.ts'
import type { Provider } from '../store/types.ts'
import type { ModelMeta } from '../catalog/modelsDev.ts'
import { hasFreeSuffix, inProviderFreeList } from '../../shared/freeModels.ts'

export { CLINE_CLIENT_VERSION, CLINE_FREE_FALLBACK } from '../../shared/apiProviders.ts'

const TIMEOUT = 20000
const MAX_PAGES = 10
export const ANTHROPIC_VERSION = '2023-06-01'
/** Cline's own clients give the recommended-models feed 8 seconds. */
const CLINE_FEED_TIMEOUT = 8000
/** The add-time key check is a real (tiny) completion, so it gets longer than a list read. */
const CLINE_VERIFY_TIMEOUT = 45000
const MAX_MODEL_ID = 200

/** The key was refused (401/403), as opposed to a network or server problem. */
export class ApiKeyRejected extends Error {}

export function normalizeApiBaseUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) throw new Error('Enter the API address')
  const url = new URL(value.trim())
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('The API address must start with https:// or http://')
  if (url.username || url.password) throw new Error('Do not put credentials in the API address')
  url.hash = ''; url.search = ''
  return url.toString().replace(/\/+$/, '')
}

/** A usable API key. With `optional` (local servers), an empty or missing key is allowed and returned as ''. */
export function apiKeyValue(value: unknown, optional = false): string {
  const key = typeof value === 'string' ? value.trim() : ''
  if (!key && optional && (value === undefined || value === null || typeof value === 'string')) return ''
  if (!key || key.length > 4096 || /\s/.test(key)) throw new Error('Enter a valid API key')
  return key
}

/** RFC 7230 token characters. */
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
/** Headers the HTTP client owns; letting a user set them breaks or smuggles requests. */
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding'])
const MAX_HEADERS = 32
const MAX_HEADER_VALUE = 4096

/** Validates user-supplied request headers and returns a fresh copy. Values are never echoed in errors. */
export function validateApiHeaders(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('请求头格式无效 / Invalid request headers')
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > MAX_HEADERS) throw new Error(`请求头最多 ${MAX_HEADERS} 个 / At most ${MAX_HEADERS} request headers are allowed`)
  const seen = new Set<string>()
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
    if (raw.length > MAX_HEADER_VALUE) throw new Error(`请求头 ${name} 的值过长（最多 ${MAX_HEADER_VALUE} 字符）/ The value of ${name} is too long (max ${MAX_HEADER_VALUE} characters)`)
    return [name, raw.trim()]
  }))
}

/** Preset, region and address for an add request; a custom address replaces the preset default. */
export function resolveApiTarget(input: Pick<ApiProviderInput, 'presetId' | 'regionId' | 'baseUrl'>) {
  const preset = apiPreset(input.presetId)
  if (!preset) throw new Error('Unknown API provider')
  if (preset.id === CUSTOM_API_PRESET) return { preset, region: undefined, baseUrl: normalizeApiBaseUrl(input.baseUrl) }
  const region = preset.regions.find(item => item.id === input.regionId) ?? preset.regions[0]
  return { preset, region, baseUrl: input.baseUrl?.trim() ? normalizeApiBaseUrl(input.baseUrl) : region.baseUrl }
}

/** The preset region a stored provider belongs to: its saved `apiRegion`, else the region with its address. */
export function apiRegionOf(provider: Pick<Provider, 'apiPreset' | 'apiEndpoint'> & Partial<Pick<Provider, 'apiRegion'>>): ApiRegion | undefined {
  const preset = apiPreset(provider.apiPreset)
  if (!preset) return undefined
  if (provider.apiRegion) return preset.regions.find(region => region.id === provider.apiRegion)
  return preset.regions.find(region => region.baseUrl === provider.apiEndpoint)
}

/**
 * models.dev provider ids for an API provider: its region's catalogue, else its preset's. Undefined for
 * other providers and for addresses no preset describes (the custom entry): their models are not
 * looked up, so a same-named model elsewhere never lends them a limit or a free flag.
 */
export function apiCatalogIds(provider: Pick<Provider, 'upstreamKind' | 'apiPreset' | 'apiEndpoint'> & Partial<Pick<Provider, 'apiRegion'>>): string[] | undefined {
  if (provider.upstreamKind !== 'api') return undefined
  const catalog = apiRegionOf(provider)?.catalog ?? apiPreset(provider.apiPreset)?.catalog
  return catalog ? [catalog] : undefined
}

/** The models.dev lookup, injected so this module stays free of Electron. */
export type ModelMetaLookup = (modelId: string, catalogIds?: readonly string[]) => ModelMeta | undefined

/** Metadata of an API provider's model, read live from the catalogue (never stored); undefined when unknown. */
export function apiModelMeta(provider: Pick<Provider, 'upstreamKind' | 'apiPreset' | 'apiEndpoint'> & Partial<Pick<Provider, 'apiRegion'>>, model: string, lookup: ModelMetaLookup): ModelMeta | undefined {
  const catalogIds = apiCatalogIds(provider)
  if (!catalogIds || typeof model !== 'string' || !model.trim()) return undefined
  try {
    return lookup(model, catalogIds)
  } catch (error) {
    console.warn('[ApiProviders] Model metadata lookup failed:', errorText(error))
    return undefined
  }
}

export { FREE_MODEL_SUFFIX } from '../../shared/freeModels.ts'

/**
 * Whether a provider serves this model for free: the id ends in `:free`, the provider lists it as
 * free (`apiFreeModels`, e.g. Cline), or models.dev prices it at 0. Prices are never shown (D3).
 */
export function isFreeApiModel(provider: Partial<Pick<Provider, 'upstreamKind' | 'apiFreeModels'>>, model: string, meta?: Pick<ModelMeta, 'free'>): boolean {
  if (typeof model !== 'string' || !model) return false
  if (hasFreeSuffix(model) || inProviderFreeList(provider, model)) return true
  return provider.upstreamKind === 'api' && meta?.free === true
}

/** A provider that serves a listed model, with the provider's own id for it and its metadata. */
export interface ServedModel {
  provider: Partial<Pick<Provider, 'upstreamKind' | 'apiFreeModels'>>
  actualModel: string
  meta?: Pick<ModelMeta, 'free'>
}

/**
 * Whether a listed model is free to use: its id ends in `:free`, or every provider that would serve
 * it serves it for free. A model that is free on one provider but billed on another is not marked,
 * since routing may pick either.
 */
export function isFreeListedModel(modelId: string, served: readonly ServedModel[]): boolean {
  if (hasFreeSuffix(modelId)) return true
  return served.length > 0 && served.every(item => isFreeApiModel(item.provider, item.actualModel, item.meta))
}

/** Highest default `max_tokens` for Anthropic requests when the model's output limit is known. */
export const ANTHROPIC_MAX_DEFAULT_TOKENS = 32000
/** Default `max_tokens` for Anthropic requests when the output limit is unknown. */
export const ANTHROPIC_FALLBACK_MAX_TOKENS = 8192

/** `max_tokens` for an Anthropic request that has none: min(output limit, 32000), else 8192. */
export function anthropicDefaultMaxTokens(outputLimit?: number): number {
  return isLimit(outputLimit) ? Math.min(outputLimit, ANTHROPIC_MAX_DEFAULT_TOKENS) : ANTHROPIC_FALLBACK_MAX_TOKENS
}

function isLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/**
 * A token count held to the model's known output limit; anything else (no limit, not a number,
 * already within it) comes back unchanged. Only ever lowers the value.
 */
export function capMaxTokens<T>(value: T, outputLimit?: number): T | number {
  return isLimit(outputLimit) && typeof value === 'number' && value > outputLimit ? outputLimit : value
}

/**
 * Fields an API provider saved before regions existed is missing: its region, found by its address, and
 * that region's Anthropic and Responses addresses. Null when nothing applies (custom address, already done).
 */
export function migrateApiProvider(provider: Provider): Partial<Provider> | null {
  if (provider.upstreamKind !== 'api' || provider.apiRegion) return null
  const region = apiPreset(provider.apiPreset)?.regions.find(item => item.baseUrl === provider.apiEndpoint)
  if (!region) return null
  return {
    apiRegion: region.id,
    ...(provider.apiAnthropicEndpoint === undefined && region.anthropicBaseUrl ? { apiAnthropicEndpoint: region.anthropicBaseUrl } : {}),
    ...(provider.apiResponsesEndpoint === undefined && region.responsesBaseUrl ? { apiResponsesEndpoint: region.responsesBaseUrl } : {}),
  }
}

/**
 * Provider id for a preset address. The default region (or an existing `api-<preset>` at the same address)
 * keeps `api-<preset>`; another region gets `api-<preset>-<region>`, so a pay-as-you-go and a plan provider
 * of one preset can live side by side. The custom entry keeps its address hash.
 */
export function apiProviderId(preset: ApiPreset, baseUrl: string, region?: ApiRegion, getProvider?: (id: string) => Provider | undefined) {
  if (preset.id === CUSTOM_API_PRESET) return 'api-custom-' + createHash('sha256').update(baseUrl).digest('hex').slice(0, 12)
  const base = 'api-' + preset.id
  if (!region) return base
  const isDefault = region.id === preset.regions[0]?.id
  const current = getProvider?.(base)
  if (!current) return isDefault ? base : base + '-' + region.id
  if (current.apiEndpoint === baseUrl) return base
  const currentRegion = apiRegionOf(current)
  // Same region at another address: keep the id so the caller reports the conflict.
  if (currentRegion?.id === region.id || (!currentRegion && isDefault)) return base
  return base + '-' + region.id
}

const detail = (response: AxiosResponse) => {
  const data = response.data
  const message = typeof data?.error === 'string' ? data.error : data?.error?.message || data?.message || (typeof data === 'string' ? data : '')
  return message ? ': ' + String(message).slice(0, 300) : ''
}

// Gemini and xAI answer an invalid key with 400 rather than 401.
const isKeyRejection = (response: AxiosResponse) =>
  response.status === 401 || response.status === 403 || (response.status === 400 && /api[ _-]?key|unauthori[sz]ed|authenticat/i.test(detail(response)))

function assertListed(response: AxiosResponse) {
  if (isKeyRejection(response)) throw new ApiKeyRejected('The API key was rejected (HTTP ' + response.status + ')' + detail(response))
  if (response.status !== 200) throw new Error('Could not read the model list (HTTP ' + response.status + ')' + detail(response))
}

export interface ApiModelListOptions {
  /** Header learned on an earlier read; tried first. */
  authHeader?: ApiAuthHeader
  /** Returned when the address has no list (every candidate is 404) or `noList` is set. */
  staticModels?: string[]
  /** Skip the request and return `staticModels` (when there are any). */
  noList?: boolean
  /** The provider's custom request headers. */
  headers?: Record<string, string>
}
export interface ApiModelListResult {
  models: string[]
  /** The header the key was accepted in (OpenAI-style lists with a key only). */
  authHeader?: ApiAuthHeader
  /** The models are the preset's static list; the key was not verified. */
  staticList?: boolean
  /** Models the upstream marks as free (Cline); saved as the provider's `apiFreeModels`. */
  freeModels?: string[]
}

type Get = (url: string, config?: any) => Promise<AxiosResponse>
type Post = (url: string, data?: any, config?: any) => Promise<AxiosResponse>

/**
 * A preset's client headers merged over the provider's own: a client header replaces a user header
 * of the same name in any letter case; the user's other headers are kept. Returns a new object.
 */
export function withClientHeaders(headers: Record<string, string> | undefined, clientHeaders: Record<string, string> | undefined): Record<string, string> {
  const own = headers ?? {}
  if (!clientHeaders) return { ...own }
  const replaced = new Set(Object.keys(clientHeaders).map(name => name.toLowerCase()))
  return { ...Object.fromEntries(Object.entries(own).filter(([name]) => !replaced.has(name.toLowerCase()))), ...clientHeaders }
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

/**
 * Cline's free models, from the feed its own clients build their pickers from:
 * `GET {baseUrl}/ai/cline/recommended-models`, with the desktop app's headers and no key.
 * Only `free` is taken; `clinePass` is a paid plan. Ids keep the feed's order (recommended first).
 * Adapted from yetone/magpie (MIT): internal/provider/cline.go (clineFeed).
 */
export async function listClineFreeModels(baseUrl: string, request: Get = axios.get): Promise<string[]> {
  const url = normalizeApiBaseUrl(baseUrl) + '/ai/cline/recommended-models'
  const response = await request(url, {
    timeout: CLINE_FEED_TIMEOUT, validateStatus: () => true,
    headers: { ...CLINE_CLIENT_HEADERS, Accept: 'application/json' },
  })
  if (response.status !== 200) throw new Error(`读取 Cline 免费模型列表失败（HTTP ${response.status}）/ Could not read Cline's free model list (HTTP ${response.status})${detail(response)}`)
  const free = response.data?.free
  if (!Array.isArray(free)) throw new Error('Cline 免费模型列表格式无效 / Cline returned an invalid free model list')
  const ids = free
    .map((entry: unknown) => (entry && typeof entry === 'object' ? (entry as { id?: unknown }).id : undefined))
    .filter((id: unknown): id is string => typeof id === 'string' && id.trim().length > 0 && id.length <= MAX_MODEL_ID && !/[\s\0]/.test(id.trim()))
    .map(id => id.trim())
  return [...new Set(ids)]
}

/** Cline's refusal of a free model whose day is used up ("Daily free limit reached on model …").
 * Adapted from yetone/magpie (MIT): internal/gateway/routing.go (clineFreeLimit). */
const CLINE_FREE_LIMIT = /free limit reached on model/i
const KEY_WORDS = /api[ _-]?key|unauthori[sz]ed|authenticat/i

/** The model itself is gone or not served, as opposed to a problem with the key. */
const MODEL_GONE = /model[^.\n]{0,80}?(?:not found|does not exist|doesn't exist|not supported|unavailable|no longer)|model_not_found|(?:no such|unknown|unsupported|invalid) model|模型不存在|模型.{0,20}(?:不存在|不支持|已下线)/i
/** At most this many free models are asked when earlier ones are gone. */
const CLINE_VERIFY_MODELS = 3

/**
 * Proves a Cline key with a minimal completion (each spends one request of a model's free allowance,
 * so this runs only when a key is added). 401/403 throw `ApiKeyRejected`; a 2xx or any 429 (the key
 * passed authentication; the model is busy or used up today) prove the key works. A model that is
 * gone (404, or an error saying so) is skipped for the next free model, at most 3 in all; anything
 * else throws with Cline's reason. The reply comes straight from Cline, not through the forwarder,
 * so a whole reply may still be wrapped as `{success, data | error}`.
 */
export async function verifyClineKey(baseUrl: string, apiKey: string, models: string | readonly string[], post: Post = axios.post): Promise<void> {
  const key = apiKeyValue(apiKey)
  const candidates = [...new Set((typeof models === 'string' ? [models] : [...(models ?? [])])
    .filter((model): model is string => typeof model === 'string' && model.trim().length > 0).map(model => model.trim()))].slice(0, CLINE_VERIFY_MODELS)
  if (!candidates.length) throw new Error('没有可用来校验 Key 的 Cline 免费模型 / No Cline free model to verify the key with')
  const url = normalizeApiBaseUrl(baseUrl) + '/chat/completions'
  let lastGone = ''
  for (const model of candidates) {
    let response: AxiosResponse
    try {
      response = await post(url,
        { model, messages: [{ role: 'user', content: 'Reply with OK.' }], max_tokens: 16, stream: false },
        {
          timeout: CLINE_VERIFY_TIMEOUT, validateStatus: () => true,
          headers: { ...CLINE_CLIENT_HEADERS, 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer ' + key },
        })
    } catch (error) {
      throw new Error(`无法连接 Cline 校验 Key / Could not reach Cline to verify the key: ${errorText(error)}`)
    }
    const status = response.status
    const refused = response.data?.success === false
    const reason = detail(response)
    if (status === 401 || status === 403 || (refused && KEY_WORDS.test(reason))) {
      throw new ApiKeyRejected(`Cline 拒绝了这个 Key（HTTP ${status}）/ Cline rejected the key (HTTP ${status})${reason}`)
    }
    if (status >= 200 && status < 300 && !refused) return
    // Any 429 comes after authentication: the key works; only this model is busy or used up today.
    if (status === 429) return
    const text = typeof response.data === 'string' ? response.data : JSON.stringify(response.data ?? '')
    if (refused && CLINE_FREE_LIMIT.test(text)) return
    if (status === 404 || MODEL_GONE.test(text)) {
      lastGone = `${model} (HTTP ${status})${reason}`
      continue
    }
    throw new Error(`Cline 校验 Key 失败（HTTP ${status}）/ Could not verify the Cline key (HTTP ${status})${reason}`)
  }
  throw new Error(`用来校验 Key 的 Cline 免费模型都不可用 / None of the Cline free models used to verify the key is available: ${lastGone}`)
}

/** OpenAI-style model list addresses, most specific first. */
export function modelListUrls(baseUrl: string): string[] {
  const base = baseUrl.replace(/\/+$/, '')
  const origin = new URL(base).origin
  return [...new Set([base + '/models', ...(/\/v1$/.test(base) ? [] : [base + '/v1/models']), origin + '/v1/models', origin + '/models'])]
}

/** Follows `has_more` / `last_id` pages (at most MAX_PAGES in all) and returns every page's items. */
async function allPages(first: AxiosResponse, next: (cursor: string) => Promise<AxiosResponse>, items: (data: any) => unknown[]): Promise<unknown[]> {
  let collected = items(first.data)
  let data = first.data
  for (let page = 1; data?.has_more === true && page < MAX_PAGES; page++) {
    const last = collected.at(-1) as any
    const cursor = typeof data.last_id === 'string' && data.last_id ? data.last_id : typeof last?.id === 'string' ? last.id : ''
    if (!cursor) break
    const response = await next(cursor)
    assertListed(response)
    collected = [...collected, ...items(response.data)]
    data = response.data
  }
  return collected
}

const openAiItems = (data: any): unknown[] => (Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [])
  .map((model: any) => typeof model === 'string' ? model : model?.id ?? model?.name)

/**
 * Lists the models the key can use, which also proves the key works.
 * OpenAI-style lists try several addresses (404 → next), learn whether the key goes in `Authorization: Bearer`
 * or `x-api-key`, and follow pages; a preset's static models stand in when the address has no list.
 */
export async function listApiModels(modelList: ApiModelList, baseUrl: string, apiKey: string, request: Get = axios.get, options: ApiModelListOptions = {}): Promise<ApiModelListResult> {
  const fallback = [...new Set((options.staticModels ?? []).filter(model => typeof model === 'string' && model.trim()))]
  const fromStatic = (): ApiModelListResult => ({ models: fallback, ...(options.authHeader ? { authHeader: options.authHeader } : {}), staticList: true })
  if (options.noList && fallback.length) return fromStatic()
  const extra = options.headers ?? {}
  const common = { timeout: TIMEOUT, validateStatus: () => true }

  if (modelList === 'cline') {
    // The feed takes no key, so this neither needs nor proves one (see verifyClineKey).
    try {
      const models = await listClineFreeModels(baseUrl, request)
      if (models.length) return { models, freeModels: models }
      console.warn('[ApiProviders] Cline listed no free models; using the built-in list')
    } catch (error) {
      console.warn('[ApiProviders] Cline free model list unavailable; using the built-in list:', errorText(error))
    }
    const backup = fallback.length ? fallback : [...CLINE_FREE_FALLBACK]
    return { models: backup, freeModels: backup, staticList: true }
  }

  if (modelList === 'anthropic') {
    const config = (after?: string) => ({ ...common, params: { limit: 1000, ...(after ? { after_id: after } : {}) }, headers: { ...extra, 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION } })
    const url = baseUrl + '/v1/models'
    const response = await request(url, config())
    if (response.status === 404 && fallback.length) return fromStatic()
    assertListed(response)
    const models = chatModelIds(await allPages(response, cursor => request(url, config(cursor)), openAiItems))
    if (!models.length) throw new Error('The API returned no chat models')
    return { models }
  }

  if (modelList === 'gemini') {
    // Gemini's OpenAI-compatible API has no model list; its native list includes what that API serves.
    const response = await request(new URL(baseUrl).origin + '/v1beta/models', { ...common, params: { pageSize: 1000 }, headers: { ...extra, 'x-goog-api-key': apiKey } })
    assertListed(response)
    const data = response.data
    const models = chatModelIds((Array.isArray(data?.models) ? data.models : [])
      .filter((model: any) => !Array.isArray(model?.supportedGenerationMethods) || model.supportedGenerationMethods.includes('generateContent'))
      .map((model: any) => model?.name))
    if (!models.length) throw new Error('The API returned no chat models')
    return { models }
  }

  const auth = (mode: ApiAuthHeader): Record<string, string> => !apiKey ? {} : mode === 'x-api-key' ? { 'x-api-key': apiKey } : { Authorization: 'Bearer ' + apiKey }
  const config = (mode: ApiAuthHeader, after?: string) => ({ ...common, ...(after ? { params: { after } } : {}), headers: { ...extra, ...auth(mode) } })
  let mode: ApiAuthHeader = options.authHeader ?? 'bearer'
  let switched = false
  /** A refusal seen at an address where the other header found no list either; reported if nothing else answers. */
  let refusal: AxiosResponse | undefined
  for (const url of modelListUrls(baseUrl)) {
    let response = await request(url, config(mode))
    if (isKeyRejection(response) && apiKey && !switched) {
      // Some gateways take the key only in the other header: try it, and keep it only when it is
      // answered with a list (2xx). A 404 there says nothing about the header: keep the current one
      // and try the next address. (A list that needs no key at all cannot be told apart.)
      const other: ApiAuthHeader = mode === 'bearer' ? 'x-api-key' : 'bearer'
      const retry = await request(url, config(other))
      if (retry.status >= 200 && retry.status < 300) { switched = true; mode = other; response = retry }
      else if (retry.status === 404) { refusal = refusal ?? response; continue }
      else switched = true
    }
    if (response.status === 404) continue
    assertListed(response)
    const accepted = mode
    const models = chatModelIds(await allPages(response, cursor => request(url, config(accepted, cursor)), openAiItems))
    if (!models.length) {
      if (fallback.length) return fromStatic()
      throw new Error('The API returned no chat models')
    }
    return { models, ...(apiKey ? { authHeader: mode } : {}) }
  }
  // The key was refused in its header and the other header found no list: the key is rejected.
  if (refusal) assertListed(refusal)
  if (fallback.length) return fromStatic()
  throw new Error('Could not read the model list (HTTP 404)')
}

type ListModels = (...args: Parameters<typeof listApiModels>) => Promise<ApiModelListResult | string[]>
/** Accepts the old `string[]` result from injected listers. */
const listed = (value: ApiModelListResult | string[]): ApiModelListResult => Array.isArray(value) ? { models: value } : value

/** Static models apply only at the region's own address, not at a custom address that replaces it. */
const regionAt = (region: ApiRegion | undefined, baseUrl: string) => region && region.baseUrl === baseUrl ? region : undefined

export async function checkApiKey(
  provider: Pick<Provider, 'apiPreset' | 'apiEndpoint'> & Partial<Pick<Provider, 'apiRegion' | 'apiAuthHeader' | 'headers'>>,
  apiKey: unknown,
): Promise<{ valid: boolean; error?: string }> {
  try {
    const preset = apiPreset(provider.apiPreset)
    if (preset?.modelList === 'cline') {
      // Proving a Cline key costs a request of the free allowance, so it is done once, when the key
      // is added. Later checks only see that a key is there; a key revoked since then fails at
      // request time (401) and rests that account.
      apiKeyValue(apiKey)
      return { valid: true }
    }
    const region = regionAt(apiRegionOf(provider), provider.apiEndpoint)
    await listApiModels(preset?.modelList ?? 'openai', provider.apiEndpoint, apiKeyValue(apiKey, preset?.keyOptional), undefined,
      { authHeader: provider.apiAuthHeader, staticModels: region?.staticModels, noList: preset?.noList, headers: provider.headers })
    return { valid: true }
  } catch (error) { return { valid: false, error: error instanceof Error ? error.message : String(error) } }
}

/** Store operations the add flow needs; injected so the flow can be tested without Electron. */
export interface ApiProviderStore {
  getProvider(id: string): Provider | undefined
  addProvider(provider: Provider): void
  updateProvider(id: string, updates: Partial<Omit<Provider, 'id' | 'type' | 'createdAt'>>): void
  /** The provider's keys, working ones first; '' stands for an account without a key (local servers). */
  keys(providerId: string): string[]
  addKey(providerId: string, name: string, apiKey: string): string
  /** Model names served by other enabled providers. */
  otherModels(providerId: string): Set<string>
}

const sameHeaders = (a: Record<string, string>, b: Record<string, string>) => {
  const lower = (headers: Record<string, string>) => Object.entries(headers).map(([name, value]) => JSON.stringify([name.toLowerCase(), value])).sort().join()
  return lower(a) === lower(b)
}

/**
 * The provider's free list after a model list read. A list the upstream answered replaces the saved one,
 * so a model it no longer offers free loses its badge. A built-in fallback (the feed could not be read)
 * keeps the saved list as it is, neither cleared nor widened; with nothing saved, the fallback is used.
 */
export function freeModelsUpdate(existing: Pick<Provider, 'apiFreeModels'> | undefined, result: Pick<ApiModelListResult, 'freeModels' | 'staticList'>): Pick<Provider, 'apiFreeModels'> | Record<string, never> {
  if (!result.freeModels) return {}
  if (result.staticList && existing?.apiFreeModels) return {}
  return { apiFreeModels: [...new Set(result.freeModels)] }
}

const identity = (models: string[]) => Object.fromEntries(models.map(model => [model, model]))

/**
 * Verify the key, then create the provider (first key) or add the key as another account.
 * `post` is the HTTP client for presets whose key is proven by a request of its own (Cline).
 */
export async function addApiProvider(input: ApiProviderInput, store: ApiProviderStore, list: ListModels = listApiModels, post: Post = axios.post): Promise<ApiProviderResult> {
  if (!input || typeof input !== 'object') throw new Error('Invalid API provider request')
  const { preset, region, baseUrl } = resolveApiTarget(input)
  const apiKey = apiKeyValue(input.apiKey, preset.keyOptional)
  const ownHeaders = validateApiHeaders(input.headers)
  const client = preset.clientHeaders
  const providerId = apiProviderId(preset, baseUrl, region, id => store.getProvider(id))
  const existing = store.getProvider(providerId)
  if (existing && existing.upstreamKind !== 'api') throw new Error('Another provider already uses this ID')
  if (existing && existing.apiEndpoint !== baseUrl) throw new Error('This provider is already set up with ' + existing.apiEndpoint + '. Change its address or remove it first.')
  if (existing && Object.keys(ownHeaders).length && !sameHeaders(withClientHeaders(ownHeaders, client), withClientHeaders(existing.headers, client))) {
    // Like the address, the headers belong to the provider: a new key joins it as it is.
    throw new Error('这个供应商已经设置好了，请在供应商设置中修改请求头 / This provider is already set up. Change its request headers in the provider settings.')
  }
  if (existing && store.keys(providerId).includes(apiKey)) {
    throw new Error(apiKey ? 'This API key has already been added' : '这个服务已经有一个不填 Key 的账号 / An account without a key has already been added')
  }
  // Client identification headers are (re)written on every add, so a new client version reaches saved providers.
  const headers = withClientHeaders(existing ? existing.headers : ownHeaders, client)
  const atRegion = regionAt(region, baseUrl)
  const result = listed(await list(preset.modelList, baseUrl, apiKey, undefined, {
    authHeader: existing?.apiAuthHeader, staticModels: atRegion?.staticModels, noList: preset.noList, headers,
  }))
  const models = result.models
  // Cline's model list takes no key: one minimal completion proves it, before anything is saved.
  if (preset.modelList === 'cline') await verifyClineKey(baseUrl, apiKey, models, post)
  const status = result.staticList ? 'unknown' : 'online'
  const now = Date.now()
  let all = models
  const name = existing?.name ?? (preset.id === CUSTOM_API_PRESET
    ? (typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 50) : new URL(baseUrl).host)
    : providerId === 'api-' + preset.id || !region ? preset.name : preset.name + ' · ' + region.label)
  if (existing) {
    all = [...new Set([...(existing.supportedModels || []), ...models])].sort((a, b) => a.localeCompare(b))
    store.updateProvider(providerId, {
      ...(migrateApiProvider(existing) ?? {}),
      supportedModels: all, modelMappings: { ...identity(all), ...existing.modelMappings }, status, lastStatusCheck: now, modelsUpdatedAt: now,
      ...(result.authHeader ? { apiAuthHeader: result.authHeader } : {}),
      ...(client ? { headers } : {}),
      ...freeModelsUpdate(existing, result),
    })
  } else {
    store.addProvider({
      id: providerId, name, type: 'custom', authType: 'token', apiEndpoint: baseUrl,
      chatPath: preset.protocol === 'anthropic' ? '/v1/messages' : '/chat/completions', headers, enabled: true,
      createdAt: now, updatedAt: now, description: region?.label ?? new URL(baseUrl).host,
      supportedModels: models, modelMappings: identity(models), modelsUpdatedAt: now, status, lastStatusCheck: now,
      upstreamKind: 'api', apiPreset: preset.id, apiProtocol: preset.protocol,
      ...(atRegion ? { apiRegion: atRegion.id } : {}),
      ...(atRegion?.anthropicBaseUrl ? { apiAnthropicEndpoint: atRegion.anthropicBaseUrl } : {}),
      ...(atRegion?.responsesBaseUrl ? { apiResponsesEndpoint: atRegion.responsesBaseUrl } : {}),
      ...(result.authHeader ? { apiAuthHeader: result.authHeader } : {}),
      ...(result.freeModels ? { apiFreeModels: [...result.freeModels] } : {}),
      credentialFields: [{ name: 'apiKey', label: 'API Key', type: 'password', required: !preset.keyOptional, placeholder: preset.keyPlaceholder || 'API key' }],
    })
  }
  const accountId = store.addKey(providerId, name + (apiKey ? ' ····' + apiKey.slice(-4) : ' · no key'), apiKey)
  const others = store.otherModels(providerId)
  return { providerId, accountId, models: all, addedKey: !!existing, sharedModels: models.filter(model => others.has(model)) }
}

/** Re-read the model list with the provider's first working key, in the header learned before. */
export async function refreshApiModels(providerId: string, store: ApiProviderStore, list: ListModels = listApiModels): Promise<string[]> {
  const provider = store.getProvider(providerId)
  if (!provider || provider.upstreamKind !== 'api') throw new Error('API provider not found')
  const preset = apiPreset(provider.apiPreset)
  // A real key first; an account without a key is only used by key-optional presets that have nothing else.
  const keys = store.keys(providerId)
  const key = keys.find(item => !!item) ?? (preset?.keyOptional && keys.includes('') ? '' : undefined)
  if (key === undefined) throw new Error('Add an API key first')
  const region = regionAt(apiRegionOf(provider), provider.apiEndpoint)
  // Client headers are merged again, so a new client version takes effect with a model refresh.
  const client = preset?.clientHeaders
  const headers = withClientHeaders(provider.headers, client)
  const result = listed(await list(preset?.modelList ?? 'openai', provider.apiEndpoint, key, undefined, {
    authHeader: provider.apiAuthHeader, staticModels: region?.staticModels, noList: preset?.noList, headers,
  }))
  const now = Date.now()
  store.updateProvider(providerId, {
    ...(migrateApiProvider(provider) ?? {}),
    supportedModels: result.models, modelMappings: identity(result.models), modelsUpdatedAt: now,
    status: result.staticList ? 'unknown' : 'online', lastStatusCheck: now,
    ...(result.authHeader ? { apiAuthHeader: result.authHeader } : {}),
    ...(client ? { headers } : {}),
    ...freeModelsUpdate(provider, result),
  })
  return result.models
}

/** `undefined` keeps the address, `null` or '' clears it, anything else must be a valid address. */
function optionalAddress(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null || (typeof value === 'string' && !value.trim())) return null
  try { return normalizeApiBaseUrl(value) } catch (error) {
    throw new Error(`${field} 地址无效 / Invalid ${field} address: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Changes an API provider's custom headers and its Anthropic / Responses addresses. */
export function updateApiProvider(update: ApiProviderUpdate, store: ApiProviderStore): ApiProviderUpdateResult {
  if (!update || typeof update !== 'object') throw new Error('无效的更新请求 / Invalid update request')
  const { providerId } = update
  if (typeof providerId !== 'string' || !providerId) throw new Error('缺少供应商 ID / Missing provider ID')
  const provider = store.getProvider(providerId)
  if (!provider || provider.upstreamKind !== 'api') throw new Error('找不到这个 API 供应商 / API provider not found')
  // The preset's client headers stay, as on add and refresh: a user header of the same name gives way.
  const headers = update.headers === undefined ? undefined : withClientHeaders(validateApiHeaders(update.headers), apiPreset(provider.apiPreset)?.clientHeaders)
  const anthropic = optionalAddress(update.anthropicBaseUrl, 'Anthropic')
  const responses = optionalAddress(update.responsesBaseUrl, 'Responses')
  const changes: Partial<Provider> = {
    // Migration first: an address the user clears here stays cleared.
    ...(migrateApiProvider(provider) ?? {}),
    ...(headers !== undefined ? { headers } : {}),
    ...(anthropic !== undefined ? { apiAnthropicEndpoint: anthropic ?? undefined } : {}),
    ...(responses !== undefined ? { apiResponsesEndpoint: responses ?? undefined } : {}),
  }
  store.updateProvider(providerId, changes)
  const next = { ...provider, ...changes }
  return {
    providerId, headers: { ...(next.headers ?? {}) },
    ...(next.apiAnthropicEndpoint ? { anthropicBaseUrl: next.apiAnthropicEndpoint } : {}),
    ...(next.apiResponsesEndpoint ? { responsesBaseUrl: next.apiResponsesEndpoint } : {}),
  }
}
