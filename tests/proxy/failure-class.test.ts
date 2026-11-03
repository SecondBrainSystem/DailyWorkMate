import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import {
  classifyFailure, overflowMessage, parseResetAt, sameAccountRetryable, statusFromErrorText,
  AUTH_REST_MS, CREDIT_REST_MS, MODEL_UNAVAILABLE_REST_MS, QUOTA_MAX_REST_MS, QUOTA_REST_MS, RESTRICTED_REST_MS,
} from '../../src/main/proxy/failureClass.ts'
import { MIN_FIRST_OUTPUT_MS, UPSTREAM_EMPTY, UPSTREAM_STREAM_ERROR, UPSTREAM_TIMEOUT, UPSTREAM_UNREACHABLE, bufferStreamStart, firstOutputBudget } from '../../src/main/proxy/upstreamFailure.ts'

const NOW = Date.parse('2026-10-30T12:00:00Z')
const classify = (status: number | undefined, error: string, extra: Record<string, unknown> = {}) => classifyFailure({ status, error, ...extra }, NOW)

test('every row of the classification table, in English and Chinese', () => {
  const rows: Array<[number | undefined, string, string, Partial<ReturnType<typeof classify>>]> = [
    [401, 'Unauthorized', 'auth', { scope: 'account', retryable: true, hard: true, restMs: AUTH_REST_MS }],
    [400, 'Invalid API key provided', 'auth', { hard: true }],
    [403, '鉴权失败，令牌无效', 'auth', { hard: true }],
    [403, 'Your account was flagged for unusual activity', 'restricted', { hard: true, restMs: RESTRICTED_REST_MS }],
    [400, '账号异常，已触发风控', 'restricted', { hard: true, retryable: true }],
    [402, 'Payment required', 'credit', { hard: true, restMs: CREDIT_REST_MS }],
    [400, 'Insufficient balance, please top up', 'credit', { hard: true }],
    [429, '账户余额不足，请充值', 'credit', { hard: true }],
    [429, 'You have exceeded your monthly usage limit', 'quota', { hard: true, scope: 'account', restMs: QUOTA_REST_MS }],
    [403, '今日额度已用完', 'quota', { hard: true, scope: 'account' }],
    [429, 'Rate limit reached: 60 requests per minute', 'rate', { hard: false, retryable: true }],
    [429, '请求过于频繁，请稍后再试', 'rate', { hard: false }],
    [429, 'Too Many Requests', 'rate', { hard: false }],
    [429, '', 'rate', { hard: false }],
    [404, 'Model gpt-x not found', 'model_unavailable', { scope: 'model', hard: true, restMs: MODEL_UNAVAILABLE_REST_MS }],
    [404, '不支持该模型', 'model_unavailable', { scope: 'model', hard: true }],
    [400, 'The model `gpt-9` does not exist', 'model_unavailable', { scope: 'model', model: 'gpt-9' }],
    [400, '模型不存在', 'model_unavailable', { scope: 'model' }],
    [400, "This model's maximum context length is 8192 tokens", 'overflow', { retryable: false, hard: false }],
    [413, 'prompt is too long: 250000 tokens > 200000 maximum', 'overflow', { retryable: false }],
    [422, '输入上下文超出模型最大长度', 'overflow', { retryable: false }],
    [400, 'messages: field required', 'invalid_request', { retryable: false }],
    [422, '参数错误：temperature 超出范围', 'invalid_request', { retryable: false }],
    [503, 'node overloaded', 'server', { retryable: true, hard: false }],
    [500, '服务器内部错误', 'server', { retryable: true }],
    [408, 'Request Timeout', 'server', { retryable: true }],
    [499, 'Client cancelled the request', 'cancelled', { retryable: false }],
  ]
  for (const [status, error, kind, expected] of rows) {
    const info = classify(status, error)
    assert.equal(info.kind, kind, `${status} ${error}`)
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(info[key as keyof typeof info], value, `${status} ${error}: ${key}`)
  }
  assert.equal(classifyFailure({ status: 504, errorCode: UPSTREAM_TIMEOUT, error: 'No output within 60s' }).kind, 'transport')
  assert.equal(classifyFailure({ status: 502, errorCode: UPSTREAM_UNREACHABLE, error: 'connect ECONNREFUSED 连接被拒绝' }).kind, 'transport')
  assert.deepEqual(classifyFailure({ status: 502, errorCode: UPSTREAM_EMPTY, error: '空回答' }), { kind: 'empty', scope: 'account', retryable: true, hard: false })
  assert.equal(classifyFailure({ error: 'socket hang up' }).kind, 'other')
  assert.equal(classifyFailure({ error: 'socket hang up' }).retryable, true)
  assert.equal(classifyFailure({ status: 403, error: 'Forbidden' }).retryable, true)
  assert.equal(classifyFailure({ status: 409, error: 'Conflict' }).retryable, false)
})

