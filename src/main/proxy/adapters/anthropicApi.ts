import axios, { type AxiosResponse } from 'axios'
import { convertUpstreamStream } from '../responseStream.ts'
import type { Account, Provider } from '../../store/types.ts'
import type { ChatCompletionRequest, ForwardResult } from '../types.ts'
import { ModelFeatureError } from '../modelFeatures.ts'
import { claudeToOpenAIResponse, createClaudeToOpenAIStream, openAIToClaudeRequest } from '../ollamaProtocol.ts'
import { readUpstreamErrorBody } from '../upstreamError.ts'
import { retryAfter, upstreamFailure } from '../upstreamFailure.ts'
import { ANTHROPIC_VERSION, anthropicDefaultMaxTokens, capMaxTokens } from '../../providers/apiProviders.ts'

/** A thinking budget that the capped `max_tokens` would no longer exceed; the cap is skipped then. */
function thinkingBudget(thinking: unknown): number | undefined {
  const budget = thinking && typeof thinking === 'object' ? (thinking as { budget_tokens?: unknown }).budget_tokens : undefined
  return typeof budget === 'number' ? budget : undefined
}

/**
 * `max_tokens` for a Messages request. OpenAI clients often omit it and the Messages API requires it:
 * the default is min(output limit, 32000), or 8192 when the limit is unknown. A larger value is held
 * to the known output limit, unless a thinking budget would then no longer fit under it (the request
 * goes as sent and the upstream decides).
 */
export function anthropicMaxTokens(requested: unknown, outputLimit?: number, thinking?: unknown): unknown {
  if (requested === undefined || requested === null) return anthropicDefaultMaxTokens(outputLimit)
  const capped = capMaxTokens(requested, outputLimit)
  const budget = thinkingBudget(thinking)
  return budget !== undefined && typeof capped === 'number' && budget >= capped ? requested : capped
}

/** Anthropic Messages body for an OpenAI chat request; `outputLimit` is the model's known output limit. */
export function anthropicApiBody(request: ChatCompletionRequest, model: string, outputLimit?: number): Record<string, unknown> {
  const maxTokens = anthropicMaxTokens(request.max_completion_tokens ?? request.max_tokens, outputLimit, request.thinking) as number
  const body = openAIToClaudeRequest({ ...request, max_tokens: maxTokens, max_completion_tokens: undefined }, model)
  // Current Claude models accept temperature or top_p, not both; OpenAI clients often send top_p: 1.
  const { top_p: topP, ...rest } = body
  return body.temperature !== undefined && topP !== undefined ? rest : body
}

export function anthropicMessagesUrl(apiEndpoint: string): string {
  const base = apiEndpoint.replace(/\/+$/, '')
  return base.endsWith('/v1') ? base + '/messages' : base + '/v1/messages'
}

/**
 * True when the provider takes Anthropic Messages requests for this model: an Anthropic-protocol
 * API key, or an API provider that also serves an Anthropic endpoint and the model is a Claude model.
 */
export function speaksAnthropic(provider: Provider, model: string): boolean {
  if (provider.upstreamKind !== 'api') return false
  if (provider.apiProtocol === 'anthropic') return true
  return Boolean(provider.apiAnthropicEndpoint?.trim()) && /claude/i.test(model)
}

/** Messages base address: the provider's Anthropic endpoint when it has one, else its main address. */
export function anthropicBaseUrl(provider: Provider): string {
  return provider.apiAnthropicEndpoint?.trim() || provider.apiEndpoint
}

/** Headers the provider may not override: the key, the version and the content negotiation are set here. */
const RESERVED_HEADER = /^(?:authorization|x-api-key|anthropic-version|content-type|accept|content-length|host)$/i
/** Longest `anthropic-beta` value passed on; real values are a short comma-separated list. */
const MAX_BETA_CHARS = 1000

/** `anthropic-beta` as sent by the client, or undefined when absent or not a safe header value. */
export function anthropicBetaHeader(value: unknown): string | undefined {
  const text = Array.isArray(value) ? value.join(',') : value
  if (typeof text !== 'string') return undefined
  const trimmed = text.trim()
  // Visible ASCII and spaces only: a header value never carries CR/LF or control characters.
  return trimmed && trimmed.length <= MAX_BETA_CHARS && /^[\x20-\x7e]+$/.test(trimmed) ? trimmed : undefined
}

/**
 * Request headers for a Messages call. The key goes in `x-api-key` (Anthropic's header) or in
 * `Authorization: Bearer`, by the learned `apiAuthHeader`, else by the provider's protocol.
 */
function anthropicHeaders(provider: Provider, apiKey: string, stream: boolean | undefined, beta?: string): Record<string, string> {
  const custom = Object.fromEntries(Object.entries(provider.headers || {})
    .filter(([name, value]) => typeof value === 'string' && !RESERVED_HEADER.test(name)))
  // A learned header wins. Otherwise follow the provider's own protocol: Anthropic keys use x-api-key,
  // OpenAI-protocol providers (whose OpenAI path sends Bearer) keep Bearer on their Anthropic endpoint.
  const bearer = (provider.apiAuthHeader ?? (provider.apiProtocol === 'anthropic' ? 'x-api-key' : 'bearer')) === 'bearer'
  const auth: Record<string, string> = bearer ? { authorization: 'Bearer ' + apiKey } : { 'x-api-key': apiKey }
  return {
    ...custom,
    'content-type': 'application/json',
    accept: stream ? 'text/event-stream' : 'application/json',
    ...auth,
    'anthropic-version': ANTHROPIC_VERSION,
    ...(beta ? { 'anthropic-beta': beta } : {}),
  }
}

