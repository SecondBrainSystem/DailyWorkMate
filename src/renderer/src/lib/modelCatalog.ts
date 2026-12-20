import { create } from 'zustand'
import { isKiloFreeModel, isOpenCodeFreeModel } from '../../../shared/freeModels.ts'

/** Where each model of this app comes from (the provider, a routing group or a free pool), as `/v1/models` says. */
interface ModelOwners {
  owners: Record<string, string>
  setOwners: (owners: Record<string, string>) => void
}
export const useModelOwners = create<ModelOwners>(set => ({
  owners: {},
  setOwners: owners => set(current => Object.keys(owners).length === Object.keys(current.owners).length && Object.entries(owners).every(([id, owner]) => current.owners[id] === owner) ? current : { owners }),
}))

export const ROUTING_GROUP_OWNER = 'Routing Group'
const MAPPING_OWNER = 'model-mapping', KILO = 'Kilo Free', OPENCODE = 'OpenCode Free'
export interface ModelGroup { key: string; label: string; models: string[] }

/**
 * Models in groups, as the model pages show them: each provider of this app, then routing groups, then the free pools.
 * `labels.groups` names the routing groups, `labels.mappings` the model mappings; `labels.other` the models whose source is unknown.
 */
export function groupModels(models: readonly string[], owners: Readonly<Record<string, string>>, labels: { groups: string; mappings: string; other: string }): ModelGroup[] {
  const groups = new Map<string, ModelGroup>()
  const source = (id: string) => isKiloFreeModel(id) ? KILO : isOpenCodeFreeModel(id) ? OPENCODE : id.startsWith('group/') ? ROUTING_GROUP_OWNER : owners[id] || ''
  for (const id of new Set(models)) {
    const key = source(id)
    const group = groups.get(key) ?? { key, label: key === ROUTING_GROUP_OWNER ? labels.groups : key === MAPPING_OWNER ? labels.mappings : key || labels.other, models: [] }
    groups.set(key, { ...group, models: [...group.models, id] })
  }
  const rank = (key: string) => key === MAPPING_OWNER ? 1 : key === ROUTING_GROUP_OWNER ? 2 : key === OPENCODE ? 3 : key === KILO ? 4 : key ? 0 : 5
  return [...groups.values()].sort((a, b) => rank(a.key) - rank(b.key))
}
