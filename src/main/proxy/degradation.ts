/**
 * Learned degradation for the generic OpenAI path of API providers.
 *
 * An upstream that turns a request away because of an optional field it does not take ("Unsupported
 * parameter: 'seed'", pydantic's extra_forbidden, serde's "unknown field `seed`" …) is asked again
 * on the same key without that field, and the refusal is remembered (in memory, 24 hours) so later
 * requests to the same provider and model leave the field out from the start. A max_tokens cap is the
 * exception: it applies to the resend only and is never remembered (see isRememberable).
 *
 * Only the optional fields below are ever removed. A refusal of a field's value (rather than of the
 * field itself) is not taken for a refusal of the field, so a bad value still reaches the client.
 *
 * Adapted from yetone/magpie (MIT): internal/gateway/gateway.go (optionalFields, refusedOptional,
 * unsupportedOptionalField, unknownOptionalField, rejectedOptionalField, toolChoiceRefused, unforced),
 * reduced to the Chat Completions fields Chat2API forwards and extended with Chinese wording.
 */

export type Degradation =
  | { kind: 'drop_field'; field: string }
  | { kind: 'rename_field'; from: 'max_completion_tokens'; to: 'max_tokens' }
  | { kind: 'unforce_tool_choice' }
  | { kind: 'cap_max_tokens'; value: number }

/** Request fields a chat completion does without; the only ones a refusal may remove. */
export const OPTIONAL_FIELDS: readonly string[] = Object.freeze([
  'temperature', 'top_p', 'n', 'stop', 'presence_penalty', 'frequency_penalty', 'logit_bias', 'seed',
  'response_format', 'parallel_tool_calls', 'stream_options', 'user', 'web_search_options',
])

/** Resends on the same key after a refusal; they do not count against dispatch's retry budget. */
export const MAX_DEGRADATION_RETRIES = 2
/** A reply limit an upstream names below this is not trusted as the model's real limit. */
export const MIN_MAX_TOKENS_CAP = 1024
export const DEGRADATION_TTL_MS = 24 * 60 * 60_000
export const DEGRADATION_MAX_ENTRIES = 512

/** Error text longer than this is not searched (the upstream body is already bounded to 64 KiB). */
const MAX_TEXT = 32_768
const MAX_JSON_STARTS = 32
const MAX_JSON_DEPTH = 8

// An optional backslash (JSON inside a JSON string) and a quote of any kind.
const Q = String.raw`(?:\\?['"\x60‘’“”])`
const NOT_PART = String.raw`(?![\w.])`
/** Words after "Invalid parameter: X" that make it a complaint about X's value, not about X. */
const VALUE_WORDS = String.raw`(?!${Q}?\s*[:：=,]?\s*(?:must|should|value|range|out\s+of|expected|cannot|can't|has\s+to|is\s+(?:invalid|too|out|not\s+(?:a|an|in|valid|one))))`

