import axios from 'axios'
import type { Readable } from 'node:stream'
import type { ForwardResult } from './types.ts'
import { awaitFirstOutput, type FirstOutputResult } from './firstOutput.ts'

/** The node could not be reached (refused, reset, DNS) before any HTTP response. */
export const UPSTREAM_UNREACHABLE = 'upstream_unreachable'
/** The node accepted the connection but produced nothing within the timeout. */
export const UPSTREAM_TIMEOUT = 'upstream_timeout'
/** The node completed normally but answered with nothing: worth trying another node, but the node is healthy. */
export const UPSTREAM_EMPTY = 'upstream_empty'
/** The stream reported an error event before any output; its HTTP status, if any, is in the text. */
export const UPSTREAM_STREAM_ERROR = 'upstream_stream_error'

const CONNECTION_ERROR_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ERR_SOCKET_CLOSED'])
const TIMEOUT_ERROR_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'])

/** True for failures that say nothing about the request and everything about the node. */
export function isTransportFailure(result: Pick<ForwardResult, 'errorCode'>): boolean {
  return result.errorCode === UPSTREAM_UNREACHABLE || result.errorCode === UPSTREAM_TIMEOUT
}

/** Status and error code for a request that threw instead of returning an HTTP response. */
export function upstreamFailure(error: unknown, signal?: AbortSignal): Pick<ForwardResult, 'status' | 'errorCode' | 'error'> {
  const message = error instanceof Error ? error.message : String(error ?? 'Unknown error')
  if (signal?.aborted || axios.isCancel(error)) return { status: 499, errorCode: 'request_cancelled', error: message }
  const response = axios.isAxiosError(error) ? error.response : undefined
  if (response?.status) return { status: response.status, error: message, ...retryAfter(response.headers) }
  const code = String((error as { code?: unknown } | undefined)?.code || '')
  if (TIMEOUT_ERROR_CODES.has(code)) return { status: 504, errorCode: UPSTREAM_TIMEOUT, error: message }
  if (CONNECTION_ERROR_CODES.has(code) || (axios.isAxiosError(error) && !response)) return { status: 502, errorCode: UPSTREAM_UNREACHABLE, error: message }
  const status = Number((error as { status?: unknown } | undefined)?.status) || Number(message.match(/HTTP (\d{3})/)?.[1])
  return { status: status >= 400 && status < 600 ? status : 502, error: message }
}

/** Parse Retry-After (delta seconds or an HTTP date) into `{ retryAfterMs }`, or nothing. */
export function retryAfter(headers: unknown): Pick<ForwardResult, 'retryAfterMs'> {
  if (!headers || typeof headers !== 'object') return {}
  const record = headers as Record<string, unknown> & { get?: (name: string) => unknown }
  const raw = typeof record.get === 'function' ? record.get('retry-after') : record['retry-after'] ?? record['Retry-After']
  const value = Array.isArray(raw) ? raw[0] : raw
  if (typeof value !== 'string' && typeof value !== 'number') return {}
  const text = String(value).trim()
  if (/^\d+(?:\.\d+)?$/.test(text)) return { retryAfterMs: Math.round(Number(text) * 1000) }
  const date = Date.parse(text)
  return Number.isFinite(date) ? { retryAfterMs: Math.max(0, date - Date.now()) } : {}
}

/** Longest Retry-After honoured before retrying the same account; longer waits fail fast instead. */
export const MAX_RETRY_AFTER_MS = 10_000

/** Delay before repeating a request on the same account, or undefined when waiting is not worth it. */
export function sameAccountRetryDelay(result: Pick<ForwardResult, 'retryAfterMs'>, fallbackMs: number): number | undefined {
  if (result.retryAfterMs === undefined) return Math.max(0, fallbackMs)
  return result.retryAfterMs > MAX_RETRY_AFTER_MS ? undefined : Math.max(0, result.retryAfterMs)
}

/** The failure a stream that produced nothing becomes, so the retry loop can handle it like an HTTP error. */
export function streamStartFailure(first: Extract<FirstOutputResult, { ok: false }>): ForwardResult {
  const message = first.error.message
  if (first.reason === 'aborted') return { success: false, status: 499, errorCode: 'request_cancelled', error: message }
  if (first.reason === 'timeout') return { success: false, status: 504, errorCode: UPSTREAM_TIMEOUT, error: message }
  if (first.reason === 'upstream_error') return { success: false, status: 502, errorCode: UPSTREAM_STREAM_ERROR, error: message }
  if (first.finished) return { success: false, status: 502, errorCode: UPSTREAM_EMPTY, error: `Upstream completed without output: ${message}` }
  // Transports that parse the stream themselves fail it with the upstream's HTTP status attached.
  const carried = Number((first.error as Error & { status?: unknown }).status)
  if (carried >= 400 && carried < 600) return { success: false, status: carried, error: message }
  return { success: false, status: 502, errorCode: UPSTREAM_UNREACHABLE, error: message }
}

/** Shortest wait for a first output, however much of the request timeout the attempt already used. */
export const MIN_FIRST_OUTPUT_MS = 5000

/**
 * Time left for the first output: the request timeout minus what this attempt already spent getting
 * response headers, so a stream never waits about twice the timeout before failing.
 */
export function firstOutputBudget(timeoutMs: number, attemptStartedAt: number, now = Date.now()): number {
  return Math.max(MIN_FIRST_OUTPUT_MS, timeoutMs - Math.max(0, now - attemptStartedAt))
}

/**
 * Hold a converted (OpenAI SSE) stream back until its first real output, so a failure before the
 * first byte reaches the client becomes an ordinary failed result that can go to another account.
 * Results that are not converted SSE streams pass through unchanged.
 */
export async function bufferStreamStart(result: ForwardResult, timeoutMs: number, signal?: AbortSignal): Promise<ForwardResult> {
  if (!result.success || !result.stream || result.skipTransform !== true) return result
  const first = await awaitFirstOutput(result.stream as unknown as Readable, timeoutMs, signal)
  return first.ok ? { ...result, stream: first.stream } : streamStartFailure(first)
}
