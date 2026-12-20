import Router from '@koa/router'
import type { Context } from 'koa'
import type { ChatCompletionRequest } from '../types'
import { dispatchChatCompletion } from '../dispatch'
import { streamHandler } from '../stream'
import { createUsageTracker, extractUsage, usageForLog } from '../tokenUsage'
import { storeManager } from '../../store/store'
import { ModelFeatureError, normalizeFeatureRequest } from '../modelFeatures'
import { clientAbortSignal, relayResponseStream } from '../responseStream'
import { isAnthropicToolFormat, transformResponseToAnthropic } from '../utils/toolFormatConverter'
import { freeModelSource } from '../../../shared/freeModels'

const router = new Router({ prefix: '/v1/chat' })

function extractUserInput(request: ChatCompletionRequest): string | undefined {
  const message = request.messages.findLast(message => message.role === 'user')
  if (typeof message?.content === 'string') return message.content
  return message?.content?.filter(part => part.type === 'text').map(part => part.text || '').join(' ') || undefined
}

router.post('/completions', async (ctx: Context) => {
  const startTime = Date.now()
  const requestId = `chatcmpl-${startTime.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  let request: ChatCompletionRequest
  const config = storeManager.getConfig()
  try {
    const body = ctx.request.body as ChatCompletionRequest
    // Fold header switches in before normalizing so dispatch reuses this normalized request.
    const withHeaders = body && typeof body === 'object' && !Array.isArray(body) ? {
      ...body,
      ...(body.web_search === undefined && ctx.headers['x-web-search'] !== undefined
        ? { web_search: ctx.headers['x-web-search'] === 'true' } : {}),
      ...(body.deep_research === undefined && ctx.headers['x-deep-research'] !== undefined
        ? { deep_research: ctx.headers['x-deep-research'] === 'true' } : {}),
    } : body
    request = normalizeFeatureRequest(withHeaders, { ...config.modelFeatureDefaults, thinking: 'auto' }, ctx.headers)
  } catch (error) {
    ctx.status = 400
    ctx.body = { error: {
      message: error instanceof ModelFeatureError ? error.message : 'Invalid request body',
      type: 'invalid_request_error', param: error instanceof ModelFeatureError ? error.param : null, code: null,
    } }
    return
  }

  const signal = clientAbortSignal(ctx)
  const dispatched = await dispatchChatCompletion(request, requestId, ctx.ip, ctx.headers, signal)
  const { result, selection } = dispatched
  ctx.state.dispatchSelection = selection
  ctx.state.routedModel = dispatched.routedModel
  ctx.state.requestId = requestId
  ctx.state.requestAttempts = dispatched.attempts
  const free = freeModelSource(dispatched.routedModel || selection?.actualModel || request.model)
  const actualModel = selection?.actualModel || (free?.apiModel || request.model)
  const latency = Date.now() - startTime
  const errorBody = { error: { message: result.error || 'Request failed', type: 'api_error', param: null, code: result.errorCode || null } }
  // Bodies can be up to 50MB; serialize them only when request logging keeps bodies.
  const keepBodies = Boolean(config.requestLogConfig?.enabled && config.requestLogConfig.includeBodies)
  const log = selection || free ? storeManager.addRequestLog({
    requestId, attempts: dispatched.attempts,
    timestamp: startTime,
    status: result.success ? 'success' : 'error',
    statusCode: result.success ? 200 : result.status || 500,
    method: 'POST', url: '/v1/chat/completions', model: request.model, actualModel, servedModel: dispatched.routedModel,
    providerId: selection?.provider.id || free?.id, providerName: selection?.provider.name || free?.name,
    accountId: selection?.account.id, accountName: selection?.account.name,
    requestBody: keepBodies ? JSON.stringify(request) : undefined, userInput: extractUserInput(request),
    webSearch: request.web_search, reasoningEffort: request.reasoning_effort,
    responseStatus: result.success ? 200 : result.status || 500,
    responseBody: !result.success ? JSON.stringify(errorBody) : !request.stream && keepBodies ? JSON.stringify(result.body) : undefined,
    usage: result.success && !request.stream ? usageForLog(extractUsage(result.body)) : undefined,
    latency, isStream: Boolean(request.stream), errorMessage: result.error,
  }) : undefined

  ctx.state.requestLogged = Boolean(log)
  if (!result.success) {
    if (result.retryAfterMs && Number.isFinite(result.retryAfterMs) && result.retryAfterMs > 0) ctx.set('Retry-After', String(Math.ceil(result.retryAfterMs / 1000)))
    ctx.status = result.status || 500
    ctx.body = errorBody
    return
  }
  if (request.stream && result.stream) {
    ctx.set('Content-Type', 'text/event-stream')
    ctx.set('Cache-Control', 'no-cache')
    ctx.set('X-Accel-Buffering', 'no')
    // Usage is read from the dispatched (hub or native) stream, before any client-format conversion.
    const tracker = createUsageTracker()
    const transforms = [tracker.stream, ...(result.skipTransform ? [] : [streamHandler.createTransformStream(actualModel, requestId)])]
    const output = relayResponseStream(result.stream, transforms, 'openai', (error, body) => {
      dispatched.finishStream?.(error)
      const usage = tracker.usage()
      storeManager.recordTokenUsage(request.model, usage.total)
      if (log) storeManager.updateRequestLog(log.id, {
        status: error ? 'error' : 'success', responseBody: body || undefined, usage: usageForLog(usage),
        errorMessage: error?.message, latency: Date.now() - startTime,
      })
    }, { maxBodyChars: keepBodies ? config.requestLogConfig.maxBodyChars : 0 })
    ctx.body = output
    // The client may have left while its model was still loading.
    if (signal.aborted) output.destroy()
    return
  }
  ctx.body = isAnthropicToolFormat(request.tool_format) ? transformResponseToAnthropic(result.body) : result.body
})

export default router
