import { setTimeout as delay } from 'node:timers/promises'
import { loadBalancer } from './loadbalancer'
import { modelMapper } from './modelMapper'
import { requestForwarder } from './forwarder'
import { storeManager } from '../store/store'
import { proxyStatusManager } from './status'
import { resolveOllamaRouting } from '../ollama/routing'
import { extractTokenCount } from './tokenUsage'
import { ANTHROPIC_PASSTHROUGH, SEARCH_OFFERED, type ChatCompletionRequest, type ForwardResult, type AccountSelection, type ProxyContext } from './types'
import type { AppConfig, RequestAttempt } from '../store/types'
import { ModelFeatureError, normalizeFeatureRequest } from './modelFeatures'
import { unconvertibleClaudeContent } from './ollamaProtocol'
import { sessionAffinity, sessionAffinityKey, type AffinityTarget } from './sessionAffinity'
import { UPSTREAM_TIMEOUT, bufferStreamStart, firstOutputBudget, isTransportFailure, sameAccountRetryDelay } from './upstreamFailure'
import { classifyFailure, overflowMessage, sameAccountRetryable, type FailureInfo } from './failureClass'
import { postprocessChatResponse, preprocessChatRequest } from './requestPipeline'
import { findRoutingGroup, groupStates, type RoutingGroup } from './routingGroups'
import { isRoutingGroupModel } from '../../shared/routingGroups'
import { freeModelSource } from '../../shared/freeModels'
import { forwardKiloCompletion } from '../inference/kiloTransport'
import { forwardOpenCodeCompletion } from '../inference/opencodeTransport'

export interface DispatchResult {
  selection?: AccountSelection
  routedModel?: string
  result: ForwardResult
  finishStream?: (error?: Error) => void
  /** The request ID dispatch logged under; request logs store it to find the matching app log entries. */
  requestId?: string
  /** Every upstream attempt in order (accounts tried, group members), for the request log. */
  attempts?: RequestAttempt[]
}

/** One model's outcome, with why it failed so a routing group can decide whether to try the next member. */
interface ModelDispatch {
  dispatch: DispatchResult
  failure?: FailureInfo
}

interface ModelDispatchOptions {
  /**
   * Set when dispatching a routing-group member: the group's affinity key, and whether the group is
   * the global forced model. A forced group already is the global routing, so its members skip it;
   * a group the client asked for keeps "route original model to Ollama": every member is then held
   * to Ollama and to the fixed node.
   */
  group?: { affinityKey?: string; forced: boolean }
}

/** No account or node can serve the model now: another group member may. */
const UNAVAILABLE: FailureInfo = { kind: 'model_unavailable', scope: 'model', retryable: true, hard: false }
const NOT_RETRYABLE = (kind: FailureInfo['kind']): FailureInfo => ({ kind, scope: 'account', retryable: false, hard: false })

/** An attempt that reached no upstream: no account, a routing error, a pin conflict. */
function unservedAttempt(model: string, result: ForwardResult, failure: FailureInfo | undefined): RequestAttempt {
  return { model, success: false, status: result.status, failureKind: failure?.kind, error: result.error, durationMs: 0 }
}

/** One forward to an account, as the request log shows it. */
function accountAttempt(selection: AccountSelection, result: ForwardResult, failure: FailureInfo | undefined, startedAt: number): RequestAttempt {
  return {
    providerId: selection.provider.id, providerName: selection.provider.name,
    accountId: selection.account.id, accountName: selection.account.name, model: selection.actualModel,
    success: result.success, status: result.success ? result.status || 200 : result.status,
    ...(failure ? { failureKind: failure.kind } : {}), ...(result.success ? {} : { error: result.error }),
    durationMs: Math.max(0, Date.now() - startedAt),
  }
}

/** The dispatch result with the attempts that led to it. */
function withAttempts(dispatch: DispatchResult, attempts: readonly RequestAttempt[]): DispatchResult {
  return { ...dispatch, attempts: [...attempts] }
}

/** A context overflow is the request's fault: report it so clients can compact, never retry it. */
function overflowResult(result: ForwardResult): ForwardResult {
  return {
    ...result,
    status: result.status && result.status < 500 ? result.status : 400,
    error: overflowMessage(result.error || ''),
  }
}

