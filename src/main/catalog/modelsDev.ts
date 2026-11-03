import { mkdirSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
// A namespace import: `app` is read only when the cache path is first needed, so bundles and tests
// that load this module without Electron's `app` (stubs, plain Node) still import it.
import * as electron from 'electron'
import { writeFileAtomicSync } from '../lib/atomicFile.ts'
import { normalizeModelId, stripVendorPrefix } from './sameModel.ts'
export { normalizeModelId } from './sameModel.ts'

/**
 * models.dev catalogue: context window, output limit and capabilities of API provider models.
 * The fetch and cache follow companion/opencodeModels.ts. Prices are read only while parsing, to
 * decide `free`; they are not stored in memory or on disk and nothing exposes them (decision D3).
 */

export const MODELS_DEV_URL = 'https://models.dev/api.json'
export const MODELS_DEV_TTL = 24 * 60 * 60 * 1000
export const MODELS_DEV_RETRY_AFTER = 60_000
export const MODELS_DEV_MAX_BYTES = 24 * 1024 * 1024
const FETCH_TIMEOUT = 20_000
const CACHE_VERSION = 1
const MAX_MODELS = 100_000
const PROVIDER_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/
const MODEL_ID_MAX = 300
const CONTROL = /[\x00-\x1f\x7f]/
const RELEASE_DATE = /^\d{4}-\d{2}(?:-\d{2})?$/

export interface ModelMeta {
  id: string
  name?: string
  contextLimit?: number
  outputLimit?: number
  vision?: boolean
  reasoning?: boolean
  toolCall?: boolean
  temperature?: boolean
  /**
   * Input, output and cache read/write prices are all 0 (and any tiered price too).
   * Prices are read only to decide this; they are neither kept nor exposed (D3).
   */
  free?: boolean
  releaseDate?: string
  deprecated?: boolean
}

export interface ModelsDevRefreshResult {
  updatedAt: number | null
  stale: boolean
  error?: string
}

export interface ModelsDevCatalogOptions {
  /** A path, or a function resolving it lazily (e.g. once Electron's userData is known). */
  cachePath?: string | (() => string)
  fetch?: typeof fetch
  now?: () => number
}

export class ModelsDevError extends Error {
  constructor(message: string) { super(message); this.name = 'ModelsDevError' }
}

type Raw = Record<string, unknown>

function record(value: unknown): Raw | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Raw : undefined
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function flag(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

/** Every price, including cache prices and context tiers, is exactly 0; input and output must be listed. */
function isZeroCost(cost: Raw): boolean {
  if (cost.input !== 0 || cost.output !== 0) return false
  const zero = (item: unknown): boolean => typeof item === 'number' ? item === 0 : !!record(item) && Object.values(record(item)!).every(zero)
  return Object.values(cost).every(zero)
}

function validModelId(id: string): boolean {
  return id.length > 0 && id.length <= MODEL_ID_MAX && !CONTROL.test(id)
}

type Source = 'upstream' | 'cache'

/**
 * `free` from models.dev's prices, or from the boolean the disk cache stores in their place.
 * An upstream `free` field is never trusted, and no price leaves this function (D3).
 */
function freeOf(model: Raw, source: Source): boolean | undefined {
  if (source === 'cache') return flag(model.free)
  const cost = record(model.cost)
  return cost ? isZeroCost(cost) : undefined
}

/**
 * Keep only the fields this module reads, so the disk cache stays small and is parsed by the same
 * code. Prices are replaced by the `free` result, so none are written to disk.
 */
function compactModel(model: Raw, free: boolean | undefined): Raw {
  const keys = ['name', 'limit', 'modalities', 'reasoning', 'tool_call', 'temperature', 'release_date', 'status']
  const kept = Object.fromEntries(keys.filter(key => model[key] !== undefined).map(key => [key, model[key]]))
  return free === undefined ? kept : { ...kept, free }
}

function toMeta(id: string, model: Raw, free: boolean | undefined): ModelMeta {
  const limit = record(model.limit)
  const input = record(model.modalities)?.input
  const name = typeof model.name === 'string' && model.name.length <= 200 && !CONTROL.test(model.name) ? model.name : undefined
  const optional: Partial<ModelMeta> = {
    name,
    contextLimit: positiveInteger(limit?.context),
    outputLimit: positiveInteger(limit?.output),
    vision: Array.isArray(input) ? input.includes('image') : undefined,
    reasoning: flag(model.reasoning),
    toolCall: flag(model.tool_call),
    temperature: flag(model.temperature),
    free,
    releaseDate: typeof model.release_date === 'string' && RELEASE_DATE.test(model.release_date) ? model.release_date : undefined,
    deprecated: model.status === 'deprecated' ? true : undefined,
  }
  return { id, ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)) }
}

