import { freeModelSource, isOpenCodeFreeModel, type FreeRoutingModels } from '../../shared/freeModels'
import { listAvailableModels } from '../proxy/modelCatalog'
import { listRoutingGroupModels } from '../proxy/routingGroups'
import { storeManager } from '../store/store'
import { kiloFreeModels, waitForKiloOperation } from './kiloModels'
import { getOpenCodeFreeModels } from '../companion/opencodeModels'
import { resolveOpenCodeProxyModel, supportsOpenCodeProxy } from './opencodeTransport'
import { isFreeListedModel, type ServedModel } from '../providers/apiProviders'
import { lookupApiModelMeta, prepareModelsDev } from '../catalog/apiModelMeta'
import type { Provider } from '../store/types'

export function resolveProxyFreeModel(id: string, signal?: AbortSignal) {
  return isOpenCodeFreeModel(id) ? waitForKiloOperation(resolveOpenCodeProxyModel(id), signal) : kiloFreeModels.resolve(id, signal)
}

export async function listFreeRoutingModels(refresh = false): Promise<FreeRoutingModels> {
  const catalogue = await listInferenceModels(refresh, undefined, true)
  return {
    models: catalogue.data.filter(model => freeModelSource(model.id)).map(model => ({ id: model.id, name: 'name' in model ? model.name : model.id })),
    sources: [
      { id: 'opencode-free', name: 'OpenCode Free', stale: true, ...catalogue.opencode },
      { id: 'kilo-free', name: 'Kilo Free', ...catalogue.kilo },
    ],
  }
}

type MappingTable = Record<string, { actualModel?: string; preferredProviderId?: string }>

/**
 * `findModelMapping` with its patterns sorted and compiled once per listing instead of once per model.
 * Same order and matching: an exact key first, then the most specific wildcard pattern.
 */
function mappingLookup(mappings: MappingTable): (model: string) => MappingTable[string] | undefined {
  const patterns = Object.entries(mappings)
    .sort(([a], [b]) => b.replace(/\*/g, '').length - a.replace(/\*/g, '').length || a.localeCompare(b))
    .map(([pattern, mapping]) => ({ mapping, expression: new RegExp('^' + pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i') }))
  return model => Object.prototype.hasOwnProperty.call(mappings, model) ? mappings[model] : patterns.find(item => item.expression.test(model))?.mapping
}

interface Serving { provider: Provider; actualModel: string }

/**
 * One pass over the enabled providers with a usable account: model name (lower case) → the providers
 * listing it, with their own id for it (the first entry of that name per provider).
 */
function servingIndex(providers: readonly Provider[]): Map<string, Serving[]> {
  const index = new Map<string, Serving[]>()
  for (const provider of providers) {
    if (!provider.enabled || !storeManager.getAccountsByProviderId(provider.id, false).some(account => account.status === 'active')) continue
    const seen = new Set<string>()
    for (const model of storeManager.getEffectiveModels(provider.id)) {
      const name = model.displayName.toLowerCase()
      if (seen.has(name)) continue
      seen.add(name)
      index.set(name, [...(index.get(name) ?? []), { provider, actualModel: model.actualModelId }])
    }
  }
  return index
}

/**
 * Configured models with `free: true` added when they are free (`isFreeListedModel`): the providers
 * serving a model are those listing it by name, else the actual model of its global mapping; a mapping
 * that names a preferred provider limits them to it, as routing does. The routing state is indexed
 * once per listing and each models.dev lookup is made once; nothing is stored.
 */
export async function withFreeFlags<T extends { id: string }>(models: readonly T[]): Promise<(T & { free?: true })[]> {
  const providers = storeManager.getProviders()
  await prepareModelsDev(providers)
  const index = servingIndex(providers)
  const mappingOf = mappingLookup(storeManager.getConfig().modelMappings || {})
  const metas = new Map<string, ServedModel['meta']>()
  const metaOf = ({ provider, actualModel }: Serving) => {
    const key = provider.id + '\u0000' + actualModel
    if (!metas.has(key)) metas.set(key, lookupApiModelMeta(provider, actualModel))
    return metas.get(key)
  }
  const servedBy = (modelId: string): ServedModel[] => {
    const mapping = mappingOf(modelId)
    const names = [modelId, mapping?.actualModel].filter((name): name is string => typeof name === 'string' && !!name).map(name => name.toLowerCase())
    const found = new Map<string, Serving>()
    for (const name of names) {
      for (const serving of index.get(name) ?? []) {
        if (found.has(serving.provider.id)) continue
        if (mapping?.preferredProviderId && serving.provider.id !== mapping.preferredProviderId) continue
        found.set(serving.provider.id, serving)
      }
    }
    return [...found.values()].map(serving => ({ ...serving, meta: metaOf(serving) }))
  }
  return models.map(model => isFreeListedModel(model.id, servedBy(model.id)) ? { ...model, free: true as const } : model)
}

/** Desktop and public clients share the same model IDs and free eligibility. */
export async function listInferenceModels(refresh = false, signal?: AbortSignal, includeOpenCode = false) {
  const [kilo, opencode] = await waitForKiloOperation(Promise.all([
    kiloFreeModels.get(refresh), includeOpenCode ? getOpenCodeFreeModels(refresh) : undefined,
  ]), signal)
  const configured = await withFreeFlags(listAvailableModels().filter(model => !freeModelSource(model.id)))
  return {
    object: 'list' as const,
    data: [
      ...listRoutingGroupModels(storeManager.getConfig().routingGroups),
      ...configured,
      ...(!kilo.stale ? kilo.models.map(model => ({
        id: model.id, name: model.name, object: 'model' as const,
        created: Math.floor((kilo.updatedAt || 0) / 1000), owned_by: 'Kilo Free', free: true as const,
      })) : []),
      ...(opencode && !opencode.stale ? opencode.models.filter(supportsOpenCodeProxy).map(model => ({
        id: model.id, name: model.name, object: 'model' as const,
        created: Math.floor((opencode.updatedAt || 0) / 1000), owned_by: 'OpenCode Free', free: true as const,
      })) : []),
    ],
    kilo: { updatedAt: kilo.updatedAt, stale: kilo.stale, ...(kilo.error ? { error: kilo.error } : {}) },
    ...(opencode ? { opencode: { updatedAt: opencode.updatedAt, stale: opencode.stale, ...(opencode.error ? { error: opencode.error } : {}) } } : {}),
  }
}
