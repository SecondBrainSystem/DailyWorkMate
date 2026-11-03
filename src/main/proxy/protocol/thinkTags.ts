/**
 * Splits a leading thinking block out of a Chat Completions answer.
 *
 * Models served without a reasoning parser (and some APIs, e.g. MiniMax, Gemini's
 * OpenAI-compatible endpoint) write their thinking into the answer text as a leading
 * `<think>…</think>` or `<thought>…</thought>` block. When the text, after leading white space,
 * starts with such a tag, the block goes to `reasoning_content` and the rest stays the answer.
 *
 * - Only the one leading block is split; tags later in the answer are the model's words.
 * - Tags cut across stream chunks are recognised: text that may still become a tag is held back.
 * - Once the upstream sends real reasoning (`reasoning_content` or `reasoning`) before a block
 *   has opened, nothing is split: a `<think>` in the text is then the model's words. A block
 *   that is already open is still finished normally.
 * - A block with no closing tag (e.g. cut by max_tokens) is reasoning to the end.
 *
 * Adapted from yetone/magpie (MIT): internal/gateway/chat.go (chatDecoder.text, afterThought)
 */

const THOUGHT_TAGS: ReadonlyArray<readonly [open: string, close: string]> = [
  ['<think>', '</think>'],
  ['<thought>', '</thought>'],
]

/** White space a leading block may come after (a relay writing Windows line ends puts "\r\n" first). */
const LEAD_SPACE = /^[ \t\r\n]+/
/** Line breaks between a closed block and the answer are left out of the answer. */
const LEAD_BREAKS = /^[\r\n]+/
/** Leading white space held back while waiting for a tag; past this the answer is released as is. */
const MAX_HELD_LEAD = 4096

export interface ThinkTagParts {
  reasoning: string
  content: string
}

const NOTHING: ThinkTagParts = Object.freeze({ reasoning: '', content: '' })

type Loose = Record<string, unknown>

