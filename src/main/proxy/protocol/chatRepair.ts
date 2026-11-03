import { createHash } from 'node:crypto'
import type { ChatMessage } from '../types.ts'

/**
 * Tool-call pairing repair for Chat Completions requests.
 *
 * Agents sometimes send a history that a strict upstream turns away: a tool call with no id
 * (an upstream that streamed the call without one), a result with no `tool_call_id`, a call
 * whose result was never recorded (the agent was interrupted), a result for a call that is not
 * there, the same result twice, or results out of order. These functions mend that history.
 *
 * Both are pure and deterministic: the same request always gives the same output, byte for byte,
 * so the upstream's prompt cache keeps holding across turns. A history that needs no repair
 * (every request without tool messages among them) comes back as the very same array.
 *
 * Adapted from yetone/magpie (MIT): internal/gateway/chat_call_ids.go
 */

/** Content of the result inserted for a call that has none. */
export const MISSING_TOOL_RESULT = 'Error: no result was recorded for this tool call.'

type Loose = Record<string, unknown>

function isRecord(value: unknown): value is Loose {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** A call's id or a result's tool_call_id: '' for none, null, or anything but a string. */
function idOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** The tool calls of an assistant message, or undefined when it makes none. */
function callsOf(message: unknown): readonly unknown[] | undefined {
  if (!isRecord(message) || message.role !== 'assistant') return undefined
  const calls = message.tool_calls
  return Array.isArray(calls) && calls.length > 0 ? calls : undefined
}

function callIdOf(call: unknown): string {
  return isRecord(call) ? idOf(call.id) : ''
}

function isToolMessage(message: unknown): boolean {
  return isRecord(message) && message.role === 'tool'
}

/** End (exclusive) of the result region of the assistant message at `at`: the tool messages right after it. */
function resultRegionEnd(messages: readonly ChatMessage[], at: number): number {
  let end = at + 1
  while (end < messages.length && isToolMessage(messages[end])) end++
  return end
}

function argumentsText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  return JSON.stringify(value) ?? ''
}

/**
 * The id given to the `callIndex`-th call of the message at `messageIndex` that came without one:
 * the same for the same call at the same place on every request, never random.
 */
export function placedCallId(messageIndex: number, callIndex: number, name: string, args: string): string {
  const digest = createHash('sha256')
    .update(`${messageIndex}.${callIndex}\0${name}\0${args}`)
    .digest('hex')
  return `call_${digest.slice(0, 24)}`
}

function withPlacedId(call: unknown, messageIndex: number, callIndex: number): unknown {
  if (!isRecord(call) || idOf(call.id)) return call
  const fn = isRecord(call.function) ? call.function : {}
  const name = typeof fn.name === 'string' ? fn.name : ''
  return { ...call, id: placedCallId(messageIndex, callIndex, name, argumentsText(fn.arguments)) }
}

/**
 * Gives every assistant tool call without an id a deterministic one (see `placedCallId`), and
 * every tool result in that call's result region without a `tool_call_id` the id of the first
 * call of the turn no result has claimed yet, in the calls' order.
 */
export function ensureToolCallIds(messages: ChatMessage[]): ChatMessage[] {
  let output: ChatMessage[] | undefined
  const replace = (index: number, message: ChatMessage) => {
    output ??= [...messages]
    output[index] = message
  }
  for (let at = 0; at < messages.length; at++) {
    const calls = callsOf(messages[at])
    if (!calls) continue
    const named = calls.map((call, index) => withPlacedId(call, at, index))
    if (named.some((call, index) => call !== calls[index])) {
      replace(at, { ...messages[at], tool_calls: named as ChatMessage['tool_calls'] })
    }
    const end = resultRegionEnd(messages, at)
    const claimed = new Set(messages.slice(at + 1, end).map(result => idOf(result.tool_call_id)).filter(Boolean))
    const open = [...new Set(named.map(callIdOf).filter(id => id && !claimed.has(id)))]
    let next = 0
    for (let index = at + 1; index < end && next < open.length; index++) {
      if (idOf(messages[index].tool_call_id)) continue
      replace(index, { ...messages[index], tool_call_id: open[next++] })
    }
  }
  return output ?? messages
}

/** A result that answers no call of its turn, kept for the model as user text. */
function orphanToUserText(message: ChatMessage): ChatMessage {
  const id = idOf(message.tool_call_id)
  const label = id ? `[tool result ${id}]` : '[tool result]'
  const content = message.content
  if (typeof content === 'string') return { role: 'user', content: content ? `${label} ${content}` : label }
  if (Array.isArray(content)) return { role: 'user', content: [{ type: 'text', text: label }, ...content] }
  return { role: 'user', content: label }
}

/**
 * Makes every assistant message with tool calls be followed by exactly one result per call, in
 * the calls' order. The result region of such a message is the tool messages right after it, up
 * to the next message that is not a tool result. In it:
 * - a call with no result gets `{ role: 'tool', tool_call_id, content: MISSING_TOOL_RESULT }`;
 * - a result that answers no call of the turn becomes user text `[tool result <id>] …` after the results;
 * - a second result for the same call is dropped (the first is kept), as is a second call with the same id;
 * - results are put in the calls' order.
 * A tool message outside any result region also becomes user text. Calls without an id cannot
 * be paired and are left as they are; run `ensureToolCallIds` first.
 */
export function repairToolPairing(messages: ChatMessage[]): ChatMessage[] {
  const output: ChatMessage[] = []
  let at = 0
  while (at < messages.length) {
    const message = messages[at]
    const calls = callsOf(message)
    if (!calls) {
      output.push(isToolMessage(message) ? orphanToUserText(message) : message)
      at++
      continue
    }
    const callIds = new Set<string>()
    const kept = calls.filter(call => {
      const id = callIdOf(call)
      if (!id) return true
      if (callIds.has(id)) return false
      callIds.add(id)
      return true
    })
    output.push(kept.length === calls.length ? message : { ...message, tool_calls: kept as ChatMessage['tool_calls'] })
    const end = resultRegionEnd(messages, at)
    const results = new Map<string, ChatMessage>()
    const orphans: ChatMessage[] = []
    for (const result of messages.slice(at + 1, end)) {
      const id = idOf(result.tool_call_id)
      if (!callIds.has(id)) orphans.push(orphanToUserText(result))
      else if (!results.has(id)) results.set(id, result)
      // A later result for a call that already has one is dropped: the first one wins.
    }
    for (const call of kept) {
      const id = callIdOf(call)
      if (!id) continue
      output.push(results.get(id) ?? { role: 'tool', tool_call_id: id, content: MISSING_TOOL_RESULT })
    }
    output.push(...orphans)
    at = end
  }
  const unchanged = output.length === messages.length && output.every((message, index) => message === messages[index])
  return unchanged ? messages : output
}
