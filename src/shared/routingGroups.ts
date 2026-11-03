/**
 * Routing groups: one public model id (`group/<id>`) that tries several models in turn.
 * Shared by the main process (validation, dispatch) and the renderer (editor, pickers).
 * v1 does not nest groups: a member is always a configured model or a free-pool model.
 */
export const GROUP_PREFIX = 'group/'
export type RoutingGroupStrategy = 'order' | 'rotate' | 'weighted'
export const ROUTING_GROUP_STRATEGIES: readonly RoutingGroupStrategy[] = ['order', 'rotate', 'weighted']

export interface RoutingGroup {
  /** Slug: [a-z0-9-]{1,40}; the public model id is `group/<id>`. */
  id: string
  name: string
  /** Model ids, tried in this order by the `order` strategy. Never another group. */
  members: string[]
  strategy: RoutingGroupStrategy
  /** One positive integer per member; only used by `weighted`. */
  weights?: number[]
  enabled: boolean
}

export const ROUTING_GROUP_LIMITS = { groups: 50, members: 20, name: 80, member: 512, weight: 100 } as const
const ID_PATTERN = /^[a-z0-9-]{1,40}$/

export class RoutingGroupError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RoutingGroupError'
  }
}

export function isRoutingGroupModel(model: unknown): model is string {
  return typeof model === 'string' && model.startsWith(GROUP_PREFIX)
}

export function routingGroupModelId(group: Pick<RoutingGroup, 'id'>): string {
  return GROUP_PREFIX + group.id
}

/** The group id inside `group/<id>`, or undefined for any other model. */
export function routingGroupIdOf(model: string): string | undefined {
  return isRoutingGroupModel(model) ? model.slice(GROUP_PREFIX.length) : undefined
}

const fail = (zh: string, en: string): never => { throw new RoutingGroupError(`${zh} / ${en}`) }

/** Validate one group from user input or storage; returns a new, trimmed group. */
export function validateRoutingGroup(input: unknown): RoutingGroup {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('路由组格式无效', 'Invalid routing group')
  const raw = input as Record<string, unknown>
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!ID_PATTERN.test(id)) fail(`路由组 ID "${String(raw.id ?? '')}" 只能包含 1–40 个小写字母、数字或连字符`, `Routing group id "${String(raw.id ?? '')}" must be 1-40 lowercase letters, digits or hyphens`)
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (!name || name.length > ROUTING_GROUP_LIMITS.name) fail(`路由组 ${id} 的名称需为 1–${ROUTING_GROUP_LIMITS.name} 个字符`, `Routing group ${id} needs a name of 1-${ROUTING_GROUP_LIMITS.name} characters`)
  if (!Array.isArray(raw.members)) fail(`路由组 ${id} 缺少成员列表`, `Routing group ${id} has no member list`)
  const members = (raw.members as unknown[]).map(member => typeof member === 'string' ? member.trim() : '')
  if (!members.length || members.length > ROUTING_GROUP_LIMITS.members) fail(`路由组 ${id} 需要 1–${ROUTING_GROUP_LIMITS.members} 个成员`, `Routing group ${id} needs 1-${ROUTING_GROUP_LIMITS.members} members`)
  for (const member of members) {
    if (!member || member.length > ROUTING_GROUP_LIMITS.member) fail(`路由组 ${id} 有空的或过长的成员`, `Routing group ${id} has an empty or too long member`)
    if (isRoutingGroupModel(member)) fail(`路由组 ${id} 不能包含其他路由组（${member}）`, `Routing group ${id} cannot contain another routing group (${member})`)
  }
  if (new Set(members).size !== members.length) fail(`路由组 ${id} 的成员有重复`, `Routing group ${id} lists a member twice`)
  const strategy = raw.strategy
  if (!ROUTING_GROUP_STRATEGIES.includes(strategy as RoutingGroupStrategy)) fail(`路由组 ${id} 的策略无效`, `Routing group ${id} has an invalid strategy`)
  if (typeof raw.enabled !== 'boolean') fail(`路由组 ${id} 缺少启用状态`, `Routing group ${id} needs an enabled flag`)
  let weights: number[] | undefined
  if (strategy === 'weighted') {
    const values = Array.isArray(raw.weights) ? raw.weights as unknown[] : []
    const valid = values.length === members.length && values.every(value =>
      typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= ROUTING_GROUP_LIMITS.weight)
    if (!valid) fail(`路由组 ${id} 的每个成员都需要 1–${ROUTING_GROUP_LIMITS.weight} 的整数权重`, `Every member of routing group ${id} needs an integer weight of 1-${ROUTING_GROUP_LIMITS.weight}`)
    weights = values as number[]
  }
  return { id, name, members, strategy: strategy as RoutingGroupStrategy, ...(weights ? { weights } : {}), enabled: raw.enabled as boolean }
}

/** Validate a whole list (user input): every group valid, ids unique. */
export function validateRoutingGroups(input: unknown): RoutingGroup[] {
  if (!Array.isArray(input)) fail('路由组列表格式无效', 'Routing groups must be a list')
  const list = input as unknown[]
  if (list.length > ROUTING_GROUP_LIMITS.groups) fail(`最多 ${ROUTING_GROUP_LIMITS.groups} 个路由组`, `At most ${ROUTING_GROUP_LIMITS.groups} routing groups`)
  const groups = list.map(validateRoutingGroup)
  const ids = groups.map(group => group.id)
  const duplicate = ids.find((id, index) => ids.indexOf(id) !== index)
  if (duplicate) fail(`路由组 ID ${duplicate} 重复`, `Routing group id ${duplicate} is used twice`)
  return groups
}

/**
 * Groups as stored in the config. Storage may come from an old backup or a hand edit: an invalid
 * entry is reported in `invalid` and left out instead of breaking every request.
 */
export function readRoutingGroups(stored: unknown): { groups: RoutingGroup[]; invalid: string[] } {
  if (!Array.isArray(stored)) return { groups: [], invalid: stored === undefined ? [] : ['routingGroups'] }
  return stored.reduce<{ groups: RoutingGroup[]; invalid: string[] }>((result, entry) => {
    try {
      const group = validateRoutingGroup(entry)
      if (result.groups.some(existing => existing.id === group.id)) return { ...result, invalid: [...result.invalid, group.id] }
      return { ...result, groups: [...result.groups, group] }
    } catch (error) {
      return { ...result, invalid: [...result.invalid, error instanceof Error ? error.message : String(error)] }
    }
  }, { groups: [], invalid: [] })
}
