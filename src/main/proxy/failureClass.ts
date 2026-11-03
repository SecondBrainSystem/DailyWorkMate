import type { ForwardResult } from './types.ts'
import { UPSTREAM_EMPTY, UPSTREAM_STREAM_ERROR, UPSTREAM_TIMEOUT, UPSTREAM_UNREACHABLE } from './upstreamFailure.ts'

/**
 * Failure classification: why an upstream attempt failed decides whether another account may help,
 * how long the account (or only the account's model) rests, and whether that rest is hard
 * (skipped while it lasts) or soft (still tried when nothing else is left).
 *
 * The word lists are adapted from yetone/magpie (MIT): internal/gateway/routing.go (creditWords,
 * usedUpWords, rateWords, longWords, clineFreeLimit, tryAgainIn, resetsInWords, resetsWhen,
 * soonWords) and internal/gateway/fallback.go (quotaWords), simplified and extended with Chinese.
 */
export type FailureKind = 'auth' | 'credit' | 'quota' | 'rate' | 'restricted' | 'overflow'
  | 'model_unavailable' | 'invalid_request' | 'transport' | 'server' | 'empty' | 'cancelled' | 'other'

export interface FailureInfo {
  kind: FailureKind
  /** What rests: the whole account, or only the account's model. */
  scope: 'account' | 'model'
  /** Whether another account (or a later attempt) may succeed. */
  retryable: boolean
  /** Hard rests exclude the account from selection until they end. */
  hard: boolean
  /** How long to rest, in milliseconds. Soft rests without it use the shared failure counter. */
  restMs?: number
  /** Reset time parsed from the error text or Retry-After (epoch milliseconds). */
  resetAt?: number
  /** The model the error text names, when it names one. */
  model?: string
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
export const AUTH_REST_MS = 10 * MINUTE
export const RESTRICTED_REST_MS = 2 * HOUR
export const CREDIT_REST_MS = 30 * MINUTE
export const QUOTA_REST_MS = 15 * MINUTE
export const QUOTA_MAX_REST_MS = 8 * 24 * HOUR
export const MODEL_UNAVAILABLE_REST_MS = HOUR

const overflowWords = /context[_ ]?length|maximum context|context window|too many tokens|prompt is too long|input is too long|context.{0,20}(?:too (?:long|large)|exceed)|exceeds? (?:the )?(?:model'?s? )?(?:maximum )?(?:context|token limit)|上下文.{0,12}(?:超|过长|太长|长度|限制|上限)|超出.{0,12}长度|(?:输入|提示词?|消息).{0,8}(?:过长|太长)/i
// Only wording aimed at the account. "risk" alone is not: DeepSeek answers a moderation block with
// 400 "Content Exists Risk", and resting every account for two hours on it turned one refused prompt
// into hours of 503s for the model.
const restrictedWords = /unusual activity|suspicious activity|(?:account|user|organi[sz]ation|api key)\b[^.\n]{0,40}?\b(?:suspended|banned|disabled|deactivated|locked|blocked|terminated)\b|\b(?:suspended|banned)\b[^.\n]{0,20}?\b(?:account|user)\b|风控|账号异常|账户异常|封号|(?:账号|账户|用户)[^。\n]{0,8}?(?:被封|封禁|冻结|停用|禁用)/i
// Content moderation and safety blocks: the prompt (or the answer) was refused, not the account.
// Another account would refuse it too, so it is returned as is, without retrying or resting anything.
const moderationWords = /content exists risk|content[_ ]?filter|content[_ ]?(?:policy|moderation|safety|security)|\bmoderation\b|\binappropriate\b|\bsensitive (?:content|words?|information|topics?)|safety (?:system|filter|reasons?|policy)|violat\w* (?:our |the )?(?:content |usage )?polic|内容安全|违规|敏感|(?:内容|问题|回答|输入|输出|消息)[^。\n]{0,6}?不安全|不安全(?:的)?(?:内容|信息|问题)|不适宜|不合规/i
const authWords = /\bunauthori[sz]ed\b|\bunauthenticated\b|invalid[_ ]?(?:api[_ ]?key|access[_ ]?token|token|credentials?|authentication|auth)|incorrect api key|authentication (?:failed|error|required)|(?:token|session|api key|credentials?) (?:has |have |is )?(?:expired|revoked|invalid)|not logged in|login required|未授权|未登录|鉴权失败|认证失败|身份验证失败|令牌(?:无效|已过期|失效)|token\s*(?:无效|已过期|失效)|登录(?:已)?(?:过期|失效)|api\s*key\s*(?:无效|错误)/i
const creditWords = /insufficient[_ ]?(?:balance|credits?|funds?)|\bbilling\b|\bcredits?\b|payment required|余额不足|欠费|请充值|账户余额/i
// "limit exceeded" alone stays out: "rate limit exceeded" is a rate, not a used-up allowance.
// Without an HTTP status (a stream error event, a thrown error), and on a 429 for credit, only
// unambiguous wording rests an account hard: "credits" or "billing" alone also appear in transient
// server faults and in rate limits (OpenRouter: "free-models-per-day. Add 10 credits to unlock …").
const strongAuthWords = /invalid[_ ]?(?:api[_ ]?key|access[_ ]?token)|incorrect api key|\bunauthori[sz]ed\b|未授权|api\s*key\s*(?:无效|错误)/i
const strongCreditWords = /insufficient[_ ]?(?:balance|credits?|funds?)|payment required|余额不足|欠费|请充值/i
const quotaWords = /quota|usage[_ ]?limit|limit[_ ]?reached|free limit|daily limit|hit your .{0,24}limit|limit.{0,24}resets|out of budget|budget (?:exceeded|exhausted)|resource_exhausted|额度|配额|用量已达|用量.{0,6}(?:上限|用完|用尽)|已达.{0,6}上限|次数.{0,6}(?:用完|上限)|限额已用完/i
const rateWords = /rate[_ ]?limit|too many requests|per (?:second|minute)|\b[rt]p[ms]\b|requests? per (?:second|minute)|throttl|请求过于频繁|过于频繁|太频繁|频率|限流|每分钟|每秒/i
// When a text reads as both, these say the allowance is long-lived (a day, a plan), not a rate.
const longWords = /quota|usage[_ ]?limit|free limit|daily|weekly|monthly|per[\s_-](?:day|week|month)|hit your .{0,24}limit|额度|配额|用量|每天|每日|每周|每月|套餐/i
const modelGoneWords = /model[^.\n]{0,80}?(?:not found|does not exist|doesn't exist|is not supported|not supported)|(?:no such|unknown|unsupported|invalid) model|model_not_found|模型不存在|不支持(?:该|此|当前)?模型|模型.{0,20}(?:不存在|不支持|未找到|已下线)/i

const clineFreeModel = /free limit reached on model\s+([^\s"'`,;\\]+)/i
const namedModel = /(?:for|on|of) (?:the )?model\s+["'`]?([\w./:@-]+)/i
const quotedModel = /\bmodel\s*[:=]?\s*[`"'“]([\w./:@-]+)[`"'”]/i
const namedModelZh = /模型\s*["'“「]?([\w./:@-]+)["'”」]?\s*的?(?:额度|配额|用量|调用次数)/

const DURATION_UNIT = '(?:d|days?|h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?)(?![a-z])'
const durationEn = new RegExp(`\\b(?:in|after)\\s+((?:\\d+(?:\\.\\d+)?\\s*${DURATION_UNIT}[\\s,]*(?:and\\s+)?)+)`, 'i')
const durationZh = /((?:\d+(?:\.\d+)?\s*(?:天|日|个?小时|分钟|分|秒)钟?\s*)+)\s*之?后/
const ISO_TIME = '(\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?\\s*(?:Z|UTC|GMT|[+-]\\d{2}:?\\d{2})?)'
const resetsAtEn = new RegExp(`(?:resets?|available|try again|retry)\\s+(?:at|on|after)\\s+${ISO_TIME}`, 'i')
const resetsAtZh = new RegExp(`(?:将在|将于|于)\\s*${ISO_TIME}\\s*(?:重置|恢复)`)

/** Undo nested JSON escaping so words inside an error wrapped in error strings still match. */
export function failureText(error: unknown): string {
  let text = typeof error === 'string' ? error : error === undefined || error === null ? '' : String(error)
  text = text.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
  for (let depth = 0; depth < 6 && /\\["\\/]/.test(text); depth += 1) text = text.replace(/\\(["\\/])/g, '$1')
  return text
}

/** An HTTP status quoted inside an error text, such as `"code":429` or `Error 429:`. */
export function statusFromErrorText(error: unknown): number | undefined {
  const text = failureText(error)
  const match = text.match(/"(?:code|status|status_code|statusCode)"\s*:\s*"?(\d{3})(?!\d)/)
    || text.match(/\b(?:error|status|http)\s*:?\s*(\d{3})(?!\d)/i)
  const status = Number(match?.[1])
  return status >= 400 && status < 600 ? status : undefined
}

function durationMs(text: string, units: Array<[RegExp, number]>): number | undefined {
  let total = 0
  let found = false
  for (const match of text.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+|天|日|个?小时|分钟|分|秒)/gi)) {
    const unit = units.find(([pattern]) => pattern.test(match[2]))
    if (!unit) continue
    total += Number(match[1]) * unit[1]
    found = true
  }
  return found && total > 0 ? total : undefined
}

const EN_UNITS: Array<[RegExp, number]> = [
  [/^(?:d|days?)$/i, 24 * HOUR], [/^(?:h|hrs?|hours?)$/i, HOUR],
  [/^(?:m|mins?|minutes?)$/i, MINUTE], [/^(?:s|secs?|seconds?)$/i, 1000],
]
const ZH_UNITS: Array<[RegExp, number]> = [
  [/^(?:天|日)$/, 24 * HOUR], [/小时$/, HOUR], [/^(?:分钟|分)$/, MINUTE], [/^秒$/, 1000],
]

function parseIso(value: string): number | undefined {
  const normalized = value.trim().replace(' ', 'T').replace(/\s*(?:UTC|GMT)$/i, 'Z').replace(/\s+/g, '')
  const time = Date.parse(normalized)
  return Number.isFinite(time) ? time : undefined
}

/**
 * When the error says the limit is lifted: "try again in 23h 59m", "in 3600 seconds",
 * "resets at 2026-10-31T00:00:00Z", "请在 30 分钟后重试", then Retry-After. Times in the past are ignored.
 */
export function parseResetAt(error: unknown, retryAfterMs?: number, now = Date.now()): number | undefined {
  const text = failureText(error)
  const at = text.match(resetsAtEn)?.[1] ?? text.match(resetsAtZh)?.[1]
  const absolute = at ? parseIso(at) : undefined
  if (absolute !== undefined && absolute > now) return absolute
  const english = text.match(durationEn)?.[1]
  const relative = (english && durationMs(english, EN_UNITS)) || (() => {
    const chinese = text.match(durationZh)?.[1]
    return chinese ? durationMs(chinese, ZH_UNITS) : undefined
  })()
  if (relative !== undefined) return now + relative
  return retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? now + retryAfterMs : undefined
}

function namedModelIn(text: string): string | undefined {
  const raw = text.match(clineFreeModel)?.[1] ?? text.match(namedModel)?.[1] ?? text.match(quotedModel)?.[1] ?? text.match(namedModelZh)?.[1]
  const model = raw?.replace(/[.,;:]+$/, '')
  return model || undefined
}

const fail = (kind: FailureKind, fields: Partial<FailureInfo> = {}): FailureInfo => ({
  kind, scope: 'account', retryable: false, hard: false, ...fields,
})

/** Classify a failed forward result. Pure: depends only on its arguments. */
export function classifyFailure(
  result: Pick<ForwardResult, 'status' | 'error' | 'errorCode' | 'retryAfterMs'>,
  now = Date.now(),
): FailureInfo {
  const text = failureText(result.error)
  // An error event inside a stream has no HTTP status of its own; read it from the text, if any.
  const status = result.errorCode === UPSTREAM_STREAM_ERROR ? statusFromErrorText(text) : result.status
  const clientish = status === undefined || (status >= 400 && status < 500)
  const http4xx = status !== undefined && status >= 400 && status < 500

  if (status === 499 || result.errorCode === 'request_cancelled') return fail('cancelled')
  if (result.errorCode === UPSTREAM_EMPTY) return fail('empty', { retryable: true })
  if ((status === undefined || status === 400 || status === 413 || status === 422) && overflowWords.test(text)) return fail('overflow')
  if (http4xx && restrictedWords.test(text)) return fail('restricted', { retryable: true, hard: true, restMs: RESTRICTED_REST_MS })
  // A refused prompt: no other account helps and none should rest. 401, 402 and 429 keep their meaning.
  if (clientish && status !== 401 && status !== 402 && status !== 429 && moderationWords.test(text)) return fail('invalid_request')
  if (status === 401 || (http4xx ? authWords : strongAuthWords).test(text) && clientish) return fail('auth', { retryable: true, hard: true, restMs: AUTH_REST_MS })
  if (status === 402 || (http4xx && status !== 429 ? creditWords : strongCreditWords).test(text) && clientish) return fail('credit', { retryable: true, hard: true, restMs: CREDIT_REST_MS })

  const rateHit = rateWords.test(text)
  const longHit = longWords.test(text)
  // A 429 with a long-lived limit ("per day", "每日", "额度") is a used-up allowance, even when it
  // calls itself a rate limit and uses no quota word.
  if (((status === 429 || status === 403 || status === undefined) && quotaWords.test(text) && (!rateHit || longHit))
    || (status === 429 && rateHit && longHit)) {
    const model = namedModelIn(text)
    const parsed = parseResetAt(text, result.retryAfterMs, now)
    const resetAt = parsed === undefined ? undefined : Math.min(parsed, now + QUOTA_MAX_REST_MS)
    return fail('quota', {
      scope: model ? 'model' : 'account', retryable: true, hard: true,
      restMs: resetAt === undefined ? QUOTA_REST_MS : resetAt - now,
      ...(resetAt === undefined ? {} : { resetAt }), ...(model ? { model } : {}),
    })
  }
  if (status === 429 || (status === undefined && rateHit)) {
    const resetAt = parseResetAt(text, result.retryAfterMs, now)
    return fail('rate', { retryable: true, ...(resetAt === undefined ? {} : { resetAt, restMs: resetAt - now }) })
  }
  // Deviation from the plan's table ("404 → model_unavailable"): only a 404 that says the model is
  // gone rests the model hard. Web adapters also answer 404 for a missing conversation or parent
  // message in multi-turn mode, and a misconfigured chatPath is a 404 too; resting the model for an
  // hour on those would turn a single-account setup into an hour of 503s.
  if (clientish && modelGoneWords.test(text)) {
    const model = namedModelIn(text)
    return fail('model_unavailable', { scope: 'model', retryable: true, hard: true, restMs: MODEL_UNAVAILABLE_REST_MS, ...(model ? { model } : {}) })
  }
  if (status === 404) return fail('other', { retryable: true })
  if (status === 400 || status === 413 || status === 422) return fail('invalid_request')
  if (result.errorCode === UPSTREAM_UNREACHABLE || result.errorCode === UPSTREAM_TIMEOUT) return fail('transport', { retryable: true })
  if (status === 408 || (status !== undefined && status >= 500)) return fail('server', { retryable: true })
  // No status at all (a thrown error) and a bare 403 were always worth another account.
  if (status === undefined || status === 403) return fail('other', { retryable: true })
  return fail('other')
}

/** Rewrite a context overflow so clients that compact on "prompt is too long" recognise it. */
export function overflowMessage(original: string): string {
  const text = String(original || '').trim()
  return /^prompt is too long\b/i.test(text) ? text : `prompt is too long: ${text || 'context length exceeded'}`
}

/**
 * Whether repeating the request on the same account, after a short wait, may help. Credential,
 * balance, quota and model failures are the account's: only a different account can help.
 */
export function sameAccountRetryable(info: FailureInfo, status?: number): boolean {
  return info.kind === 'rate' || info.kind === 'server' || info.kind === 'transport' || info.kind === 'empty'
    || (info.kind === 'other' && status === undefined)
}
