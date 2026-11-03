/**
 * Member ordering for routing groups (`group/<id>`). Pure functions plus one small in-memory state
 * holder; dispatch tries the ordered members one after another.
 */
import type { RoutingGroup } from '../../shared/routingGroups.ts'
import { GROUP_PREFIX, readRoutingGroups, routingGroupIdOf, routingGroupModelId } from '../../shared/routingGroups.ts'
import type { ModelInfo } from './types.ts'

export { GROUP_PREFIX }
export type { RoutingGroup }

/** Rotation counter and smooth weighted round-robin accumulators of one group. */
export interface GroupState {
  /** Requests ordered so far (rotate). */
  readonly counter: number
  /** Current weights (weighted), one per member. */
  readonly current: readonly number[]
}

export const EMPTY_GROUP_STATE: GroupState = { counter: 0, current: [] }

const weightsOf = (group: RoutingGroup): number[] =>
  group.members.map((_, index) => {
    const weight = group.weights?.[index]
    return typeof weight === 'number' && Number.isFinite(weight) && weight > 0 ? weight : 1
  })

/** Smooth weighted round-robin (as in nginx): add each weight, pick the largest, subtract the total. */
function weightedPick(group: RoutingGroup, state: GroupState): { index: number; current: number[] } {
  const weights = weightsOf(group)
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  const raised = weights.map((weight, index) => (state.current.length === weights.length ? state.current[index] : 0) + weight)
  const index = raised.reduce((best, value, candidate) => value > raised[best] ? candidate : best, 0)
  return { index, current: raised.map((value, candidate) => candidate === index ? value - total : value) }
}

/**
 * The order in which to try the members for the next request.
 * - order: as listed;
 * - rotate: starts one member later per request;
 * - weighted: the smooth weighted round-robin pick first, then the rest by weight (ties as listed).
 */
export function orderMembers(group: RoutingGroup, state: GroupState = EMPTY_GROUP_STATE): string[] {
  const members = group.members
  if (members.length <= 1 || group.strategy === 'order') return [...members]
  if (group.strategy === 'rotate') {
    const start = state.counter % members.length
    return [...members.slice(start), ...members.slice(0, start)]
  }
  const { index } = weightedPick(group, state)
  const weights = weightsOf(group)
  const rest = members.map((member, position) => ({ member, position }))
    .filter(entry => entry.position !== index)
    .sort((left, right) => weights[right.position] - weights[left.position] || left.position - right.position)
  return [members[index], ...rest.map(entry => entry.member)]
}

/** The state after ordering one request. */
export function nextGroupState(group: RoutingGroup, state: GroupState = EMPTY_GROUP_STATE): GroupState {
  if (group.strategy === 'weighted') return { counter: state.counter + 1, current: weightedPick(group, state).current }
  return { counter: state.counter + 1, current: [] }
}

/** Per-group ordering state; reset when the group's members, strategy or weights change. */
export class GroupStates {
  private states: ReadonlyMap<string, { signature: string; state: GroupState }> = new Map()

  /** Order the members for one request and advance the group's state. */
  take(group: RoutingGroup): string[] {
    const { signature, state } = this.current(group)
    const order = orderMembers(group, state)
    this.states = new Map([...this.states, [group.id, { signature, state: nextGroupState(group, state) }]])
    return order
  }

  /**
   * The order the next request would get, without advancing the state. For requests the strategy
   * does not place (pinned by session affinity), so they do not skew rotation or weights.
   */
  peek(group: RoutingGroup): string[] {
    return orderMembers(group, this.current(group).state)
  }

  private current(group: RoutingGroup): { signature: string; state: GroupState } {
    const signature = JSON.stringify([group.members, group.strategy, group.weights ?? []])
    const saved = this.states.get(group.id)
    return { signature, state: saved?.signature === signature ? saved.state : EMPTY_GROUP_STATE }
  }

  reset(): void {
    this.states = new Map()
  }
}

export const groupStates = new GroupStates()

/** The enabled group a model id names, or why it cannot be used. */
export function findRoutingGroup(model: string, stored: unknown): { group?: RoutingGroup; error?: string } {
  const id = routingGroupIdOf(model)
  if (id === undefined) return {}
  const group = readRoutingGroups(stored).groups.find(candidate => candidate.id === id)
  if (!group) return { error: `路由组 ${model} 不存在或配置无效。 / Routing group ${model} does not exist or is invalid.` }
  if (!group.enabled) return { error: `路由组 ${model} 已停用。 / Routing group ${model} is disabled.` }
  return { group }
}

/** Enabled routing groups as public models (`group/<id>`, owned by "Routing Group"). */
export function listRoutingGroupModels(stored: unknown): ModelInfo[] {
  const { groups, invalid } = readRoutingGroups(stored)
  if (invalid.length) console.warn('[RoutingGroups] Ignoring invalid routing groups:', invalid)
  return groups.filter(group => group.enabled).map(group => ({
    id: routingGroupModelId(group), object: 'model', created: 0, owned_by: 'Routing Group',
  }))
}
