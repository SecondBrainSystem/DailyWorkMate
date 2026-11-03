import { Transform } from 'stream'
import { StringDecoder } from 'string_decoder'

type UnknownRecord = Record<string, unknown>

/**
 * Token usage of one response, split by kind. `input` is the input that did NOT come from the
 * prompt cache (Anthropic's convention), so input + cacheRead + cacheWrite is the whole prompt.
 * `reasoning` is part of `output`, never added on top of it. `total` counts every token once.
 */
export interface TokenUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  total: number
}

const EMPTY_USAGE: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 }

/** Longest line or SSE event that is parsed as JSON; longer ones are read with the regex fallback. */
const MAX_LINE_CHARS = 1024 * 1024
/** End of an oversized line or event, and of the whole stream, kept for the regex fallback. */
const KEPT_TAIL_CHARS = 64 * 1024

/** Fields read from a usage object, as dotted paths for nested detail objects. */
const USAGE_FIELDS = [
  // OpenAI Chat (DeepSeek adds the prompt_cache_* pair; OpenRouter-style gateways add cache_write_tokens)
  'prompt_tokens', 'completion_tokens', 'total_tokens',
  'prompt_tokens_details.cached_tokens', 'prompt_tokens_details.cache_write_tokens', 'prompt_tokens_details.cache_creation_tokens',
  'completion_tokens_details.reasoning_tokens',
  'prompt_cache_hit_tokens', 'prompt_cache_miss_tokens',
  // Anthropic Messages, and OpenAI Responses (which also uses input_tokens, but with *_details)
  'input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens',
  'input_tokens_details.cached_tokens', 'output_tokens_details.reasoning_tokens',
  // Ollama
  'prompt_eval_count', 'eval_count',
  // Gemini usageMetadata and camelCase totals
  'promptTokenCount', 'candidatesTokenCount', 'cachedContentTokenCount', 'thoughtsTokenCount', 'totalTokenCount', 'totalTokens',
] as const

type UsageField = typeof USAGE_FIELDS[number]
type RawUsage = Partial<Record<UsageField, number>>

/** A top-level field whose presence marks an object as a usage report. */
const USAGE_MARKERS = new Set(USAGE_FIELDS.filter(field => !field.includes('.')))
/** Quick test before parsing a stream line: does it mention any usage field? */
const USAGE_LINE_PATTERN = new RegExp(`"(?:${[...USAGE_MARKERS].join('|')})"`)

function finiteTokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0
}

function readPath(record: UnknownRecord, path: string): unknown {
  let current: unknown = record
  for (const key of path.split('.')) {
    if (!current || typeof current !== 'object') return undefined
    current = (current as UnknownRecord)[key]
  }
  return current
}

function isUsageRecord(record: UnknownRecord): boolean {
  for (const key of Object.keys(record)) if (USAGE_MARKERS.has(key as UsageField)) return true
  return false
}

function rawFromRecord(record: UnknownRecord): RawUsage {
  const raw: RawUsage = {}
  for (const field of USAGE_FIELDS) {
    const value = readPath(record, field)
    // Keep a reported zero too: it tells which family the record belongs to.
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) raw[field] = finiteTokenCount(value)
  }
  return raw
}

/**
 * Field-wise maximum: streams repeat cumulative counts (OpenAI chunks, Anthropic message_delta)
 * or spread them over events (message_start carries input and cache, message_delta the output).
 */
function mergeRaw(left: RawUsage, right: RawUsage): RawUsage {
  const merged: RawUsage = { ...left }
  for (const field of Object.keys(right) as UsageField[]) {
    merged[field] = Math.max(merged[field] ?? 0, right[field] ?? 0)
  }
  return merged
}

/** Every usage object in a parsed document (not descending into one already found). */
function collectRaw(value: unknown, into: RawUsage[] = [], depth = 0): RawUsage[] {
  if (!value || typeof value !== 'object' || depth > 32) return into
  if (Array.isArray(value)) {
    for (const item of value) collectRaw(item, into, depth + 1)
    return into
  }
  const record = value as UnknownRecord
  if (isUsageRecord(record)) {
    into.push(rawFromRecord(record))
    return into
  }
  for (const nested of Object.values(record)) collectRaw(nested, into, depth + 1)
  return into
}