/** 503 for a request whose every account is resting hard, naming the earliest recovery. */
function allRestingResult(model: string, until: number, now = Date.now()): ForwardResult {
  const at = new Date(until).toISOString()
  return {
    success: false,
    status: 503,
    errorCode: 'accounts_cooling_down',
    retryAfterMs: Math.max(1000, until - now),
    error: `模型 ${model} 的所有账号都在冷却中，最早于 ${at} 恢复。 / Every account for model ${model} is cooling down; the earliest recovers at ${at}.`,
  }
}

/** The routing group a request goes to: a forced global model wins over the client's model. */
function groupModelFor(model: string, config: AppConfig, explicit: boolean): { model: string; forced: boolean } | undefined {
  const routing = config.ollamaRouting
  if (!explicit && routing?.forceModel) {
    const forced = typeof routing.model === 'string' ? routing.model.trim() : ''
    return isRoutingGroupModel(forced) ? { model: forced, forced: true } : undefined
  }
  return isRoutingGroupModel(model) ? { model, forced: false } : undefined
}

export async function dispatchChatCompletion(
  request: ChatCompletionRequest,
  requestId: string,
  clientIP?: string,
  headers: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<DispatchResult> {
  const config = storeManager.getConfig()
  try {
    request = normalizeFeatureRequest(request, { ...config.modelFeatureDefaults, thinking: 'auto' }, headers)
  } catch (error) {
    if (error instanceof ModelFeatureError) return { result: { success: false, status: 400, error: error.message } }
    throw error
  }
  const target = groupModelFor(request.model, config, headers['x-dailyworkmate-model-selection'] === 'explicit')
  if (!target) return { ...(await dispatchModel(request, requestId, clientIP, headers, signal)).dispatch, requestId }
  const { group, error } = findRoutingGroup(target.model, config.routingGroups)
  if (!group) {
    const result: ForwardResult = { success: false, status: target.model === request.model ? 404 : 503, errorCode: 'routing_group_unavailable', error }
    return { result, requestId, attempts: [unservedAttempt(target.model, result, NOT_RETRYABLE('model_unavailable'))] }
  }
  return { ...(await dispatchGroup(group, target.model, target.forced, request, requestId, clientIP, headers, signal)), requestId }
}

/**
 * Try the group's members in strategy order. A member that failed in a way another model may
 * fix (classified retryable) hands over to the next; any other failure is the answer. Streams are
 * held until their first output (first-output buffering), so a switch happens before any byte is sent.
 */
async function dispatchGroup(
  group: RoutingGroup,
  groupModel: string,
  forced: boolean,
  request: ChatCompletionRequest,
  requestId: string,
  clientIP: string | undefined,
  headers: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<DispatchResult> {
  const affinityKey = sessionAffinityKey(headers, request, groupModel)
  const sticky = sessionAffinity.get(affinityKey)
  // A request pinned by session affinity does not take a turn of the strategy: only requests the
  // strategy actually places advance the rotation counter and the weighted accumulators, so new
  // sessions are still spread by the configured weights.
  const members = sticky && group.members.includes(sticky.member)
    ? [sticky.member, ...groupStates.peek(group).filter(member => member !== sticky.member)]
    : groupStates.take(group)
  let last: { member: string; attempt: ModelDispatch } | undefined
  let attempts: RequestAttempt[] = []
  for (const [index, member] of members.entries()) {
    if (signal?.aborted) break
    const attempt = await dispatchModel({ ...request, model: member }, requestId, clientIP, headers, signal, { group: { affinityKey, forced } })
    const routedModel = attempt.dispatch.routedModel || member
    attempts = [...attempts, ...(attempt.dispatch.attempts || []).map(item => ({ ...item, member }))]
    if (attempt.dispatch.result.success) return { ...attempt.dispatch, routedModel, attempts }
    last = { member, attempt: { ...attempt, dispatch: { ...attempt.dispatch, routedModel, attempts } } }
    const next = members[index + 1]
    if (!attempt.failure?.retryable || !next || signal?.aborted) break
    storeManager.addLog('warn', `Routing group ${groupModel}: member ${member} failed; trying ${next}`, {
      requestId, model: groupModel,
      error: attempt.dispatch.result.error,
      data: { member, nextMember: next, status: attempt.dispatch.result.status, failureKind: attempt.failure.kind },
    })
  }
  if (!last) return { result: { success: false, status: 499, error: 'Client cancelled the request' }, attempts }
  const { dispatch, failure } = last.attempt
  // Clients compact on a message that starts with "prompt is too long", so it carries no prefix.
  if (failure?.kind === 'overflow') return dispatch
  const tried = members.indexOf(last.member) + 1
  return {
    ...dispatch,
    result: {
      ...dispatch.result,
      error: `${groupModel} → ${last.member}: ${dispatch.result.error || 'Request failed'}${tried > 1 ? ` (${tried} members attempted)` : ''}`,
    },
  }
}

/** Dispatch one model: a free pool, or the accounts serving it with failover between them. */
async function dispatchModel(
  request: ChatCompletionRequest,
  requestId: string,
  clientIP: string | undefined,
  headers: Record<string, unknown>,
  signal: AbortSignal | undefined,
  options: ModelDispatchOptions = {},
): Promise<ModelDispatch> {
  const config = storeManager.getConfig()
  const explicit = headers['x-dailyworkmate-model-selection'] === 'explicit'
  // A member of the forced group is already the routed model: the forced model is the global routing.
  // A member of a group the client named keeps "route original model to Ollama" and the fixed node,
  // but never the forced model (that one is not a group, or the group would be forced).
  const routing = options.group?.forced
    ? { model: request.model, ollamaOnly: false, preferredProviderId: undefined, error: undefined }
    : resolveOllamaRouting(request.model, options.group ? { ...config.ollamaRouting, forceModel: false } : config.ollamaRouting, explicit)
  if (routing.error) {
    const result: ForwardResult = { success: false, status: 503, error: routing.error }
    return { dispatch: { result, attempts: [unservedAttempt(routing.model, result, NOT_RETRYABLE('other'))] }, failure: NOT_RETRYABLE('other') }
  }
  const affinityKey = options.group ? options.group.affinityKey : sessionAffinityKey(headers, request, routing.model)
  const member = routing.model
  const affinity = sessionAffinity.get(affinityKey)
  const free = freeModelSource(routing.model)
  if (free) {
    const start = Date.now()
    const target: AffinityTarget = { member }
    proxyStatusManager.recordRequestStart(request.model, free.id)
    let finished = false
    const finish = (error?: Error) => {
      if (finished) return
      finished = true
      const latency = Date.now() - start
      if (error) {
        sessionAffinity.forget(affinityKey, target)
        proxyStatusManager.recordRequestFailure(latency)
      } else {
        sessionAffinity.remember(affinityKey, target)
        proxyStatusManager.recordRequestSuccess(latency)
      }
      storeManager.recordRequestInStats(!error, latency, request.model, free.id)
      storeManager.addLog(error ? 'error' : 'debug', error ? `${free.name} request failed: ${error.message}` : `${free.name} request succeeded`, { requestId, providerId: free.id, model: request.model, latency })
    }
    try {
      const attemptStartedAt = Date.now()
      const passthrough = request[ANTHROPIC_PASSTHROUGH]
      const unconvertible = passthrough ? unconvertibleClaudeContent(passthrough.body) : undefined
      if (unconvertible) throw new ModelFeatureError(unconvertible, 'messages')
      // The free pools cannot search: a search the client merely offered as a tool (Codex) is left out, a requested one refused.
      const searchable = request[SEARCH_OFFERED] ? { ...request, web_search: undefined } : request
      const normalized = preprocessChatRequest(normalizeFeatureRequest({ ...searchable, model: routing.model }, config.modelFeatureDefaults, headers))
      const forwarded = free.id === 'kilo-free'
        ? await forwardKiloCompletion(normalized, signal, config.requestTimeout || 120_000, { headers })
        : await forwardOpenCodeCompletion(normalized, headers, signal, config.requestTimeout || 120_000)
      // There is no other account to try, but an error before the first byte still becomes a proper HTTP status.
      const buffered = request.stream === true ? await bufferStreamStart(forwarded, firstOutputBudget(config.requestTimeout || 120_000, attemptStartedAt), signal) : forwarded
      const info = buffered.success ? undefined : classifyFailure(buffered)
      const result = info?.kind === 'overflow' ? overflowResult(buffered) : buffered
      const attempts: RequestAttempt[] = [{
        providerId: free.id, providerName: free.name, model: routing.model, success: result.success,
        status: result.success ? result.status || 200 : result.status, ...(info ? { failureKind: info.kind } : {}),
        ...(result.success ? {} : { error: result.error }), durationMs: Math.max(0, Date.now() - attemptStartedAt),
      }]
      if (result.success && request.stream && result.stream) return { dispatch: { result, routedModel: routing.model, finishStream: finish, attempts } }
      finish(result.success ? undefined : new Error(result.error || `${free.name} request failed`))
      if (info) storeManager.addLog('warn', `${free.name} failure classified as ${info.kind}`, { requestId, providerId: free.id, model: request.model, data: { failureKind: info.kind, status: result.status } })
      if (result.success) {
        storeManager.recordTokenUsage(request.model, extractTokenCount(result.body))
        return { dispatch: { result: { ...result, body: postprocessChatResponse(result.body) }, routedModel: routing.model, attempts } }
      }
      return { dispatch: { result, routedModel: routing.model, attempts }, failure: info }
    } catch (error) {
      const message = error instanceof Error ? error.message : `${free.name} request failed`
      finish(new Error(message))
      const invalid = error instanceof ModelFeatureError
      const status = invalid ? 400 : 502
      return {
        dispatch: { routedModel: routing.model, result: { success: false, status, error: message },
          attempts: [{ providerId: free.id, providerName: free.name, model: routing.model, success: false, status, failureKind: invalid ? 'invalid_request' : 'other', error: message, durationMs: Math.max(0, Date.now() - start) }] },
        failure: invalid || signal?.aborted ? NOT_RETRYABLE(invalid ? 'invalid_request' : 'cancelled') : { kind: 'other', scope: 'account', retryable: true, hard: false },
      }
    }
  }
  const modelPin = modelMapper.getPreferredProvider(routing.model)
  if (routing.preferredProviderId && modelPin && routing.preferredProviderId !== modelPin) {
    const result: ForwardResult = { success: false, status: 400, error: '固定节点规则冲突，请在 Ollama 页面取消模型固定或调整全局固定节点。 / Node pin rules conflict. Unpin the model or change the global fixed node on the Ollama page.' }
    return { dispatch: { result, attempts: [unservedAttempt(routing.model, result, NOT_RETRYABLE('other'))] }, failure: NOT_RETRYABLE('other') }
  }
  const preferredProviderId = routing.ollamaOnly
    ? routing.preferredProviderId
    : modelMapper.getPreferredProvider(routing.model)
  const preferredAccountId = routing.ollamaOnly ? undefined : modelMapper.getPreferredAccount(routing.model)
  const affinityAccountId = affinity?.member === member ? affinity.accountId : undefined
  const initialSelection = loadBalancer.selectAccount(
    routing.model,
    config.loadBalanceStrategy,
    preferredProviderId,
    preferredAccountId || affinityAccountId,
    routing.ollamaOnly ? 'ollama' : undefined,
  )
  if (!initialSelection) {
    const recovery = loadBalancer.hardRestingRecovery(routing.model, preferredProviderId, routing.ollamaOnly ? 'ollama' : undefined)
    const result: ForwardResult = recovery !== undefined ? allRestingResult(routing.model, recovery) : {
      success: false,
      status: 503,
      error: preferredProviderId
        ? `Strictly pinned provider ${preferredProviderId} is unavailable for model: ${routing.model}`
        : routing.ollamaOnly
          ? `No available Ollama account for model: ${routing.model}. Check the node connection, authentication and installed models.`
          : `No available account for model: ${routing.model}. Check the provider, account credentials and quota.`,
    }
    return { failure: UNAVAILABLE, dispatch: { result, attempts: [unservedAttempt(routing.model, result, UNAVAILABLE)] } }
  }

  request = preprocessChatRequest(normalizeFeatureRequest(request, { ...config.modelFeatureDefaults, thinking: ['perplexity', 'minimax'].includes(initialSelection.provider.id) ? 'auto' : config.modelFeatureDefaults.thinking }, headers))
  let selection = initialSelection
  const targetOf = (current: AccountSelection): AffinityTarget => ({ member, accountId: current.account.id })
  const startTime = Date.now()
  const context: ProxyContext = {
    requestId,
    providerId: selection.provider.id,
    accountId: selection.account.id,
    model: request.model,
    actualModel: selection.actualModel,
    startTime,
    isStream: Boolean(request.stream),
    clientIP,
    signal,
  }
  proxyStatusManager.recordRequestStart(request.model, selection.provider.id, selection.account.id)
  // Attempts made so far; kept outside the try so a thrown forward still reports the ones before it.
  let chain: RequestAttempt[] = []
  // When the latest attempt began: its success clears only failures recorded before it, and a thrown
  // forward is timed from here, not from the start of the whole request.
  let attemptStartedAt = startTime
  let forwarding = false

  try {
    // Actual requests determine availability. Do not gate inference on a marker-echo test.
    // The forwarder makes exactly one attempt; this loop owns the single retry budget.
    const forward = async (): Promise<ForwardResult> => {
      attemptStartedAt = Date.now()
      forwarding = true
      const forwarded = await requestForwarder.forwardChatCompletion(
        request,
        selection.account,
        selection.provider,
        selection.actualModel,
        { ...context, providerId: selection.provider.id, accountId: selection.account.id, actualModel: selection.actualModel },
      )
      // Hold a converted stream until its first output, so an error before the first byte can go to
      // another account: API and custom providers, the Anthropic passthrough. Ollama streams are
      // already held back inside the adapter. Built-in web providers are relayed as they come: a
      // stream that opens with a tool call yields nothing until ToolStreamParser has the whole call,
      // and waiting for that would time out (504) and rerun a long generation on another account.
      return request.stream === true && selection.provider.upstreamKind !== 'ollama' && selection.provider.type !== 'builtin'
        ? bufferStreamStart(forwarded, firstOutputBudget(config.requestTimeout || 120_000, attemptStartedAt), signal)
        : forwarded
    }
    let result = await forward()
    forwarding = false
    let failure: FailureInfo | undefined = result.success ? undefined : classifyFailure(result)
    chain = [accountAttempt(selection, result, failure, attemptStartedAt)]
    let attemptedAccounts: string[] = [selection.account.id]
    let attempts = 1
    while (!result.success && !signal?.aborted && failure?.retryable) {
      sessionAffinity.forget(affinityKey, targetOf(selection))
      const ollama = selection.provider.upstreamKind === 'ollama'
      // Only an unreachable or silent node is quarantined at once. An HTTP 5xx can be caused by the
      // request itself (out of memory, context too long), so it only counts toward the threshold.
      // An empty but completed answer comes from a healthy node: try another one without marking it failed.
      if (failure.kind !== 'empty') {
        loadBalancer.markAccountFailed(selection.account.id, ollama && isTransportFailure(result), selection.actualModel, failure, result.error)
      }
      if (attempts > config.retryCount) break
      const next = loadBalancer.selectAccount(
        routing.model, config.loadBalanceStrategy, preferredProviderId,
        routing.ollamaOnly ? undefined : modelMapper.getPreferredAccount(routing.model),
        ollama ? 'ollama' : undefined, attemptedAccounts,
      )
      let wait = 0
      if (next) {
        selection = next
        attemptedAccounts = [...attemptedAccounts, next.account.id]
      } else {
        // No other account. Retrying the same Ollama endpoint repeats a dead node, and a
        // credential error or a long Retry-After will not clear within this request. Nor does an answer
        // that did not start within the time limit start sooner when the same account is asked again:
        // each repeat only made the upstream generate the whole reply once more (up to four times).
        const retryDelay = ollama || !sameAccountRetryable(failure, result.status) || result.errorCode === UPSTREAM_TIMEOUT
          ? undefined : sameAccountRetryDelay(result, proxyStatusManager.getConfig().retryDelay)
        if (retryDelay === undefined) break
        wait = retryDelay
      }
      storeManager.addLog('warn', next ? 'Account failed; trying another account for the same model' : 'Request failed; retrying the same account', {
        requestId, providerId: selection.provider.id,
        model: request.model, error: result.error,
        data: { nextProviderId: selection.provider.id, status: result.status, failureKind: failure.kind, waitMs: wait },
      })
      if (wait > 0) {
        try { await delay(wait, undefined, { signal }) } catch {
          result = { success: false, status: 499, error: 'Client cancelled the request' }
          failure = NOT_RETRYABLE('cancelled')
          break
        }
      }
      attempts += 1
      result = await forward()
      forwarding = false
      failure = result.success ? undefined : classifyFailure(result)
      chain = [...chain, accountAttempt(selection, result, failure, attemptStartedAt)]
    }
    const latency = Date.now() - startTime

    if (!result.success) {
      const overflow = failure?.kind === 'overflow'
      // Every failed attempt was already counted in the loop; counting again would quarantine early.
      sessionAffinity.forget(affinityKey, targetOf(selection))
      proxyStatusManager.recordRequestFailure(latency)
      storeManager.addLog('error', `Request failed: ${result.error || 'Unknown error'}`, {
        requestId,
        providerId: selection.provider.id,
        accountId: selection.account.id,
        model: request.model,
        actualModel: selection.actualModel,
        latency,
        data: { failureKind: failure?.kind, status: result.status },
      })
      storeManager.recordRequestInStats(
        false,
        latency,
        request.model,
        selection.provider.id,
        selection.account.id,
      )
      // A cancelled client is not a reason to try another group member.
      const finalFailure = signal?.aborted ? NOT_RETRYABLE('cancelled') : failure
      // Clients compact on a message that starts with "prompt is too long", so it carries no prefix.
      if (overflow) return { dispatch: withAttempts({ selection, result: overflowResult(result) }, chain), failure: finalFailure }
      return { failure: finalFailure, dispatch: withAttempts({ selection, result: { ...result, error: `${selection.provider.name}: ${result.error || 'Request failed'}${attemptedAccounts.length > 1 ? ` (${attemptedAccounts.length} nodes attempted)` : attempts > 1 ? ` (${attempts} attempts)` : ''}` } }, chain) }
    }

    let finished = false
    const finish = (error?: Error) => {
      if (finished) return
      finished = true
      const elapsed = Date.now() - startTime
      if (error) {
        sessionAffinity.forget(affinityKey, targetOf(selection))
        proxyStatusManager.recordRequestFailure(elapsed)
        if (!signal?.aborted) loadBalancer.markAccountFailed(selection.account.id, false, undefined, undefined, error.message)
      } else {
        const ollama = selection.provider.upstreamKind === 'ollama'
        // Later turns of this conversation stay on the member and account that answered it.
        sessionAffinity.remember(affinityKey, targetOf(selection))
        // A concurrent request may have rested this account while this one ran; that rest stays.
        loadBalancer.clearAccountFailure(selection.account.id, selection.actualModel, attemptStartedAt)
        proxyStatusManager.recordRequestSuccess(elapsed)
        // Counters are buffered in memory; only an actual status change is written right away.
        storeManager.recordAccountUsage(selection.account.id, { reactivate: ollama })
        if (ollama && (selection.provider.status !== 'online' || selection.provider.lastScanError)) {
          storeManager.updateProvider(selection.provider.id, { status: 'online', lastScanError: undefined, lastStatusCheck: Date.now() })
        }
      }
      storeManager.addLog(error ? 'error' : 'debug', error ? `Stream failed: ${error.message}` : 'Request succeeded', {
        requestId, providerId: selection.provider.id, accountId: selection.account.id,
        model: request.model, actualModel: selection.actualModel, latency: elapsed, isStream: request.stream,
      })
      storeManager.recordRequestInStats(!error, elapsed, request.model, selection.provider.id, selection.account.id)
    }
    if (request.stream === true && result.stream) return { dispatch: withAttempts({ selection, result, finishStream: finish, routedModel: routing.model }, chain) }
    finish()
    storeManager.recordTokenUsage(request.model, extractTokenCount(result.body))
    return { dispatch: withAttempts({ selection, result: { ...result, body: postprocessChatResponse(result.body) }, routedModel: routing.model }, chain) }
  } catch (error) {
    sessionAffinity.forget(affinityKey, targetOf(selection))
    const latency = Date.now() - startTime
    proxyStatusManager.recordRequestFailure(latency)
    const message = error instanceof Error ? error.message : String(error)
    if (!signal?.aborted) loadBalancer.markAccountFailed(selection.account.id, false, undefined, undefined, message)
    storeManager.addLog('error', `Request failed: ${message}`, {
      requestId,
      providerId: selection.provider.id,
      accountId: selection.account.id,
      model: request.model,
      actualModel: selection.actualModel,
      latency,
    })
    storeManager.recordRequestInStats(
      false,
      latency,
      request.model,
      selection.provider.id,
      selection.account.id,
    )
    const thrown: FailureInfo = signal?.aborted ? NOT_RETRYABLE('cancelled') : { kind: 'other', scope: 'account', retryable: true, hard: false }
    const result: ForwardResult = { success: false, status: 500, error: message }
    // Only a forward that threw is an attempt of its own; a throw after an attempt was recorded (while finishing
    // a successful reply) must not add a second entry for the same account.
    return { dispatch: { selection, result, attempts: forwarding || !chain.length ? [...chain, accountAttempt(selection, result, thrown, attemptStartedAt)] : chain }, failure: thrown }
  }
}