test('a 5xx mentioning a limit is the server\'s load, not the plan\'s quota', () => {
  assert.equal(classify(500, '当前模型负载已经达到上限，请稍后重试').kind, 'server')
  assert.equal(classify(503, 'insufficient balance').kind, 'server')
})

test('rate limits that read as both use the long-lived words to decide', () => {
  assert.equal(classify(429, 'Rate limit exceeded: 10000 tokens per minute (TPM)').kind, 'rate')
  assert.equal(classify(429, 'Rate limit reached for requests per day').kind, 'quota')
  assert.equal(classify(429, '请求频率超过每日额度').kind, 'quota')
})

const CLINE = 'Daily free limit reached on model deepseek/deepseek-v4-flash. Try again in 23h 59m'
const DAY = (23 * 60 + 59) * 60_000

test('content moderation is the prompt\'s failure: returned as is, no retry, no rest', () => {
  const blocked: Array<[number | undefined, string]> = [
    [400, 'Content Exists Risk'],
    [400, '{"error":{"message":"Content Exists Risk","type":"invalid_request_error"}}'],
    [400, 'The response was filtered due to the prompt triggering content_filter'],
    [400, 'Output blocked by content filter'],
    [403, 'Your request was rejected as a result of our safety system'],
    [400, 'This request may violate our usage policies (moderation)'],
    [422, 'Inappropriate content detected'],
    [400, 'Input contains sensitive words'],
    [400, '输入内容包含敏感词'],
    [400, '您的问题涉及违规内容，无法回答'],
    [403, '内容安全检查未通过'],
    [400, '输入内容不安全，请修改后重试'],
    [undefined, 'Content Exists Risk'],
  ]
  for (const [status, error] of blocked) {
    const info = classify(status, error)
    assert.deepEqual(info, { kind: 'invalid_request', scope: 'account', retryable: false, hard: false }, `${status} ${error}`)
    assert.equal(sameAccountRetryable(info, status), false, error)
  }
  // The same block surfacing as a stream error event, with the status inside the envelope.
  const streamed = classifyFailure({ status: 502, errorCode: UPSTREAM_STREAM_ERROR, error: '{"error":{"message":"Content Exists Risk","code":400}}' }, NOW)
  assert.equal(streamed.kind, 'invalid_request')
  assert.equal(streamed.retryable, false)
  // "risk" alone no longer reads as a restricted account.
  assert.equal(classify(400, 'risk').kind, 'invalid_request')
  assert.equal(classify(403, 'High risk request').retryable, true, 'a bare 403 stays switchable, but it does not rest hard')
  assert.equal(classify(403, 'High risk request').hard, false)
})

test('restricted means the account, in English and Chinese', () => {
  for (const error of ['Your account has been suspended', 'This account was banned for abuse', 'User is banned',
    'Your organization has been disabled', 'We detected unusual activity on your account', 'Account suspended due to policy violation',
    '账号异常，请联系客服', '账户已被封禁', '您的账号存在违规行为已被封禁', '触发风控，请稍后再试', '该用户已被封号']) {
    const info = classify(403, error)
    assert.equal(info.kind, 'restricted', error)
    assert.equal(info.hard, true, error)
    assert.equal(info.restMs, RESTRICTED_REST_MS, error)
  }
})

test('a 429 that mentions credits is a quota or a rate, unless the balance is clearly gone', () => {
  const openRouter = 'Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day'
  for (const error of [openRouter, JSON.stringify({ error: { message: openRouter, code: 429 } })]) {
    const info = classify(429, error)
    assert.equal(info.kind, 'quota', error)
    assert.equal(info.scope, 'account')
    assert.equal(info.hard, true)
    assert.equal(info.restMs, QUOTA_REST_MS)
  }
  assert.equal(classify(429, openRouter, { retryAfterMs: 3_600_000 }).resetAt, NOW + 3_600_000)
  assert.equal(classify(429, 'Rate limit exceeded: free-models-per-min. Add credits for more').kind, 'rate')
  assert.equal(classify(429, 'Too many requests. Buy credits to raise your limit').kind, 'rate')
  assert.equal(classify(429, 'billing period request limit').kind, 'rate')
  assert.equal(classify(429, '请求过于频繁，每日额度剩余 10 次').kind, 'quota')
  // Strong balance wording still means credit on a 429; 402 always does.
  for (const error of ['Insufficient credits', 'insufficient_balance', 'Payment required', '账户余额不足', '已欠费', '请充值后重试']) {
    assert.equal(classify(429, error).kind, 'credit', error)
  }
  assert.equal(classify(402, 'Add 10 credits').kind, 'credit')
  assert.equal(classify(402, '').kind, 'credit')
})