const fieldPatterns = (field: string): RegExp[] => [
  // Azure / OpenAI: "Unrecognized request argument supplied: seed"
  String.raw`unrecognized\s+(?:request\s+)?(?:argument|parameter|field)s?(?:\s+supplied)?\s*[:：]?\s*${Q}?${field}${Q}?${NOT_PART}`,
  // OpenAI: "Unsupported parameter: 'seed' is not supported with this model."
  String.raw`unsupported\s+(?:parameter|field|property|argument)s?\s*[:：]?\s*${Q}?${field}${Q}?${NOT_PART}`,
  // serde: "unknown field `seed`"; Gemini names a nested field "at 'path'", which is not a top-level one.
  String.raw`unknown\s+(?:field|parameter|name|argument|property)\s*[:：]?\s*${Q}?${field}${Q}?${NOT_PART}(?!${Q}?\s*at\s+${Q}[^'"\x60\\\s])`,
  // "'seed' is not supported", "parameter seed is unsupported"
  String.raw`(?:^|[^\w])${Q}${field}${Q}\s+(?:is\s+)?(?:not\s+(?:yet\s+)?supported|unsupported)`,
  String.raw`(?:parameter|field|property|argument)\s+${Q}?${field}${Q}?\s+(?:is\s+)?(?:not\s+(?:yet\s+)?supported|unsupported)`,
  String.raw`^\s*${field}\s+is\s+(?:not\s+(?:yet\s+)?supported|unsupported)`,
  // pydantic extra_forbidden, as JSON or Python repr: type before loc, or loc before msg.
  String.raw`${Q}type${Q}\s*:\s*${Q}extra_forbidden${Q}\s*,\s*${Q}loc${Q}\s*:\s*[\[(]\s*(?:${Q}body${Q}\s*,\s*)?${Q}${field}${Q}\s*,?\s*[\])]`,
  String.raw`${Q}loc${Q}\s*:\s*[\[(]\s*(?:${Q}body${Q}\s*,\s*)?${Q}${field}${Q}\s*,?\s*[\])]\s*,\s*${Q}msg${Q}\s*:\s*${Q}Extra inputs are not permitted`,
  // pydantic v2 str(): "seed\n  Extra inputs are not permitted [type=extra_forbidden, …]"
  String.raw`(?:^|\n|\\n)[ \t]*(?:body[ \t]*\.[ \t]*)?${field}[ \t]*(?:\r?\n|\\n)[ \t]*Extra inputs are not permitted`,
  // Prose: "Extra inputs are not permitted: 'seed'" (never an input echo after it)
  String.raw`Extra inputs are not permitted(?:(?!input)[^\n{}\[\]]){0,40}?${Q}${field}${Q}`,
  // "Invalid parameter: seed" — but not "Invalid parameter: temperature must be …"
  String.raw`invalid\s+(?:request\s+)?(?:parameter|argument)s?\s*[:：]\s*${Q}?${field}${Q}?${NOT_PART}${VALUE_WORDS}`,
  // "不支持的参数：seed"、"参数 seed 不支持"
  String.raw`不支持(?:的)?(?:请求)?参数\s*[:：]?\s*${Q}?${field}${Q}?${NOT_PART}`,
  String.raw`参数\s*${Q}?${field}${Q}?\s*(?:暂不支持|不被支持|不支持)`,
].map(source => new RegExp(source, 'i'))

const FIELD_PATTERNS: ReadonlyMap<string, readonly RegExp[]> = new Map(
  [...OPTIONAL_FIELDS, 'max_completion_tokens'].map(field => [field, fieldPatterns(field)]),
)

const TOOL_CHOICE_REFUSED: readonly RegExp[] = [
  String.raw`tool_choice[\s\S]{0,80}?(?:not\s+(?:yet\s+)?supported|unsupported|only\W{1,3}(?:supports?\W+)?${Q}?auto\b)`,
  String.raw`(?:unsupported|unknown|unrecognized)\s+(?:request\s+)?(?:parameter|field|argument|property)s?(?:\s+supplied)?\s*[:：]?\s*${Q}?tool_choice`,
  String.raw`only\W{1,3}(?:supports?\W+)?${Q}?auto${Q}?\W+(?:is\s+|are\s+)?(?:supported\s+)?(?:for\s+|as\s+)?(?:the\s+)?${Q}?tool_choice`,
  String.raw`tool_choice[\s\S]{0,40}?(?:暂不支持|不支持|仅支持\s*${Q}?auto)`,
].map(source => new RegExp(source, 'i'))

/** "max_tokens must be less than or equal to 8192", "… exceeds 8192", "… at most 8192", "valid range … [1, 8192]". */
const MAX_TOKENS_LIMIT: readonly RegExp[] = [
  String.raw`max_(?:completion_)?tokens[\s\S]{0,120}?(?:less\s+than\s+or\s+equal\s+to|<=|≤|at\s+most|\[\s*\d+\s*,|不能超过|不得超过|最大值?为|上限为)\s*${Q}?\s*(\d+)`,
  String.raw`max_(?:completion_)?tokens[\s\S]{0,120}?exceeds?[^\d\n]{0,40}?(\d+)`,
].map(source => new RegExp(source, 'i'))

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const present = (body: Record<string, unknown>, field: string): boolean =>
  Object.prototype.hasOwnProperty.call(body, field) && body[field] !== undefined