interface ProviderIndex {
  exact: Map<string, ModelMeta>
  suffix: Map<string, ModelMeta>
  normal: Map<string, ModelMeta>
}

interface ParsedCatalog {
  providers: Map<string, ProviderIndex>
  /** The compact catalogue, in models.dev's own shape with `free` in place of prices, written to the disk cache. */
  compact: Record<string, { models: Record<string, Raw> }>
}

/** Prefer an entry that is not deprecated when two spellings collide. */
function put(map: Map<string, ModelMeta>, key: string, meta: ModelMeta) {
  const existing = map.get(key)
  if (!existing || (existing.deprecated && !meta.deprecated)) map.set(key, meta)
}

/** Parse models.dev's `api.json`, or the compact disk cache, which has the same shape. */
function parseCatalog(input: unknown, source: Source): ParsedCatalog {
  const root = record(input)
  if (!root) throw new ModelsDevError('models.dev 目录格式不正确。 / The models.dev catalog has an invalid format.')
  const providers = new Map<string, ProviderIndex>()
  const compact: ParsedCatalog['compact'] = {}
  let count = 0
  for (const [providerId, value] of Object.entries(root)) {
    const models = record(record(value)?.models)
    if (!PROVIDER_ID.test(providerId) || !models) continue
    const index: ProviderIndex = { exact: new Map(), suffix: new Map(), normal: new Map() }
    const kept: Record<string, Raw> = {}
    for (const [id, item] of Object.entries(models)) {
      const model = record(item)
      if (!model || !validModelId(id)) continue
      if (++count > MAX_MODELS) throw new ModelsDevError('models.dev 目录中的模型数量过多。 / The models.dev catalog lists too many models.')
      const free = freeOf(model, source)
      const meta = toMeta(id, model, free)
      put(index.exact, id, meta)
      put(index.suffix, stripVendorPrefix(id.toLowerCase()), meta)
      const normal = normalizeModelId(id)
      if (normal) put(index.normal, normal, meta)
      kept[id] = compactModel(model, free)
    }
    if (index.exact.size) { providers.set(providerId, index); compact[providerId] = { models: kept } }
  }
  if (!providers.size) throw new ModelsDevError('models.dev 目录中没有可用的模型。 / The models.dev catalog contains no usable models.')
  return { providers, compact }
}

interface Stored extends ParsedCatalog { updatedAt: number }

export class ModelsDevCatalog {
  private readonly request: typeof fetch
  private readonly now: () => number
  private readonly cachePathOption?: string | (() => string)
  private stored: Stored | null = null
  private loaded = false
  private loading: Promise<void> | null = null
  private pathWarned = false
  private lastAttempt: number | null = null
  private error: string | undefined
  private refreshing: Promise<ModelsDevRefreshResult> | null = null

  constructor(options: ModelsDevCatalogOptions = {}) {
    this.request = options.fetch ?? fetch
    this.now = options.now ?? Date.now
    this.cachePathOption = options.cachePath
  }

  private cachePath(): string | undefined {
    if (typeof this.cachePathOption !== 'function') return this.cachePathOption
    return this.cachePathOption()
  }

  private result(): ModelsDevRefreshResult {
    const updatedAt = this.stored?.updatedAt ?? null
    return { updatedAt, stale: updatedAt === null || !!this.error || this.now() - updatedAt >= MODELS_DEV_TTL, ...(this.error ? { error: this.error } : {}) }
  }

  /**
   * Read the disk cache, once and asynchronously; calls made while it is being read share that read.
   * Never throws: an unreadable or invalid cache is reported and ignored. `lookup` starts this on its
   * own and answers "unknown" until it is done; await it where the cached data is needed first.
   */
  load(): Promise<void> {
    if (this.loading) return this.loading
    if (this.loaded) return Promise.resolve()
    this.loading = this.readCache().finally(() => { this.loading = null })
    return this.loading
  }

