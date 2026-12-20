/**
 * Inbound OpenAI Responses API: POST /v1/responses (Codex CLI with wire_api = "responses").
 *
 * The request is converted to the Chat hub format, dispatched like /v1/chat/completions and
 * converted back. Authentication, API key checks, request logging and Retry-After follow
 * routes/chat.ts. The proxy is stateless: previous_response_id is refused with 400 (by the
 * converter) and WebSocket upgrades are answered 426 so clients fall back to HTTP streaming.
 */
import Router from '@koa/router'
import type { Context, Next } from 'koa'
import { PassThrough, pipeline, type Transform } from 'node:stream'
import type { ChatCompletionRequest } from '../types.ts'
import { dispatchChatCompletion } from '../dispatch.ts'
import { streamHandler } from '../stream.ts'
import { createUsageTracker, extractUsage, usageForLog } from '../tokenUsage.ts'
import { storeManager } from '../../store/store.ts'
import { ModelFeatureError, normalizeFeatureRequest } from '../modelFeatures.ts'
import { clientAbortSignal, relayResponseStream } from '../responseStream.ts'
import { freeModelSource } from '../../../shared/freeModels.ts'
import { chatResponseToResponses, randomId, responseObject, responsesCustomToolNames, responsesNamespacedTools, responsesRequestToChat, responsesToolSearch } from '../protocol/responses.ts'
import { createOpenAISseToResponsesStream } from '../protocol/responsesStream.ts'

const router = new Router({ prefix: '/v1' })

function extractUserInput(request: ChatCompletionRequest): string | undefined {
  const message = request.messages.findLast(message => message.role === 'user')
  if (typeof message?.content === 'string') return message.content
  return message?.content?.filter(part => part.type === 'text').map(part => part.text || '').join(' ') || undefined
}

function isWebSocketUpgrade(ctx: Context): boolean {
  return ctx.get('Upgrade').trim().toLowerCase() === 'websocket'
}

/**
 * Pipes the relayed Chat SSE through the Responses encoder. The relay frames its own pipeline
 * failures as Chat error chunks, which the encoder turns into response.failed; a failure of the
 * encoder itself still ends the stream with a response.failed event.
 */
function encodeResponsesStream(relayed: PassThrough, encoder: Transform, model: string, responseId: string): PassThrough {
  const output = new PassThrough()
  // The output ends once every event has been handed to it; ending it when the pipeline reports could drop the
  // last events (response.completed) while a slow client was still being waited for. See relayResponseStream.
  encoder.pipe(output, { end: false })
  encoder.once('end', () => { if (!output.destroyed && !output.writableEnded) output.end() })
  pipeline(relayed, encoder, error => {
    if (!error || output.destroyed || output.writableEnded) return
    const message = `Responses 流转换失败：${error.message} / Responses stream conversion failed: ${error.message}`
    const response = responseObject({
      id: responseId, model, createdAt: Math.floor(Date.now() / 1000), status: 'failed', output: [],
      error: { code: 'server_error', message },
    })
    output.end(`event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response })}\n\n`)
  })
  output.once('close', () => {
    relayed.destroy()
    encoder.destroy()
  })
  return output
}

// Codex may try a WebSocket first; 426 tells it to use HTTP streaming instead.
router.all('/responses', async (ctx: Context, next: Next) => {
  if (!isWebSocketUpgrade(ctx)) {
    await next()
    return
  }
  ctx.status = 426
  ctx.body = { error: {
    message: '本代理不支持 WebSocket，请改用 HTTP 流式请求。 / WebSocket is not supported by this proxy; use HTTP streaming instead.',
    type: 'invalid_request_error', param: null, code: 'websocket_not_supported',
  } }
})

router.post('/responses', async (ctx: Context) => {
  const startTime = Date.now()
  const requestId = `chatcmpl-${startTime.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const responseId = randomId('resp_')
  let request: ChatCompletionRequest
  const config = storeManager.getConfig()
  const body = ctx.request.body
  try {
    const converted = responsesRequestToChat(body)
    // Fold header switches in before normalizing so dispatch reuses this normalized request.
    const withHeaders = {
      ...converted,
      ...(converted.web_search === undefined && ctx.headers['x-web-search'] !== undefined
        ? { web_search: ctx.headers['x-web-search'] === 'true' } : {}),
      ...(converted.deep_research === undefined && ctx.headers['x-deep-research'] !== undefined
        ? { deep_research: ctx.headers['x-deep-research'] === 'true' } : {}),
    }
    request = normalizeFeatureRequest(withHeaders, { ...config.modelFeatureDefaults, thinking: 'auto' }, ctx.headers)
  } catch (error) {
    ctx.status = 400
    ctx.body = { error: {
      message: error instanceof ModelFeatureError ? error.message : 'Invalid request body',
      type: 'invalid_request_error', param: error instanceof ModelFeatureError ? error.param : null, code: null,
    } }
    return
  }
  const customTools = responsesCustomToolNames(body), namespaces = responsesNamespacedTools(body), toolSearch = responsesToolSearch(body)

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
    method: 'POST', url: '/v1/responses', model: request.model, actualModel, servedModel: dispatched.routedModel,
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
    // The relay sees Chat SSE: its log body and token count read the hub format, as on /v1/chat/completions.
    const relayed = relayResponseStream(result.stream, transforms, 'openai', (error, body) => {
      dispatched.finishStream?.(error)
      const usage = tracker.usage()
      storeManager.recordTokenUsage(request.model, usage.total)
      if (log) storeManager.updateRequestLog(log.id, {
        status: error ? 'error' : 'success', responseBody: body || undefined, usage: usageForLog(usage),
        errorMessage: error?.message, latency: Date.now() - startTime,
      })
    }, { maxBodyChars: keepBodies ? config.requestLogConfig.maxBodyChars : 0 })
    const output = encodeResponsesStream(relayed, createOpenAISseToResponsesStream(actualModel, responseId, { customTools, namespaces, toolSearch }), actualModel, responseId)
    ctx.body = output
    // The client may have left while its model was still loading.
    if (signal.aborted) output.destroy()
    return
  }
  ctx.body = chatResponseToResponses(result.body, request.model, responseId, { customTools, namespaces, toolSearch })
})

export default router