function rawFromDocument(value: unknown): RawUsage | undefined {
  const found = collectRaw(value)
  return found.length ? found.reduce(mergeRaw, {}) : undefined
}

const has = (raw: RawUsage, field: UsageField): boolean => raw[field] !== undefined
const get = (raw: RawUsage, field: UsageField): number => raw[field] ?? 0

/** One provider-neutral split of a (merged) usage report. */
function normalizeRaw(raw: RawUsage): TokenUsage {
  const cacheRead = Math.max(
    get(raw, 'prompt_tokens_details.cached_tokens'), get(raw, 'prompt_cache_hit_tokens'),
    get(raw, 'cache_read_input_tokens'), get(raw, 'input_tokens_details.cached_tokens'),
    get(raw, 'cachedContentTokenCount'),
  )
  const cacheWrite = Math.max(
    get(raw, 'cache_creation_input_tokens'),
    get(raw, 'prompt_tokens_details.cache_write_tokens'), get(raw, 'prompt_tokens_details.cache_creation_tokens'),
  )
  const reasoning = Math.max(
    get(raw, 'completion_tokens_details.reasoning_tokens'), get(raw, 'output_tokens_details.reasoning_tokens'),
    get(raw, 'thoughtsTokenCount'),
  )
  let input = 0
  let output = 0
  if (has(raw, 'prompt_tokens') || has(raw, 'completion_tokens') || has(raw, 'prompt_cache_miss_tokens')) {
    // OpenAI and DeepSeek: prompt_tokens already includes the cached part.
    const prompt = get(raw, 'prompt_tokens') || get(raw, 'prompt_cache_hit_tokens') + get(raw, 'prompt_cache_miss_tokens')
    input = has(raw, 'prompt_cache_miss_tokens') && !has(raw, 'prompt_tokens')
      ? get(raw, 'prompt_cache_miss_tokens')
      : Math.max(0, prompt - cacheRead - cacheWrite)
    output = get(raw, 'completion_tokens')
  } else if (has(raw, 'input_tokens') || has(raw, 'output_tokens') || has(raw, 'cache_read_input_tokens') || has(raw, 'cache_creation_input_tokens')) {
    // OpenAI Responses reports input_tokens with the cached part inside (input_tokens_details);
    // Anthropic reports it without, and the cache counts beside it.
    input = has(raw, 'input_tokens_details.cached_tokens')
      ? Math.max(0, get(raw, 'input_tokens') - get(raw, 'input_tokens_details.cached_tokens'))
      : get(raw, 'input_tokens')
    output = get(raw, 'output_tokens')
  } else if (has(raw, 'prompt_eval_count') || has(raw, 'eval_count')) {
    input = get(raw, 'prompt_eval_count')
    output = get(raw, 'eval_count')
  } else if (has(raw, 'promptTokenCount') || has(raw, 'candidatesTokenCount')) {
    // Gemini: the prompt count includes cached content; thoughts are counted beside the candidates.
    input = Math.max(0, get(raw, 'promptTokenCount') - cacheRead)
    output = get(raw, 'candidatesTokenCount') + get(raw, 'thoughtsTokenCount')
  }
  const explicitTotal = Math.max(get(raw, 'total_tokens'), get(raw, 'totalTokens'), get(raw, 'totalTokenCount'))
  const total = Math.max(input + cacheRead + cacheWrite + output, explicitTotal)
  return { input, output, cacheRead, cacheWrite, reasoning: Math.min(reasoning, output || reasoning), total }
}

/** Fallback for text that is not line-delimited JSON: the largest value of each top-level field. */
function rawFromRegex(text: string): RawUsage | undefined {
  const raw: RawUsage = {}
  let found = false
  for (const field of USAGE_MARKERS) {
    const expression = new RegExp(`"${field}"\\s*:\\s*(\\d+)`, 'g')
    for (const match of text.matchAll(expression)) {
      found = true
      raw[field] = Math.max(raw[field] ?? 0, Number(match[1]) || 0)
    }
  }
  return found ? raw : undefined
}