function isRecord(value: unknown): value is Loose {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function hasText(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0
}

/** How many characters at the end of `text` could be the beginning of `tag`. */
function partialTagSuffix(text: string, tag: string): number {
  for (let length = Math.min(tag.length - 1, text.length); length > 0; length--) {
    if (text.endsWith(tag.slice(0, length))) return length
  }
  return 0
}

/** The splitter for the answer text of one choice, fed piece by piece. */
export interface ThinkTagSplitter {
  /** Feeds the next piece of answer text; returns what can be sent now. */
  text(piece: string): ThinkTagParts
  /** The upstream sent its own reasoning: stop looking for a leading tag. Returns held text, now answer text. */
  reasoningSeen(): string
  /** Releases text held back while a tag might still be forming. */
  flush(): ThinkTagParts
  /** Whether a leading block was found. */
  readonly opened: boolean
}

export function createThinkTagSplitter(): ThinkTagSplitter {
  let mode: 'lead' | 'think' | 'past' = 'lead'
  let held = ''
  let close = ''
  let opened = false
  let trimBreaks = false

  const answer = (text: string): string => {
    if (!trimBreaks) return text
    const rest = text.replace(LEAD_BREAKS, '')
    if (rest) trimBreaks = false
    return rest
  }

  const inBlock = (text: string): ThinkTagParts => {
    const source = held + text
    held = ''
    const at = source.indexOf(close)
    if (at >= 0) {
      mode = 'past'
      trimBreaks = true
      return { reasoning: source.slice(0, at), content: answer(source.slice(at + close.length)) }
    }
    const keep = partialTagSuffix(source, close)
    held = source.slice(source.length - keep)
    return { reasoning: source.slice(0, source.length - keep), content: '' }
  }

  return {
    get opened() { return opened },
    text(piece) {
      if (!piece) return NOTHING
      if (mode === 'past') return { reasoning: '', content: answer(piece) }
      if (mode === 'think') return inBlock(piece)
      held += piece
      const lead = held.replace(LEAD_SPACE, '')
      if (!lead && held.length <= MAX_HELD_LEAD) return NOTHING
      if (lead && THOUGHT_TAGS.some(([open]) => lead.length < open.length && open.startsWith(lead))) return NOTHING
      const tag = lead ? THOUGHT_TAGS.find(([open]) => lead.startsWith(open)) : undefined
      if (!tag) {
        mode = 'past'
        const content = held
        held = ''
        return { reasoning: '', content }
      }
      mode = 'think'
      opened = true
      close = tag[1]
      held = ''
      return inBlock(lead.slice(tag[0].length))
    },
    reasoningSeen() {
      if (mode !== 'lead') return ''
      mode = 'past'
      const content = held
      held = ''
      return content
    },
    flush() {
      if (!held) return NOTHING
      const text = held
      held = ''
      if (mode === 'think') return { reasoning: text, content: '' }
      mode = 'past'
      return { reasoning: '', content: text }
    },
  }
}

/** Splits a whole answer; null when it does not start with a thinking block. */
export function splitLeadingThinkTag(text: string): ThinkTagParts | null {
  const splitter = createThinkTagSplitter()
  const first = splitter.text(text)
  const rest = splitter.flush()
  if (!splitter.opened) return null
  return { reasoning: first.reasoning + rest.reasoning, content: first.content + rest.content }
}

/**
 * Applies the split to a whole (non-streamed) Chat Completions body: each choice's
 * `message.content` that starts with a thinking block, unless the message already carries
 * reasoning. Returns the same body when nothing is split; never changes the argument.
 */
export function splitThinkTagsInCompletion(body: unknown): unknown {
  if (!isRecord(body) || !Array.isArray(body.choices)) return body
  let changed = false
  const choices = body.choices.map(choice => {
    if (!isRecord(choice) || !isRecord(choice.message)) return choice
    const message = choice.message
    if (typeof message.content !== 'string' || hasText(message.reasoning_content) || hasText(message.reasoning)) return choice
    const split = splitLeadingThinkTag(message.content)
    if (!split) return choice
    changed = true
    return {
      ...choice,
      message: { ...message, content: split.content, ...(split.reasoning ? { reasoning_content: split.reasoning } : {}) },
    }
  })
  return changed ? { ...body, choices } : body
}

/** The split applied to a Chat Completions stream, chunk by chunk, one splitter per choice. */
export interface ThinkTagStreamSplitter {
  /** Rewrites one parsed chunk; returns the same object when it changes nothing. */
  chunk(event: Loose): Loose
  /**
   * A chunk carrying text still held back when the stream ends without a finish_reason for its
   * choice (e.g. an error or a bare `[DONE]`), or null when nothing is held.
   */
  end(): Loose | null
}

function rewriteDelta(splitter: ThinkTagSplitter, delta: Loose | undefined, release: boolean): Loose | undefined {
  const source = delta ?? {}
  // Typed-part content is outside the streaming contract; it is passed on untouched.
  if (source.content !== undefined && source.content !== null && typeof source.content !== 'string') return delta
  const original = typeof source.content === 'string' ? source.content : ''
  let content = hasText(source.reasoning_content) || hasText(source.reasoning) ? splitter.reasoningSeen() : ''
  let reasoning = ''
  const parts = splitter.text(original)
  content += parts.content
  reasoning += parts.reasoning
  if (release) {
    const rest = splitter.flush()
    content += rest.content
    reasoning += rest.reasoning
  }
  if (content === original && !reasoning) return delta
  const next: Loose = { ...source }
  // A piece wholly held back or turned into reasoning leaves no content; an empty or null one stays.
  if (content) next.content = content
  else if (original) delete next.content
  if (reasoning) {
    next.reasoning_content = (typeof source.reasoning_content === 'string' ? source.reasoning_content : '') + reasoning
  }
  return next
}

export function createThinkTagStreamSplitter(): ThinkTagStreamSplitter {
  const splitters = new Map<number, ThinkTagSplitter>()
  let meta: Loose = { object: 'chat.completion.chunk' }
  const splitterFor = (index: number): ThinkTagSplitter => {
    const existing = splitters.get(index)
    if (existing) return existing
    const created = createThinkTagSplitter()
    splitters.set(index, created)
    return created
  }
  return {
    chunk(event) {
      if (!Array.isArray(event.choices)) return event
      meta = {
        ...(event.id !== undefined ? { id: event.id } : {}),
        object: 'chat.completion.chunk',
        ...(event.created !== undefined ? { created: event.created } : {}),
        ...(event.model !== undefined ? { model: event.model } : {}),
      }
      let changed = false
      const choices = event.choices.map((choice, position) => {
        if (!isRecord(choice)) return choice
        const index = typeof choice.index === 'number' ? choice.index : position
        const delta = isRecord(choice.delta) ? choice.delta : undefined
        // Text held back goes out before a tool call or the choice's end.
        const release = Boolean(choice.finish_reason) || (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0)
        const next = rewriteDelta(splitterFor(index), delta, release)
        if (next === delta) return choice
        changed = true
        return { ...choice, delta: next }
      })
      return changed ? { ...event, choices } : event
    },
    end() {
      const choices: Loose[] = []
      for (const [index, splitter] of splitters) {
        const rest = splitter.flush()
        if (!rest.content && !rest.reasoning) continue
        choices.push({
          index,
          delta: {
            ...(rest.content ? { content: rest.content } : {}),
            ...(rest.reasoning ? { reasoning_content: rest.reasoning } : {}),
          },
          finish_reason: null,
        })
      }
      return choices.length ? { ...meta, choices } : null
    },
  }
}