  private async readCache(): Promise<void> {
    let file: string | undefined
    try { file = this.cachePath() } catch (error) {
      // Electron's paths may not be ready yet; try again on the next call (warned once).
      if (!this.pathWarned) console.warn('[models.dev] Cache path is not available yet:', error instanceof Error ? error.message : error)
      this.pathWarned = true
      return
    }
    this.loaded = true
    if (!file) return
    try {
      if ((await stat(file)).size > MODELS_DEV_MAX_BYTES) throw new Error('Oversized cache')
      const input = record(JSON.parse(await readFile(file, 'utf8')))
      const updatedAt = positiveInteger(input?.updatedAt)
      if (!input || input.version !== CACHE_VERSION || updatedAt === undefined || updatedAt > this.now()) throw new Error('Invalid cache')
      // A refresh may have finished while the cache was unread; keep the newer data.
      if (!this.stored) this.stored = { ...parseCatalog(input.catalog, 'cache'), updatedAt }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[models.dev] Ignoring invalid or unreadable catalog cache:', error instanceof Error ? error.message : error)
      }
    }
  }

  private writeCache(stored: Stored) {
    let file: string | undefined
    try {
      file = this.cachePath()
      if (!file) return
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileAtomicSync(file, JSON.stringify({ version: CACHE_VERSION, updatedAt: stored.updatedAt, catalog: stored.compact }))
    } catch (error) {
      console.warn('[models.dev] Unable to persist catalog cache:', error instanceof Error ? error.message : error)
    }
  }

  private async download(): Promise<unknown> {
    const response = await this.request(MODELS_DEV_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT), redirect: 'error', headers: { Accept: 'application/json' } })
    if (!response.ok) throw new ModelsDevError(`models.dev 目录请求失败（HTTP ${response.status}）。 / The models.dev catalog request failed (HTTP ${response.status}).`)
    const oversized = new ModelsDevError('models.dev 目录超过 24 MiB 体积上限，已拒绝。 / The models.dev catalog exceeds the 24 MiB size limit and was rejected.')
    if (Number(response.headers.get('content-length')) > MODELS_DEV_MAX_BYTES) throw oversized
    if (!response.body) throw new ModelsDevError('models.dev 目录响应为空。 / The models.dev catalog response is empty.')
    const reader = response.body.getReader()
    let length = 0
    const chunks: Uint8Array[] = []
    try {
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        length += next.value.byteLength
        if (length > MODELS_DEV_MAX_BYTES) { await reader.cancel(); throw oversized }
        chunks.push(next.value)
      }
    } finally { reader.releaseLock() }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
      throw new ModelsDevError('models.dev 目录不是有效的 JSON。 / The models.dev catalog is not valid JSON.')
    }
  }

  /**
   * Refresh from models.dev when the cache is older than 24 hours. After a failure no request is
   * made for 60 seconds unless `force` is set. Never throws: the error is in the result.
   */
  async refresh(force = false): Promise<ModelsDevRefreshResult> {
    await this.load()
    if (this.refreshing) return { ...(await this.refreshing) }
    const now = this.now()
    if (!force && this.stored && !this.error && now - this.stored.updatedAt < MODELS_DEV_TTL) return this.result()
    if (!force && this.lastAttempt !== null && now - this.lastAttempt < MODELS_DEV_RETRY_AFTER) return this.result()
    this.lastAttempt = now
    this.refreshing = (async () => {
      try {
        const stored = { ...parseCatalog(await this.download(), 'upstream'), updatedAt: this.now() }
        this.stored = stored
        this.error = undefined
        this.writeCache(stored)
      } catch (error) {
        console.warn('[models.dev] Catalog refresh failed:', error instanceof Error ? error.message : error)
        this.error = error instanceof ModelsDevError ? error.message
          : '暂时无法刷新 models.dev 目录，请检查网络后重试。 / Unable to refresh the models.dev catalog; check the network and try again.'
      }
      return this.result()
    })()
    try { return { ...(await this.refreshing) } } finally { this.refreshing = null }
  }

  /**
   * Find a model's metadata. Order: exact id, then the part after "/", then the normalised id.
   * With `catalogIds` only those models.dev providers are searched (in that order); without it,
   * the provider named by the id's prefix ("openai/gpt-4o" -> openai) comes first, then all.
   * Stale data is still returned: metadata is better old than missing.
   */
  lookup(modelId: string, catalogIds?: readonly string[]): ModelMeta | undefined {
    if (typeof modelId !== 'string' || !validModelId(modelId.trim())) return undefined
    // Never reads the disk here (lookup is on the request path): start the cache read and answer
    // from what is loaded, i.e. "unknown" until the read is done.
    if (!this.loaded) void this.load()
    const providers = this.stored?.providers
    if (!providers) return undefined
    const id = modelId.trim()
    const keys: [keyof ProviderIndex, string][] = [['exact', id], ['suffix', stripVendorPrefix(id.toLowerCase())], ['normal', normalizeModelId(id)]]
    const search = (ids: readonly string[]): ModelMeta | undefined => {
      for (const [level, key] of keys) {
        if (!key) continue
        for (const providerId of ids) {
          const hit = providers.get(providerId)?.[level].get(key)
          if (hit) return structuredClone(hit)
        }
      }
      return undefined
    }
    if (catalogIds) return search(catalogIds.filter(item => typeof item === 'string'))
    const slash = id.indexOf('/')
    const prefix = slash > 0 ? id.slice(0, slash).toLowerCase() : ''
    return (prefix && providers.has(prefix) ? search([prefix]) : undefined) ?? search([...providers.keys()])
  }
}

/** Application catalogue; its cache lives at `<userData>/catalog/models-dev.json`. */
export const modelsDevCatalog = new ModelsDevCatalog({ cachePath: () => path.join(electron.app.getPath('userData'), 'catalog', 'models-dev.json') })