/** Whether a tool_choice makes the model call a tool (required, Anthropic's any, or a named tool). */
function forcesTool(choice: unknown): boolean {
  return choice === 'required' || choice === 'any' || isRecord(choice)
}

function forcedToolName(choice: unknown): string | undefined {
  if (!isRecord(choice)) return undefined
  const fn = choice.function
  if (isRecord(fn) && typeof fn.name === 'string') return fn.name
  return typeof choice.name === 'string' ? choice.name : undefined
}

function toolName(tool: unknown): string | undefined {
  if (!isRecord(tool)) return undefined
  const fn = tool.function
  if (isRecord(fn) && typeof fn.name === 'string') return fn.name
  return typeof tool.name === 'string' ? tool.name : undefined
}

/** JSON values found in the text: the whole of it, or from one of its first brackets to its end. */
function embeddedJson(text: string): unknown[] {
  const found: unknown[] = []
  let tries = 0
  for (let index = 0; index < text.length && tries < MAX_JSON_STARTS; index += 1) {
    const char = text[index]
    if (char !== '{' && char !== '[') continue
    tries += 1
    try {
      found.push(JSON.parse(text.slice(index)))
      break
    } catch {
      // Not JSON from here (a status prefix such as "[400]", or a Python repr); the text patterns still apply.
    }
  }
  return found
}

function locNamesField(loc: unknown, field: string): boolean {
  if (!Array.isArray(loc)) return false
  return (loc.length === 1 && loc[0] === field) || (loc.length === 2 && loc[0] === 'body' && loc[1] === field)
}

/** A structured refusal of the field: pydantic's extra_forbidden at it, or OpenAI's unsupported_parameter naming it. */
function structuredRefusal(value: unknown, field: string, depth = 0): boolean {
  if (depth > MAX_JSON_DEPTH) return false
  if (Array.isArray(value)) return value.some(item => structuredRefusal(item, field, depth + 1))
  if (!isRecord(value)) return false
  if ((value.type === 'extra_forbidden' || value.msg === 'Extra inputs are not permitted') && locNamesField(value.loc, field)) return true
  if (value.code === 'unsupported_parameter' && value.param === field) return true
  return Object.values(value).some(item => typeof item === 'object' && item !== null && structuredRefusal(item, field, depth + 1))
}

function refusesField(text: string, json: readonly unknown[], field: string): boolean {
  if (json.some(value => structuredRefusal(value, field))) return true
  return (FIELD_PATTERNS.get(field) ?? []).some(pattern => pattern.test(text))
}

function currentMaxTokens(body: Record<string, unknown>): number | undefined {
  const values = [body.max_tokens, body.max_completion_tokens].filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
  return values.length ? Math.max(...values) : undefined
}

function namedLimit(text: string): number | undefined {
  for (const pattern of MAX_TOKENS_LIMIT) {
    const match = pattern.exec(text)
    if (!match) continue
    const value = Number(match[1])
    if (Number.isSafeInteger(value)) return value
  }
  return undefined
}

/**
 * The degradation a 400/422 refusal calls for, when it names one that would change the body sent.
 * Fields absent from the body are never named, so a degradation already applied is never found again.
 */
