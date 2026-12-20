import Router from '@koa/router'
import type { Context } from 'koa'
import { ModelFeatureError } from '../modelFeatures'
import { dispatchChatCompletion } from '../dispatch'
import { storeManager } from '../../store/store'
import { createUsageTracker, extractUsage, usageForLog } from '../tokenUsage'
import { clientAbortSignal, relayResponseStream } from '../responseStream'
import {
  claudeRequestToOpenAI,
  createOpenAISseToClaudeStream,
  openAIResponseToClaude,
} from '../ollamaProtocol'
import { anthropicBetaHeader } from '../adapters/anthropicApi'
import { ANTHROPIC_PASSTHROUGH, type AnthropicPassthrough, type ChatCompletionRequest } from '../types'

const router = new Router({ prefix: '/v1' })

/** Estimated tokens for one image block (Anthropic bills about 1.6k for a full-size image). Estimate only. */
const IMAGE_BLOCK_TOKENS = 1600
/** Estimated tokens for one document (PDF / file) block. Estimate only. */
const DOCUMENT_BLOCK_TOKENS = 3000
const MEDIA_SOURCES = new Set(['base64', 'url', 'file'])

/** Code-unit ranges counted as one token each: Hangul Jamo, CJK radicals and punctuation, kana, Bopomofo, Han, Hangul, compatibility and full-width forms. */
const CJK_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x11ff], [0x2e80, 0x2fdf], [0x3000, 0x303f], [0x3040, 0x30ff], [0x3100, 0x31ff],
  [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xac00, 0xd7af], [0xf900, 0xfaff], [0xff00, 0xffef],
]
const isCjkUnit = (code: number): boolean => {
  // Everything below the first range (all of ASCII and Latin) is decided at once: this runs for every character of
  // a request body, and walking the ranges for each took ten times as long (31 ms for a 2 MB body).
  if (code < 0x1100) return false
  for (const [low, high] of CJK_RANGES) if (code >= low && code <= high) return true
  return false
}

/** An image or document block whose payload is data or a reference, not text the model reads. */
function mediaBlockTokens(value: unknown): number | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const block = value as { type?: unknown; source?: { type?: unknown } }
  if (block.type !== 'image' && block.type !== 'document') return undefined
  if (!block.source || typeof block.source !== 'object' || !MEDIA_SOURCES.has(String(block.source.type))) return undefined
  return block.type === 'image' ? IMAGE_BLOCK_TOKENS : DOCUMENT_BLOCK_TOKENS
}

/** A copy of the value without media blocks (at any depth, e.g. inside tool_result), and their fixed estimate. */
function withoutMedia(value: unknown): { value: unknown; tokens: number } {
  if (Array.isArray(value)) {
    let tokens = 0
    const kept: unknown[] = []
    for (const item of value) {
      const media = mediaBlockTokens(item)
      if (media !== undefined) { tokens += media; continue }
      const inner = withoutMedia(item)
      tokens += inner.tokens
      kept.push(inner.value)
    }
    return { value: kept, tokens }
  }
  if (value && typeof value === 'object') {
    let tokens = 0
    const entries = Object.entries(value).map(([key, item]) => {
      const inner = withoutMedia(item)
      tokens += inner.tokens
      return [key, inner.value] as const
    })
    return { value: Object.fromEntries(entries), tokens }
  }
  return { value, tokens: 0 }
}

/**
 * Local input-token estimate for count_tokens: the JSON text of system, messages and tools,
 * one token per CJK character plus one per four other characters, rounded up, at least 1.
 * Image and document blocks are not text: each counts a fixed estimate, so a base64 screenshot
 * does not look like hundreds of thousands of tokens.
 */
export function estimateInputTokens(request: { system?: unknown; messages?: unknown; tools?: unknown }): number {
  let media = 0
  const text = [request.system, request.messages, request.tools]
    .filter(part => part !== undefined)
    .map(part => { const stripped = withoutMedia(part); media += stripped.tokens; return JSON.stringify(stripped.value) })
    .join('')
  let cjk = 0
  let other = 0
  // One pass over UTF-16 code units; a surrogate pair is one character (supplementary Han, U+20000-U+3134F, counts as CJK).
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const point = (code - 0xd800) * 0x400 + (text.charCodeAt(index + 1) - 0xdc00) + 0x10000
      index += 1
      if (point >= 0x20000 && point <= 0x3134f) cjk += 1
      else other += 1
    } else if (isCjkUnit(code)) cjk += 1
    else other += 1
  }
  return Math.max(1, Math.ceil(other / 4 + cjk + media))
}