async function postMessages(provider: Provider, apiKey: string, body: Record<string, unknown>, stream: boolean | undefined, timeout: number, signal?: AbortSignal, beta?: string) {
  return axios.post(anthropicMessagesUrl(anthropicBaseUrl(provider)), body, {
    headers: anthropicHeaders(provider, apiKey, stream, beta),
    timeout, signal, responseType: stream ? 'stream' : 'json', validateStatus: () => true, maxBodyLength: Infinity, maxContentLength: Infinity,
  })
}

async function upstreamError(response: AxiosResponse, latency: number): Promise<ForwardResult> {
  const data = await readUpstreamErrorBody(response.data) as { error?: { message?: string }; message?: string } | string | undefined
  const message = (typeof data === 'string' ? data : data?.error?.message || data?.message) || 'HTTP ' + response.status
  return { success: false, status: response.status, error: 'Claude API: ' + String(message).slice(0, 2000), ...retryAfter(response.headers), latency }
}

const NO_KEY = 'This Claude API account has no API key / 该 Claude API 账号没有 API Key'

/** Official Claude API: OpenAI-format requests in, Messages API on the wire, OpenAI-format responses out. */
export async function forwardAnthropicApi(request: ChatCompletionRequest, account: Account, provider: Provider, model: string, timeout: number, signal?: AbortSignal, outputLimit?: number): Promise<ForwardResult> {
  const started = Date.now()
  try {
    const apiKey = account.credentials.apiKey
    if (!apiKey) return { success: false, status: 401, error: NO_KEY }
    const response = await postMessages(provider, apiKey, anthropicApiBody(request, model, outputLimit), request.stream, timeout, signal)
    const latency = Date.now() - started
    if (response.status >= 400) return upstreamError(response, latency)
    if (request.stream) return { success: true, status: response.status, stream: convertUpstreamStream(response.data, createClaudeToOpenAIStream(model)), skipTransform: true, latency }
    if (!Array.isArray(response.data?.content)) return { success: false, status: 502, error: 'Claude API returned an invalid message', latency }
    return { success: true, status: response.status, body: claudeToOpenAIResponse(response.data, model), latency }
  } catch (error) {
    const latency = Date.now() - started
    if (error instanceof ModelFeatureError) return { success: false, status: 400, error: error.message, latency }
    return { success: false, ...upstreamFailure(error, signal), error: 'Claude API request failed: ' + (error instanceof Error ? error.message : String(error)), latency }
  }
}

/**
 * The client's Messages body with `max_tokens` settled: added when missing (Messages requires it) and
 * held to the model's known output limit (`anthropicMaxTokens`). Every other field is kept as sent.
 */
export function anthropicNativeBody(native: Record<string, unknown>, model: string, outputLimit?: number): Record<string, unknown> {
  const maxTokens = anthropicMaxTokens(native.max_tokens, outputLimit, native.thinking)
  return maxTokens === native.max_tokens ? { ...native, model } : { ...native, model, max_tokens: maxTokens }
}

/**
 * Anthropic in, Anthropic out: the client's Messages body goes upstream unchanged except for the
 * routed model and a `max_tokens` above the model's known output limit (or a missing one; see
 * `anthropicNativeBody`), so cache_control, thinking signatures and tool_use ids are kept, and the reply
 * (JSON or the SSE byte stream) comes back as the upstream sent it, marked `wireFormat: 'anthropic'`.
 * `skipTransform` lets dispatch hold the stream until its first output, as for converted streams.
 */
export async function forwardAnthropicNative(native: Record<string, unknown>, account: Account, provider: Provider, model: string, timeout: number, signal?: AbortSignal, clientHeaders?: Record<string, string>, outputLimit?: number): Promise<ForwardResult> {
  const started = Date.now()
  try {
    const apiKey = account.credentials.apiKey
    if (!apiKey) return { success: false, status: 401, error: NO_KEY }
    const stream = native.stream === true
    const beta = anthropicBetaHeader(clientHeaders?.['anthropic-beta'])
    const response = await postMessages(provider, apiKey, anthropicNativeBody(native, model, outputLimit), stream, timeout, signal, beta)
    const latency = Date.now() - started
    if (response.status >= 400) return upstreamError(response, latency)
    if (stream) return { success: true, status: response.status, stream: response.data, skipTransform: true, wireFormat: 'anthropic', latency }
    if (!Array.isArray(response.data?.content)) return { success: false, status: 502, error: 'Claude API returned an invalid message / Claude API 返回的消息无效', latency }
    return { success: true, status: response.status, body: response.data, skipTransform: true, wireFormat: 'anthropic', latency }
  } catch (error) {
    const latency = Date.now() - started
    return { success: false, ...upstreamFailure(error, signal), error: 'Claude API request failed: ' + (error instanceof Error ? error.message : String(error)), latency }
  }
}