export function detectDegradation(status: number, message: string, body: Record<string, unknown>): Degradation | undefined {
  if (status !== 400 && status !== 422) return undefined
  if (typeof message !== 'string' || !message || !isRecord(body)) return undefined
  const text = message.length > MAX_TEXT ? message.slice(0, MAX_TEXT) : message
  const json = embeddedJson(text)

  if (present(body, 'max_completion_tokens') && refusesField(text, json, 'max_completion_tokens')) {
    return { kind: 'rename_field', from: 'max_completion_tokens', to: 'max_tokens' }
  }
  const field = OPTIONAL_FIELDS.find(name => present(body, name) && refusesField(text, json, name))
  if (field) return { kind: 'drop_field', field }

  if (forcesTool(body.tool_choice) && TOOL_CHOICE_REFUSED.some(pattern => pattern.test(text))) {
    return { kind: 'unforce_tool_choice' }
  }

  const limit = namedLimit(text)
  const current = currentMaxTokens(body)
  if (limit !== undefined && limit >= MIN_MAX_TOKENS_CAP && current !== undefined && limit < current) {
    return { kind: 'cap_max_tokens', value: limit }
  }
  return undefined
}

function applyOne(body: Record<string, unknown>, degradation: Degradation): Record<string, unknown> {
  switch (degradation.kind) {
    case 'drop_field': {
      if (!OPTIONAL_FIELDS.includes(degradation.field) || !(degradation.field in body)) return body
      const { [degradation.field]: _dropped, ...rest } = body
      return rest
    }
    case 'rename_field': {
      if (!('max_completion_tokens' in body)) return body
      const { max_completion_tokens: limit, ...rest } = body
      return { ...rest, max_tokens: rest.max_tokens ?? limit }
    }
    case 'unforce_tool_choice': {
      if (!forcesTool(body.tool_choice)) return body
      // A named tool stays the only one offered, so the model is still steered to it (magpie's unforced).
      const { tool_choice: choice, ...rest } = body
      const name = forcedToolName(choice)
      if (name && Array.isArray(rest.tools)) {
        const only = rest.tools.filter(tool => toolName(tool) === name)
        if (only.length > 0) return { ...rest, tools: only }
      }
      return rest
    }
    case 'cap_max_tokens': {
      const capped = (['max_tokens', 'max_completion_tokens'] as const)
        .filter(key => typeof body[key] === 'number' && (body[key] as number) > degradation.value)
      return capped.length ? { ...body, ...Object.fromEntries(capped.map(key => [key, degradation.value])) } : body
    }
    default:
      return body
  }
}

/** The body with the degradations applied, as a new object; the input is never changed. */
export function applyDegradations(body: Record<string, unknown>, list: readonly Degradation[]): Record<string, unknown> {
  return list.reduce<Record<string, unknown>>((current, degradation) => applyOne(current, degradation), { ...body })
}

export function isDegradation(value: unknown): value is Degradation {
  if (!isRecord(value)) return false
  switch (value.kind) {
    case 'drop_field': return typeof value.field === 'string' && OPTIONAL_FIELDS.includes(value.field)
    case 'rename_field': return value.from === 'max_completion_tokens' && value.to === 'max_tokens'
    case 'unforce_tool_choice': return true
    case 'cap_max_tokens': return Number.isSafeInteger(value.value) && (value.value as number) >= MIN_MAX_TOKENS_CAP
    default: return false
  }
}

/**
 * Whether a degradation outlives the request it was learned on. A reply limit an upstream names often
 * depends on that request (the context window minus its prompt), so a cap applies to the resend only;
 * remembering it would cut every later, shorter request's answer to the same length.
 */
export function isRememberable(degradation: Degradation): boolean {
  return degradation.kind !== 'cap_max_tokens'
}

/** One key per kind of change. */
function degradationKey(degradation: Degradation): string {
  switch (degradation.kind) {
    case 'drop_field': return `drop:${degradation.field}`
    case 'rename_field': return `rename:${degradation.from}`
    case 'unforce_tool_choice': return 'unforce_tool_choice'
    case 'cap_max_tokens': return 'cap_max_tokens'
  }
}

export function sameDegradation(a: Degradation, b: Degradation): boolean {
  return degradationKey(a) === degradationKey(b) && (a.kind !== 'cap_max_tokens' || (b.kind === 'cap_max_tokens' && a.value === b.value))
}