/** Anthropic's token counting endpoint, answered locally with an estimate (not forwarded). */
router.post('/messages/count_tokens', async (ctx: Context) => {
  const request = ctx.request.body as any
  if (!request || typeof request !== 'object' || Array.isArray(request) || !Array.isArray(request.messages)) {
    ctx.status = 400
    ctx.body = { type: 'error', error: { type: 'invalid_request_error', message: 'messages is required / 缺少 messages' } }
    return
  }
  ctx.body = { input_tokens: estimateInputTokens(request) }
})

router.post('/messages', async (ctx: Context) => {
  const request = ctx.request.body as any
  if (!request?.model || !Array.isArray(request?.messages)) {
    ctx.status = 400
    ctx.body = { type: 'error', error: { type: 'invalid_request_error', message: 'model and messages are required' } }
    return
  }

  let openAIRequest
  try { openAIRequest = claudeRequestToOpenAI(request) } catch (error) {
    if (!(error instanceof ModelFeatureError)) throw error
    ctx.status = 400
    ctx.body = { type: 'error', error: { type: 'invalid_request_error', message: error.message } }
    return
  }
  // The original body rides along for Anthropic upstreams (native passthrough keeps cache_control,
  // thinking signatures and tool ids). A new object: ctx.request.body, which the request log
  // records, stays as the client sent it.
  const beta = anthropicBetaHeader(ctx.headers['anthropic-beta'])
  const passthrough: AnthropicPassthrough = { body: request as Record<string, unknown>, ...(beta ? { headers: { 'anthropic-beta': beta } } : {}) }
  const hubRequest: ChatCompletionRequest = { ...openAIRequest, [ANTHROPIC_PASSTHROUGH]: passthrough }
  const signal = clientAbortSignal(ctx)
  // Unique per request: the request log and the application log entries of this request share it.
  const requestId = `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const dispatched = await dispatchChatCompletion(
    hubRequest,
    requestId,
    ctx.ip,
    ctx.headers,
    signal,
  )
  ctx.state.dispatchSelection = dispatched.selection
  ctx.state.routedModel = dispatched.routedModel
  ctx.state.servedModel = dispatched.routedModel
  ctx.state.requestId = requestId
  ctx.state.requestAttempts = dispatched.attempts
  if (!dispatched.result.success) {
    const retry = dispatched.result.retryAfterMs
    if (retry && Number.isFinite(retry) && retry > 0) ctx.set('Retry-After', String(Math.ceil(retry / 1000)))
    ctx.status = dispatched.result.status || 500
    ctx.body = { type: 'error', error: { type: 'api_error', message: dispatched.result.error || 'Request failed' } }
    return
  }

  const model = dispatched.selection?.actualModel || dispatched.routedModel || request.model
  // Native passthrough already speaks Anthropic: relay it unchanged.
  const native = dispatched.result.wireFormat === 'anthropic'
  if (request.stream && dispatched.result.stream) {
    ctx.set('Content-Type', 'text/event-stream')
    ctx.set('Cache-Control', 'no-cache')
    ctx.set('X-Accel-Buffering', 'no')
    // Usage is read before conversion: native Anthropic SSE (message_start + message_delta) or hub Chat SSE.
    const tracker = createUsageTracker()
    const transforms = [tracker.stream, ...(native ? [] : [createOpenAISseToClaudeStream(model)])]
    const output = relayResponseStream(dispatched.result.stream, transforms, 'claude', (error, body) => {
      ctx.state.streamError = error?.message
      ctx.state.responseLogBody = body
      dispatched.finishStream?.(error)
      const usage = tracker.usage()
      ctx.state.requestUsage = usageForLog(usage)
      storeManager.recordTokenUsage(request.model, usage.total)
    })
    ctx.body = output
    if (signal.aborted) output.destroy()
    return
  }
  ctx.state.requestUsage = usageForLog(extractUsage(dispatched.result.body))
  ctx.body = native ? dispatched.result.body : openAIResponseToClaude(dispatched.result.body, model)
})

export default router