test('Cline daily free limit rests only that model until the named reset (plain and nested-escaped)', () => {
  const bodies = [
    CLINE,
    `Error 429: ${CLINE}`,
    JSON.stringify({ error: { message: CLINE } }),
    `{"error":{"message":"usage limit reached: {\\"success\\":false,\\"error\\":\\"${CLINE}\\"}","type":"cline_error","code":429}}`,
    // Wrapped once more, as a relay that stringifies the envelope again would hand it on.
    JSON.stringify({ error: { message: `{"error":{"message":"usage limit reached: {\\"success\\":false,\\"error\\":\\"${CLINE}\\"}","type":"cline_error","code":429}}` } }),
  ]
  for (const body of bodies) {
    const info = classify(429, body)
    assert.equal(info.kind, 'quota', body)
    assert.equal(info.scope, 'model', body)
    assert.equal(info.model, 'deepseek/deepseek-v4-flash', body)
    assert.equal(info.hard, true)
    assert.equal(info.retryable, true)
    assert.equal(info.resetAt, NOW + DAY, body)
    assert.equal(info.restMs, DAY)
  }
  // The same failure surfacing as a stream error event: the status comes from the envelope.
  const nested = `usage limit reached: {"success":false,"error":"${CLINE}"}","type":"cline_error","code":429`
  const fromStream = classifyFailure({ status: 502, errorCode: UPSTREAM_STREAM_ERROR, error: nested }, NOW)
  assert.equal(fromStream.kind, 'quota')
  assert.equal(fromStream.scope, 'model')
})

test('reset times: relative English and Chinese, ISO timestamps, Retry-After, the 8 day cap', () => {
  assert.equal(parseResetAt('Try again in 23h 59m', undefined, NOW), NOW + DAY)
  assert.equal(parseResetAt('quota exceeded, retry in 3600 seconds', undefined, NOW), NOW + 3_600_000)
  assert.equal(parseResetAt('limit resets in 1h30m', undefined, NOW), NOW + 90 * 60_000)
  assert.equal(parseResetAt('Usage limit; resets at 2026-10-31T00:00:00Z.', undefined, NOW), Date.parse('2026-10-31T00:00:00Z'))
  assert.equal(parseResetAt('您的额度将于 2026-10-30 18:00:00 UTC 重置', undefined, NOW), Date.parse('2026-10-30T18:00:00Z'))
  assert.equal(parseResetAt('请在 30 分钟后重试', undefined, NOW), NOW + 30 * 60_000)
  assert.equal(parseResetAt('额度已用完，请 2 小时 15 分钟后再试', undefined, NOW), NOW + 135 * 60_000)
  assert.equal(parseResetAt('quota exhausted', 5000, NOW), NOW + 5000)
  assert.equal(parseResetAt('resets at 2020-01-01T00:00:00Z', undefined, NOW), undefined)
  assert.equal(parseResetAt('quota exhausted', undefined, NOW), undefined)
  const far = classify(429, 'Weekly quota exhausted. Try again in 30 days')
  assert.equal(far.resetAt, NOW + QUOTA_MAX_REST_MS)
  assert.equal(classify(429, 'quota exhausted', { retryAfterMs: 120_000 }).resetAt, NOW + 120_000)
  assert.equal(classify(429, 'Too many requests', { retryAfterMs: 120_000 }).restMs, 120_000)
})

test('a 404 that does not say the model is gone is a soft, switchable failure', () => {
  // Web adapters answer 404 for a missing conversation or parent message; a wrong chatPath is a 404 too.
  for (const error of ['Not Found', 'conversation not found', '会话不存在', '']) {
    const info = classify(404, error)
    assert.deepEqual(info, { kind: 'other', scope: 'account', retryable: true, hard: false }, error)
    assert.equal(sameAccountRetryable(info, 404), false)
  }
})