/** JSON data of an event or line, when it may carry usage; '[DONE]' and plain text are skipped. */
function rawFromData(data: string): RawUsage | undefined {
  const trimmed = data.trim()
  if (!trimmed || trimmed === '[DONE]' || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) return undefined
  if (!USAGE_LINE_PATTERN.test(trimmed)) return undefined
  try {
    return rawFromDocument(JSON.parse(trimmed))
  } catch {
    // Not complete JSON: the reader's regex fallback may still read it.
    return undefined
  }
}

/** The data of one SSE event: its data lines joined; if that is not JSON, each line on its own. */
function rawFromEventData(lines: readonly string[]): RawUsage | undefined {
  const joined = rawFromData(lines.join('\n'))
  if (joined || lines.length < 2) return joined
  let merged: RawUsage | undefined
  for (const line of lines) {
    const raw = rawFromData(line)
    if (raw) merged = mergeRaw(merged ?? {}, raw)
  }
  return merged
}

function stripDataField(line: string): string {
  const value = line.slice(5)
  return value.startsWith(' ') ? value.slice(1) : value
}

const withoutCR = (line: string): string => line.endsWith('\r') ? line.slice(0, -1) : line

/**
 * Incremental reader for SSE (data lines joined per event, as the SSE spec says), NDJSON and JSON
 * lines. A line or event longer than MAX_LINE_CHARS is not parsed: only its last KEPT_TAIL_CHARS
 * are kept and read with the regex fallback, so usage at its end survives. Lines end at "\n"
 * ("\r\n" too); a bare "\r" line ending is not recognised.
 */
class UsageReader {
  private merged: RawUsage | undefined
  private partial = ''
  private partialOversized = false
  private eventData: string[] = []
  private eventChars = 0
  private eventOversized = false
  private eventTail = ''
  private tail = ''

  feed(text: string): void {
    if (!text) return
    this.tail += text
    if (this.tail.length > KEPT_TAIL_CHARS * 2) this.tail = this.tail.slice(-KEPT_TAIL_CHARS)
    let start = 0
    let index = text.indexOf('\n')
    while (index !== -1) {
      this.appendPartial(text.slice(start, index))
      this.endLine()
      start = index + 1
      index = text.indexOf('\n', start)
    }
    this.appendPartial(text.slice(start))
  }

  /** End of input: the last line and event are complete. Returns everything parsed. */
  finish(): RawUsage | undefined {
    if (this.partial || this.partialOversized) this.endLine()
    this.dispatchEvent()
    return this.merged
  }

  /** Usage seen so far, including an unterminated line or event, without changing the reader. */
  peek(): RawUsage | undefined {
    let raw = this.merged
    const add = (found: RawUsage | undefined) => { if (found) raw = mergeRaw(raw ?? {}, found) }
    const line = withoutCR(this.partial)
    const dataLine = !this.partialOversized && line.startsWith('data:')
    if (this.partialOversized) add(rawFromRegex(line))
    if (this.eventOversized) add(rawFromRegex(this.eventTail))
    else {
      const pending = dataLine ? [...this.eventData, stripDataField(line)] : this.eventData
      if (pending.length) add(rawFromEventData(pending))
    }
    if (!this.partialOversized && !dataLine && line) add(rawFromData(line))
    return raw
  }

  /** The end of the text read so far, for the regex fallback when nothing parsed. */
  recentText(): string {
    return this.tail.slice(-KEPT_TAIL_CHARS)
  }

  private add(found: RawUsage | undefined): void {
    if (found) this.merged = mergeRaw(this.merged ?? {}, found)
  }

  private appendPartial(piece: string): void {
    if (!piece) return
    this.partial += piece
    // A line that is still parsed is never cut at its start; once oversized, only its end is kept.
    if (this.partial.length > (this.partialOversized ? KEPT_TAIL_CHARS * 2 : MAX_LINE_CHARS)) {
      this.partialOversized = true
      this.partial = this.partial.slice(-KEPT_TAIL_CHARS)
    }
  }

