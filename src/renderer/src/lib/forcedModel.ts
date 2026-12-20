import type { AppConfig, OllamaNodeSummary } from '@shared/types'
// Relative imports with extensions, so node --test can load this module too.
import { isOllamaModelUsable } from '../../../shared/ollamaAvailability.ts'
import { freeModelSource } from '../../../shared/freeModels.ts'
import { isRoutingGroupModel, routingGroupModelId } from '../../../shared/routingGroups.ts'

type Routing = AppConfig['ollamaRouting']

/** Where the global forced model is set: API service → proxy settings → basic configuration. */
export const FORCED_MODEL_SETTING = '/api/service?tab=basic&focus=forced-model'

/** How a forced model is served: a configured provider, Ollama nodes, a free pool or a routing group. */
export type ForcedModelKind = 'provider' | 'ollama' | 'free' | 'group'

export interface ForcedModelOption {
  /** The model id sent to dispatch. */
  id: string
  label: string
  kind: ForcedModelKind
  /** Heading of the option's section in the picker (provider name, "Ollama", free pool, routing groups). */
  section: string
  /** Ollama nodes that serve the model (kind `ollama`). */
  nodeIds?: string[]
}

/** Select value of an option: the same id can be both an Ollama model and a provider model. */
export const optionValue = (option: Pick<ForcedModelOption, 'kind' | 'id'>) => `${option.kind}:${option.id}`

export const DEFAULT_ROUTING: Routing = { forceModel: false, routeOriginalModel: false, model: '', autoSelectUrl: false, providerId: '' }

/** What the saved routing forces, or undefined when no model is forced. */
export function forcedTarget(routing: Partial<Routing> | undefined): { id: string; kind: ForcedModelKind } | undefined {
  const id = routing?.forceModel && typeof routing.model === 'string' ? routing.model.trim() : ''
  if (!id) return undefined
  return { id, kind: savedKind(id, routing?.forceModelScope) }
}

/** The kind of a saved model: free pools and groups by their id, else by the stored scope (absent = Ollama). */
export function savedKind(id: string, scope: Routing['forceModelScope']): ForcedModelKind {
  if (freeModelSource(id)) return 'free'
  if (isRoutingGroupModel(id)) return 'group'
  return scope === 'any' ? 'provider' : 'ollama'
}

/**
 * The routing settings that use `option` as the forced model (or only select it, with `enable`
 * false). Forcing ends "route the original model to Ollama", the two exclude each other. An
 * Ollama model keeps a node that serves it, or switches to automatic node selection when the
 * saved node does not. The other kinds pick their own upstreams, so no node stays pinned.
 */
export function forcedRouting(current: Partial<Routing> | undefined, option: Pick<ForcedModelOption, 'id' | 'kind' | 'nodeIds'>, enable = true): Routing {
  const base: Routing = { ...DEFAULT_ROUTING, ...current }
  const next: Routing = {
    ...base,
    model: option.id,
    forceModelScope: option.kind === 'ollama' ? 'ollama' : 'any',
    ...(enable ? { forceModel: true, routeOriginalModel: false } : {}),
  }
  // While forcing stays off, the node settings belong to "route the original model to Ollama": choosing a model
  // must not unpin its node (requests then failed with 503) or move it to another one.
  if (!next.forceModel) return next
  if (option.kind !== 'ollama') return { ...next, providerId: '' }
  const nodes = option.nodeIds || []
  if (nodes.includes(base.providerId)) return next
  return nodes[0] && !base.autoSelectUrl ? { ...next, providerId: nodes[0] } : { ...next, autoSelectUrl: true }
}

/** Ollama models a node can serve now, with the nodes that serve each. */
export function ollamaModelNodes(nodes: readonly OllamaNodeSummary[]): Map<string, string[]> {
  const result = new Map<string, string[]>()
  for (const node of nodes) {
    if (!node.enabled) continue
    for (const model of Object.values(node.ollamaModels || {})) {
      if (!isOllamaModelUsable(node, model) || node.disabledModels.includes(model.name)) continue
      result.set(model.name, [...(result.get(model.name) || []), node.id])
    }
  }
  return result
}

/**
 * Every model that can be forced: models of enabled web and API providers and model mappings,
 * Ollama models, the OpenCode / Kilo free pools and enabled routing groups. Each source fails on
 * its own, so an offline free catalogue does not hide the configured models.
 */
export async function loadForcedModelOptions(refreshFree = false): Promise<{ options: ForcedModelOption[]; errors: string[] }> {
  const api = window.electronAPI
  // Each call starts inside a promise, so a missing bridge method fails only its own source.
  const call = <T,>(read: () => Promise<T>): Promise<T> => Promise.resolve().then(read)
  const [providers, nodes, free, groups, config] = await Promise.allSettled([
    call(() => api.providers.getAll()),
    call(() => api.ollama.list()),
    call(() => api.ollama.routingModels(refreshFree)),
    call(() => api.routingGroups.get()),
    call(() => api.config.get()),
  ])
  const errors: string[] = []
  const settled = <T,>(result: PromiseSettledResult<T>, fallback: T): T => {
    if (result.status === 'fulfilled') return result.value
    errors.push(result.reason instanceof Error ? result.reason.message : String(result.reason))
    return fallback
  }
  const providerList = settled(providers, []).filter(provider => provider.enabled && provider.upstreamKind !== 'ollama')
  const providerModels = await Promise.all(providerList.map(async provider => {
    try {
      const models = await call(() => api.providers.getEffectiveModels(provider.id))
      return models.map(model => ({ id: model.displayName, label: model.displayName, kind: 'provider' as const, section: provider.name }))
    } catch (error) {
      errors.push(`${provider.name}: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
  }))
  const mappings = Object.keys(settled(config, null)?.modelMappings || {})
    .filter(model => !model.includes('*'))
    .map(model => ({ id: model, label: model, kind: 'provider' as const, section: 'mapping' }))
  const ollama = [...ollamaModelNodes(settled(nodes, [])).entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([model, nodeIds]) => ({ id: model, label: model, kind: 'ollama' as const, section: 'Ollama', nodeIds }))
  const catalogue = settled(free, { models: [], sources: [] })
  const freeModels = catalogue.models.map(model => ({ id: model.id, label: model.name || model.id, kind: 'free' as const, section: freeModelSource(model.id)?.name || 'Free' }))
  const groupModels = settled(groups, []).filter(group => group.enabled)
    .map(group => ({ id: routingGroupModelId(group), label: `${group.name} · ${routingGroupModelId(group)}`, kind: 'group' as const, section: 'group' }))
  const seen = new Set<string>()
  const options = [...providerModels.flat(), ...mappings, ...ollama, ...freeModels, ...groupModels].filter(option => {
    const key = optionValue(option)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return { options, errors: [...errors, ...catalogue.sources.filter(source => source.stale).map(source => `${source.name}${source.error ? `: ${source.error}` : ''}`)] }
}