test('without an HTTP status only unambiguous wording rests an account hard', () => {
  const noStatus = (error: string) => classifyFailure({ error }, NOW)
  const streamEvent = (error: string) => classifyFailure({ status: 502, errorCode: UPSTREAM_STREAM_ERROR, error }, NOW)
  for (const error of ['Internal error while computing credits usage', 'billing service unavailable', 'credit check failed, try again',
    'token expired during refresh of internal cache', 'authentication service timeout']) {
    for (const info of [noStatus(error), streamEvent(error)]) {
      assert.equal(info.hard, false, error)
      assert.equal(info.retryable, true, error)
    }
  }
  // Risk and suspension wording without a 4xx is not trusted either.
  assert.equal(noStatus('risk engine timeout').hard, false)
  for (const [error, kind] of [['Insufficient balance', 'credit'], ['insufficient_credits', 'credit'], ['Payment required', 'credit'],
    ['账户余额不足', 'credit'], ['已欠费，请充值', 'credit'], ['Invalid API key', 'auth'], ['Unauthorized', 'auth'], ['未授权访问', 'auth']]) {
    assert.equal(noStatus(error).kind, kind, error)
    assert.equal(streamEvent(error).kind, kind, error)
    assert.equal(noStatus(error).hard, true, error)
  }
  // With a 4xx the broader words still apply.
  assert.equal(classify(400, 'billing details required').kind, 'credit')
  assert.equal(classify(403, 'Token expired').kind, 'auth')
})

test('the first-output wait uses what is left of the request timeout, with a floor', () => {
  const start = 1_000_000
  assert.equal(firstOutputBudget(60_000, start, start), 60_000)
  assert.equal(firstOutputBudget(60_000, start, start + 20_000), 40_000)
  assert.equal(firstOutputBudget(60_000, start, start + 58_000), MIN_FIRST_OUTPUT_MS)
  assert.equal(firstOutputBudget(60_000, start, start + 120_000), MIN_FIRST_OUTPUT_MS)
  assert.equal(firstOutputBudget(60_000, start + 5, start), 60_000, 'a clock step backwards never extends the wait')
})

test('error text helpers', () => {
  assert.equal(statusFromErrorText('{"error":{"code":429}}'), 429)
  assert.equal(statusFromErrorText('Error 401: unauthorized'), 401)
  assert.equal(statusFromErrorText('nothing here'), undefined)
  assert.equal(overflowMessage('maximum context length exceeded'), 'prompt is too long: maximum context length exceeded')
  assert.equal(overflowMessage('Prompt is too long: 9 > 8'), 'Prompt is too long: 9 > 8')
  assert.equal(sameAccountRetryable(classify(429, 'Too many requests'), 429), true)
  assert.equal(sameAccountRetryable(classify(401, 'Unauthorized'), 401), false)
  assert.equal(sameAccountRetryable(classify(403, 'Forbidden'), 403), false)
  assert.equal(sameAccountRetryable(classifyFailure({ error: 'socket hang up' })), true)
})

const sse = (...events: unknown[]) => Readable.from(events.map(event => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`))

test('stream start buffering turns failures before the first output into failed results', async () => {
  const base = { success: true, status: 200, skipTransform: true }
  const ok = await bufferStreamStart({ ...base, stream: sse({ choices: [{ delta: { content: 'hi' } }] }, '[DONE]') }, 1000)
  assert.equal(ok.success, true)
  let text = ''
  for await (const chunk of ok.stream as AsyncIterable<Buffer>) text += chunk
  assert.match(text, /"hi"/)

  const errored = await bufferStreamStart({ ...base, stream: sse({ error: { message: 'Daily free limit reached on model m. Try again in 1h', code: 429 } }) }, 1000)
  assert.equal(errored.success, false)
  assert.equal(errored.status, 502)
  assert.equal(errored.errorCode, UPSTREAM_STREAM_ERROR)

  const empty = await bufferStreamStart({ ...base, stream: sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]') }, 1000)
  assert.equal(empty.errorCode, UPSTREAM_EMPTY)

  const broken = await bufferStreamStart({ ...base, stream: Readable.from([]) }, 1000)
  assert.equal(broken.errorCode, UPSTREAM_UNREACHABLE)

  const silent = new Readable({ read() {} })
  const timedOut = await bufferStreamStart({ ...base, stream: silent }, 1000)
  assert.equal(timedOut.status, 504)
  assert.equal(timedOut.errorCode, UPSTREAM_TIMEOUT)

  const controller = new AbortController()
  const pending = bufferStreamStart({ ...base, stream: new Readable({ read() {} }) }, 5000, controller.signal)
  controller.abort()
  assert.equal((await pending).status, 499)

  // Unconverted streams and failures pass through untouched.
  const raw = { success: true, status: 200, stream: Readable.from(['x']) }
  assert.equal(await bufferStreamStart(raw, 1000), raw)
  const failed = { success: false, status: 500, error: 'x' }
  assert.equal(await bufferStreamStart(failed, 1000), failed)
})