export function describeDegradation(degradation: Degradation): string {
  switch (degradation.kind) {
    case 'drop_field': return `without ${degradation.field}`
    case 'rename_field': return `${degradation.from} renamed to ${degradation.to}`
    case 'unforce_tool_choice': return 'without a forced tool_choice'
    case 'cap_max_tokens': return `max_tokens capped at ${degradation.value}`
  }
}

/**
 * The text a refusal is searched in: the client-facing message, and the upstream's error body as
 * JSON when it says more (a param/code pair, or a message object such as Mistral's detail list).
 */
export function refusalText(message: unknown, errorBody: unknown): string {
  const text = typeof message === 'string' ? message : safeJson(message)
  const raw = isRecord(errorBody) || Array.isArray(errorBody) ? safeJson(errorBody) : ''
  return raw && raw !== text ? `${text}\n${raw}` : text
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ''
  } catch (error) {
    console.warn('[Degradation] Could not serialize the upstream error for matching:', error instanceof Error ? error.message : error)
    return ''
  }
}

interface MemoryEntry {
  readonly providerId: string
  readonly model: string
  readonly degradation: Degradation
  readonly expiresAt: number
}

export interface DegradationMemoryOptions {
  now?: () => number
  ttlMs?: number
  maxEntries?: number
}

/**
 * What each provider's model refused, kept in memory only. An entry lasts DEGRADATION_TTL_MS from the
 * last time it was learned; past DEGRADATION_MAX_ENTRIES the oldest entries are forgotten first.
 */
export class DegradationMemory {
  // Replaced, never changed in place (AGENTS.md immutability). Insertion order is expiry order.
  private entries: ReadonlyMap<string, MemoryEntry> = new Map()
  private readonly now: () => number
  private readonly ttlMs: number
  private readonly maxEntries: number

  constructor(options: DegradationMemoryOptions = {}) {
    this.now = options.now ?? Date.now
    this.ttlMs = options.ttlMs ?? DEGRADATION_TTL_MS
    this.maxEntries = options.maxEntries ?? DEGRADATION_MAX_ENTRIES
  }

  remember(providerId: string, model: string, degradation: Degradation): void {
    if (typeof providerId !== 'string' || !providerId || typeof model !== 'string' || !model) {
      throw new TypeError('A degradation needs a provider id and a model')
    }
    if (!isDegradation(degradation)) throw new TypeError(`Not a degradation Chat2API applies: ${safeJson(degradation)}`)
    if (!isRememberable(degradation)) throw new TypeError('A max_tokens cap depends on the request and is not remembered')
    const now = this.now()
    this.prune(now)
    const key = `${providerId}\u0000${model}\u0000${degradationKey(degradation)}`
    const stored: Degradation = { ...degradation }
    // Re-learning moves the entry to the end, so the map stays ordered by expiry.
    const entry: MemoryEntry = Object.freeze({ providerId, model, degradation: Object.freeze(stored), expiresAt: now + this.ttlMs })
    const next: Array<[string, MemoryEntry]> = [...[...this.entries].filter(([existing]) => existing !== key), [key, entry]]
    // Past the limit the oldest entries (at the front) are forgotten first.
    this.entries = new Map(next.slice(Math.max(0, next.length - this.maxEntries)))
  }

  list(providerId: string, model: string): Degradation[] {
    this.prune(this.now())
    return [...this.entries.values()]
      .filter(entry => entry.providerId === providerId && entry.model === model)
      .map(entry => ({ ...entry.degradation }))
  }

  get size(): number {
    this.prune(this.now())
    return this.entries.size
  }

  private prune(now: number): void {
    // Entries are ordered by expiry: the expired ones are the leading run.
    const oldest = this.entries.values().next().value
    if (oldest === undefined || oldest.expiresAt > now) return
    const entries = [...this.entries]
    const firstLive = entries.findIndex(([, entry]) => entry.expiresAt > now)
    const expired = firstLive === -1 ? entries.length : firstLive
    if (expired > 0) this.entries = new Map(entries.slice(expired))
  }
}

export const degradationMemory = new DegradationMemory()