  private endLine(): void {
    const line = withoutCR(this.partial)
    const oversized = this.partialOversized
    this.partial = ''
    this.partialOversized = false
    if (oversized) {
      // Too long to parse. An oversized data line (its start is gone) joins the current event.
      if (this.eventData.length || this.eventOversized) this.addEventData(line, true)
      else this.add(rawFromRegex(line))
      return
    }
    if (line === '') { this.dispatchEvent(); return }
    if (line.startsWith('data:')) { this.addEventData(stripDataField(line), false); return }
    const trimmed = line.trim()
    // NDJSON / JSON lines; other SSE fields (event:, id:, comments) carry no usage.
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      this.dispatchEvent()
      this.add(rawFromData(trimmed))
    }
  }

  private addEventData(value: string, oversized: boolean): void {
    if (!oversized && !this.eventOversized && this.eventChars + value.length <= MAX_LINE_CHARS) {
      this.eventData = [...this.eventData, value]
      this.eventChars += value.length + 1
      return
    }
    const joined = this.eventOversized ? `${this.eventTail}\n${value}` : [...this.eventData, value].join('\n')
    this.eventOversized = true
    this.eventTail = joined.slice(-KEPT_TAIL_CHARS)
    this.eventData = []
    this.eventChars = 0
  }

  private dispatchEvent(): void {
    if (this.eventOversized) this.add(rawFromRegex(this.eventTail))
    else if (this.eventData.length) this.add(rawFromEventData(this.eventData))
    this.eventData = []
    this.eventChars = 0
    this.eventOversized = false
    this.eventTail = ''
  }
}

function rawFromText(payload: string): RawUsage | undefined {
  const trimmed = payload.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const whole = rawFromDocument(JSON.parse(trimmed))
      if (whole) return whole
    } catch {
      // Streaming responses contain several JSON documents: read them event by event below.
    }
  }
  const reader = new UsageReader()
  reader.feed(payload)
  return reader.finish() ?? rawFromRegex(payload)
}

/**
 * Token usage split from a response body: an object, a JSON string, an SSE or NDJSON stream
 * (Chat chunks, Anthropic message_start + message_delta, Responses events, Ollama lines).
 * All zeros when the body reports no usage.
 */
export function extractUsage(payload: unknown): TokenUsage {
  const raw = typeof payload === 'string' ? rawFromText(payload) : rawFromDocument(payload)
  return raw ? normalizeRaw(raw) : { ...EMPTY_USAGE }
}

/** The usage to store with a request log entry, or undefined when nothing was reported. */
export function usageForLog(usage: TokenUsage): TokenUsage | undefined {
  return usage.total > 0 ? usage : undefined
}

/** Total tokens of a response (compatibility wrapper around {@link extractUsage}). */
export function extractTokenCount(payload: unknown): number {
  return extractUsage(payload).total
}

/**
 * A pass-through stream that reads the usage reported anywhere in an SSE or NDJSON response.
 * `usage()` can be read at any time, including after a failed or cancelled stream; usage
 * spread over several events (Anthropic message_start + message_delta) is merged, and multi-line
 * SSE data is joined per event. When nothing parses (formatted JSON, a JSON array stream), the end
 * of the stream is read with the regex fallback. The relay decodes the same bytes again for its
 * log; sharing that work would need a change to responseStream.ts.
 */
export function createUsageTracker(): { stream: Transform; usage: () => TokenUsage } {
  const decoder = new StringDecoder('utf8')
  const reader = new UsageReader()
  const stream = new Transform({
    transform(chunk, _encoding, callback) {
      reader.feed(Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk))
      callback(null, chunk)
    },
    flush(callback) {
      reader.feed(decoder.end())
      reader.finish()
      callback()
    },
  })
  return {
    stream,
    usage: () => {
      const raw = reader.peek() ?? rawFromRegex(reader.recentText())
      return raw ? normalizeRaw(raw) : { ...EMPTY_USAGE }
    },
  }
}

/** Compatibility: a tracking stream that reports the total when the stream completes. */
export function createTokenUsageTrackingStream(onUsage: (tokens: number) => void): Transform {
  const tracker = createUsageTracker()
  // 'finish' follows flush and does not depend on the output being consumed.
  tracker.stream.once('finish', () => onUsage(tracker.usage().total))
  return tracker.stream
}
