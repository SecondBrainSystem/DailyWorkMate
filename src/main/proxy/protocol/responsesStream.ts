/**
 * Streaming converters between OpenAI Responses SSE and OpenAI Chat SSE.
 * Written in the style of ollamaProtocol.createClaudeToOpenAIStream: SSE text in, SSE text out.
 *
 * Event order of the encoder follows yetone/magpie (MIT): internal/gateway/responses.go
 * (responsesEncoder), simplified to the hub's single choice.
 */
import type { Transform } from 'node:stream'
import { jsonSseTransform } from '../jsonSseTransform.ts'
import {
  chatUsageToResponses,
  customToolInput,
  customToolSet,
  escapeControlChars,
  finishReasonToStatus,
  randomId,
  responseObject,
  responsesErrorMessage,
  responsesFinishReason,
  responsesUsageToChat,
  toolCallItem,
  isToolSearchCall,
  responsesToolName,
  type ResponsesEncodeOptions,
} from './responses.ts'

// ---------------------------------------------------------------------------
// Decoder: upstream Responses SSE → Chat SSE
// ---------------------------------------------------------------------------

interface StreamedCall {
  index: number
  sent: string
}

/**
 * Upstream Responses SSE → Chat completion chunks.
 * `response.failed` and `error` events become `{error:{message}}` chunks, which firstOutput.ts treats as errors.
 */
export function createResponsesToOpenAIStream(model: string): Transform {
  const completionId = randomId('chatcmpl-')
  const created = Math.floor(Date.now() / 1000)
  let calls = new Map<string, StreamedCall>()
  let lastCall: string | undefined
  let started = false
  let finished = false

  const chunk = (target: Transform, delta: Record<string, unknown>, reason: string | null = null, usage?: Record<string, unknown>) => {
    target.push(`data: ${JSON.stringify({
      id: completionId, object: 'chat.completion.chunk', created, model,
      choices: [{ index: 0, delta, finish_reason: reason }],
      ...(usage ? { usage } : {}),
    })}\n\n`)
  }
  const start = (target: Transform) => {
    if (started) return
    started = true
    chunk(target, { role: 'assistant', content: '' })
  }
  const end = (target: Transform) => {
    target.push('data: [DONE]\n\n')
    finished = true
    target.push(null)
  }
  const error = (target: Transform, data: unknown) => {
    const message = responsesErrorMessage(data) || 'Responses 上游流式请求失败 / Upstream Responses stream failed'
    const source: any = (data as any)?.response?.error || (data as any)?.error
    const code = source && typeof source === 'object' && typeof source.code === 'string' ? source.code : undefined
    target.push(`data: ${JSON.stringify({ error: { message, type: 'upstream_error', ...(code ? { code } : {}) } })}\n\n`)
    end(target)
  }
  const setCall = (key: string, call: StreamedCall) => {
    calls = new Map(calls).set(key, call)
  }
  /** Sends what the finished arguments add to the streamed deltas; sent text cannot be taken back. */
  const completeArgs = (target: Transform, key: string | undefined, full: unknown) => {
    const call = key ? calls.get(key) : undefined
    if (!call || typeof full !== 'string' || !full || full === call.sent) return
    if (!full.startsWith(call.sent)) return
    chunk(target, { tool_calls: [{ index: call.index, function: { arguments: full.slice(call.sent.length) } }] })
    setCall(key!, { ...call, sent: full })
  }

  return jsonSseTransform((target, data) => {
    if (finished || data === '[DONE]') return
    if (!data || typeof data !== 'object') return
    const type = data.type
    if (type === 'error' || type === 'response.failed' || (!type && data.error)) { error(target, data); return }
    switch (type) {
      case 'response.created':
      case 'response.in_progress':
        start(target)
        return
      case 'response.output_item.added': {
        start(target)
        const item = data.item || {}
        if (item.type !== 'function_call') return
        const key = item.id || item.call_id || `call-${calls.size}`
        const index = calls.size
        const initial = typeof item.arguments === 'string' ? item.arguments : ''
        setCall(key, { index, sent: initial })
        lastCall = key
        chunk(target, { tool_calls: [{ index, id: item.call_id || randomId('call_'), type: 'function', function: { name: item.name || '', arguments: initial } }] })
        return
      }
      case 'response.function_call_arguments.delta': {
        const key = data.item_id && calls.has(data.item_id) ? data.item_id : lastCall
        const call = key ? calls.get(key) : undefined
        if (!call || typeof data.delta !== 'string' || !data.delta) return
        chunk(target, { tool_calls: [{ index: call.index, function: { arguments: data.delta } }] })
        setCall(key!, { ...call, sent: call.sent + data.delta })
        return
      }
      case 'response.function_call_arguments.done':
        completeArgs(target, data.item_id && calls.has(data.item_id) ? data.item_id : lastCall, data.arguments)
        return
      case 'response.output_item.done':
        if (data.item?.type === 'function_call') {
          const key = data.item.id && calls.has(data.item.id) ? data.item.id : data.item.call_id && calls.has(data.item.call_id) ? data.item.call_id : lastCall
          completeArgs(target, key, data.item.arguments)
        }
        return
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        start(target)
        if (typeof data.delta === 'string' && data.delta) chunk(target, { content: data.delta })
        return
      case 'response.reasoning_summary_part.added':
        start(target)
        if (Number(data.summary_index) > 0) chunk(target, { reasoning_content: '\n\n' })
        return
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta':
        start(target)
        if (typeof data.delta === 'string' && data.delta) chunk(target, { reasoning_content: data.delta })
        return
      case 'response.completed':
      case 'response.incomplete': {
        const response = data.response || {}
        if (response.status === 'failed' || response.error) { error(target, data); return }
        start(target)
        chunk(target, {}, responsesFinishReason(response, calls.size > 0), responsesUsageToChat(response.usage))
        end(target)
        return
      }
      default:
        // content_part.*, *.done text events, web_search_call.*, keepalive in_progress: nothing to forward.
        return
    }
  }, () => {
    if (!finished) throw new Error('Responses 上游流在 response.completed 之前结束 / Responses stream ended before response.completed')
  })
}

// ---------------------------------------------------------------------------
// Encoder: Chat SSE → Responses SSE (for /v1/responses clients)
// ---------------------------------------------------------------------------

/**
 * Some OpenAI-compatible upstreams repeat the whole tool name in every delta, others send it
 * cumulatively or in pieces. Append only a piece that is genuinely new.
 */
export function mergeToolName(previous: string, piece: string): string {
  if (!previous) return piece
  if (!piece || piece === previous || previous.startsWith(piece)) return previous
  if (piece.startsWith(previous)) return piece
  return previous + piece
}

/**
 * Reads a custom tool's free-form input out of its call's arguments as they stream in:
 * the text of the `input` string of `{"input":"..."}` (or of a lone JSON string), unescaped,
 * a piece at a time. An escape cut off between pieces waits for the next piece. Arguments of
 * another shape stream nothing; the finished item still carries customToolInput's reading.
 * Adapted from yetone/magpie (MIT): internal/gateway/custom_tool.go (customStream)
 */
export function createCustomInputReader(): (piece: string) => string {
  let pending = ''
  let depth = 0
  let inString = false
  let escaped = false
  let key = ''
  let inKey = false
  let wantKey = false
  let lastKey = ''
  let valueIsInput = false
  let inInput = false
  let over = false

  const isHighSurrogate = (hex: string) => {
    const code = Number.parseInt(hex, 16)
    return code >= 0xd800 && code <= 0xdbff
  }
  /** Unescapes what can be read of the input string so far, up to its closing quote. */
  const take = (): string => {
    let n = 0
    let end = false
    while (n < pending.length) {
      const char = pending[n]
      if (char === '"') { end = true; break }
      if (char !== '\\') { n++; continue }
      if (n + 1 >= pending.length) break
      if (pending[n + 1] !== 'u') { n += 2; continue }
      if (n + 6 > pending.length) break
      if (!isHighSurrogate(pending.slice(n + 2, n + 6))) { n += 6; continue }
      if (n + 8 > pending.length) break
      if (pending[n + 6] !== '\\' || pending[n + 7] !== 'u') { n += 6; continue }
      if (n + 12 > pending.length) break
      n += 12
    }
    let text: string
    try {
      text = JSON.parse(`"${escapeControlChars(pending.slice(0, n))}"`)
    } catch {
      over = true // not a string JSON reads: the finished item says what the input is
      return ''
    }
    pending = end ? '' : pending.slice(n)
    if (end) over = true
    return text
  }

  return (piece: string): string => {
    if (over || !piece) return ''
    if (inInput) {
      pending += piece
      return take()
    }
    for (let i = 0; i < piece.length; i++) {
      const char = piece[i]
      if (inString) {
        if (inKey) key += char
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') {
          inString = false
          if (inKey) {
            inKey = false
            try { lastKey = JSON.parse(`"${key}`) } catch { lastKey = '' }
          }
        }
        continue
      }
      if (char === '"' && (depth === 0 || (depth === 1 && valueIsInput))) {
        inInput = true
        pending += piece.slice(i + 1)
        return take()
      }
      if (char === '"') {
        inString = true
        if (depth === 1 && wantKey) { inKey = true; key = ''; wantKey = false }
      } else if (char === '{' || char === '[') {
        depth++
        if (depth === 1 && char === '{') wantKey = true
      } else if (char === '}' || char === ']') {
        depth--
        if (depth <= 0) { over = true; return '' }
      } else if (char === ':' && depth === 1) {
        valueIsInput = lastKey === 'input'
      } else if (char === ',' && depth === 1) {
        wantKey = true
        valueIsInput = false
      } else if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
        // whitespace between tokens
      } else if (depth === 0) {
        over = true // not JSON: nothing to stream
        return ''
      } else if (depth === 1) {
        valueIsInput = false // the input is not a string
      }
    }
    return ''
  }
}

type OpenItem =
  | { kind: 'text'; id: string; index: number; text: string }
  | { kind: 'reasoning'; id: string; index: number; text: string }
  | {
      kind: 'tool'; id: string; index: number; text: string; toolIndex: number; callId: string; name: string
      /** Set for a call to one of the request's custom tools. */
      readInput?: (piece: string) => string
      /** Set for a call to the request's client tool search. */
      search?: true
    }

/**
 * Chat SSE → Responses SSE. Emits response.created / in_progress, one output item per
 * reasoning run, text run and tool call, then response.completed (or response.incomplete
 * when the output was cut by max tokens). Upstream errors become response.failed.
 * A call to one of `options.customTools` becomes a custom_tool_call item whose input streams as
 * response.custom_tool_call_input.delta / .done, as OpenAI streams it.
 */
export function createOpenAISseToResponsesStream(model: string, responseId: string, options: ResponsesEncodeOptions = {}): Transform {
  const customTools = customToolSet(options.customTools)
  const createdAt = Math.floor(Date.now() / 1000)
  let sequence = 0
  let output: Array<Record<string, unknown>> = []
  let open: OpenItem | undefined
  let closedTools = new Set<number>()
  let started = false
  let finished = false
  let finishReason = ''
  let usage: unknown

  const emit = (target: Transform, type: string, fields: Record<string, unknown>) => {
    target.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields, sequence_number: sequence++ })}\n\n`)
  }
  const snapshot = (status: string, extra: { usage?: Record<string, unknown>; incompleteDetails?: unknown; error?: unknown } = {}) =>
    responseObject({ id: responseId, model, createdAt, status, output, ...extra })
  const start = (target: Transform) => {
    if (started) return
    started = true
    emit(target, 'response.created', { response: snapshot('in_progress') })
    emit(target, 'response.in_progress', { response: snapshot('in_progress') })
  }
  const close = (target: Transform) => {
    if (!open) return
    const item = open
    const base = { item_id: item.id, output_index: item.index }
    let done: Record<string, unknown>
    if (item.kind === 'text') {
      const part = { type: 'output_text', text: item.text, annotations: [], logprobs: [] }
      emit(target, 'response.output_text.done', { ...base, content_index: 0, text: item.text, logprobs: [] })
      emit(target, 'response.content_part.done', { ...base, content_index: 0, part })
      done = { id: item.id, type: 'message', role: 'assistant', status: 'completed', content: [part] }
    } else if (item.kind === 'reasoning') {
      const part = { type: 'summary_text', text: item.text }
      emit(target, 'response.reasoning_summary_text.done', { ...base, summary_index: 0, text: item.text })
      emit(target, 'response.reasoning_summary_part.done', { ...base, summary_index: 0, part })
      done = { id: item.id, type: 'reasoning', status: 'completed', summary: [part] }
    } else {
      const args = item.text.trim() ? item.text : '{}'
      if (item.readInput) {
        emit(target, 'response.custom_tool_call_input.done', { ...base, input: customToolInput(args) })
      } else if (!item.search) {
        emit(target, 'response.function_call_arguments.done', { ...base, call_id: item.callId, ...responsesToolName(item.name, options.namespaces), arguments: args })
      }
      done = toolCallItem(item.id, item.callId, item.name, args, { custom: item.readInput ? new Set([item.name]) : new Set(), namespaces: options.namespaces, toolSearch: options.toolSearch })
      closedTools = new Set(closedTools).add(item.toolIndex)
    }
    emit(target, 'response.output_item.done', { output_index: item.index, item: done })
    output = [...output, done]
    open = undefined
  }
  const openText = (target: Transform) => {
    close(target)
    const item: OpenItem = { kind: 'text', id: randomId('msg_'), index: output.length, text: '' }
    open = item
    emit(target, 'response.output_item.added', { output_index: item.index, item: { id: item.id, type: 'message', role: 'assistant', status: 'in_progress', content: [] } })
    emit(target, 'response.content_part.added', { item_id: item.id, output_index: item.index, content_index: 0, part: { type: 'output_text', text: '', annotations: [], logprobs: [] } })
  }
  const openReasoning = (target: Transform) => {
    close(target)
    const item: OpenItem = { kind: 'reasoning', id: randomId('rs_'), index: output.length, text: '' }
    open = item
    emit(target, 'response.output_item.added', { output_index: item.index, item: { id: item.id, type: 'reasoning', status: 'in_progress', summary: [] } })
    emit(target, 'response.reasoning_summary_part.added', { item_id: item.id, output_index: item.index, summary_index: 0, part: { type: 'summary_text', text: '' } })
  }
  const openTool = (target: Transform, toolIndex: number, callId: string, name: string) => {
    close(target)
    // The kind is fixed by the name the call opens with: its item has been announced by then.
    const search = isToolSearchCall(name, options), custom = !search && customTools.has(name)
    const item: OpenItem = {
      kind: 'tool', id: randomId(search ? 'tsc_' : custom ? 'ctc_' : 'fc_'), index: output.length, text: '', toolIndex, callId, name,
      ...(custom ? { readInput: createCustomInputReader() } : {}), ...(search ? { search } : {}),
    }
    open = item
    emit(target, 'response.output_item.added', {
      output_index: item.index,
      // A search call's arguments are an object, sent whole when the call is done.
      item: search ? { id: item.id, type: 'tool_search_call', status: 'in_progress', call_id: callId, execution: 'client', arguments: {} }
        : custom
          ? { id: item.id, type: 'custom_tool_call', status: 'in_progress', call_id: callId, ...responsesToolName(name, options.namespaces), input: '' }
          : { id: item.id, type: 'function_call', status: 'in_progress', call_id: callId, ...responsesToolName(name, options.namespaces), arguments: '' },
    })
  }
  const failWith = (target: Transform, message: string, code = 'server_error') => {
    start(target)
    close(target)
    emit(target, 'response.failed', { response: snapshot('failed', { error: { code, message } }) })
    finished = true
    target.push(null)
  }
  const finish = (target: Transform) => {
    if (finished) return
    if (!finishReason) throw new Error('OpenAI 流在结束事件之前中断 / OpenAI stream ended before its finish event')
    start(target)
    close(target)
    const { status, incomplete_details } = finishReasonToStatus(finishReason)
    emit(target, status === 'completed' ? 'response.completed' : 'response.incomplete', {
      response: snapshot(status, { usage: chatUsageToResponses(usage), incompleteDetails: incomplete_details }),
    })
    finished = true
    target.push(null)
  }

  return jsonSseTransform((target, data) => {
    if (finished) return
    if (data === '[DONE]') { finishReason ||= 'stop'; finish(target); return }
    if (data?.error) {
      const message = responsesErrorMessage(data) || 'Upstream stream failed'
      failWith(target, message, typeof data.error?.code === 'string' ? data.error.code : 'server_error')
      return
    }
    start(target)
    if (data?.usage) usage = data.usage
    const choice = data?.choices?.[0]
    if (!choice) return
    const delta = choice.delta || {}
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      if (open?.kind !== 'reasoning') openReasoning(target)
      const item = open as Extract<OpenItem, { kind: 'reasoning' }>
      open = { ...item, text: item.text + delta.reasoning_content }
      emit(target, 'response.reasoning_summary_text.delta', { item_id: item.id, output_index: item.index, summary_index: 0, delta: delta.reasoning_content })
    }
    if (typeof delta.content === 'string' && delta.content) {
      if (open?.kind !== 'text') openText(target)
      const item = open as Extract<OpenItem, { kind: 'text' }>
      open = { ...item, text: item.text + delta.content }
      emit(target, 'response.output_text.delta', { item_id: item.id, output_index: item.index, content_index: 0, delta: delta.content, logprobs: [] })
    }
    for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const toolIndex = Number(call?.index) || 0
      if (closedTools.has(toolIndex)) {
        failWith(target, '上游交错发送了多个工具调用的参数，无法转换为 Responses 流。 / Upstream interleaved arguments of parallel tool calls, which cannot be converted to a Responses stream.')
        return
      }
      if (open?.kind !== 'tool' || open.toolIndex !== toolIndex) {
        openTool(target, toolIndex, call?.id || randomId('call_'), call?.function?.name || '')
      } else if (typeof call?.function?.name === 'string' && call.function.name) {
        open = { ...open, name: mergeToolName(open.name, call.function.name) }
      }
      const argsDelta = call?.function?.arguments
      if (typeof argsDelta === 'string' && argsDelta) {
        const item = open as Extract<OpenItem, { kind: 'tool' }>
        open = { ...item, text: item.text + argsDelta }
        if (item.readInput) {
          const input = item.readInput(argsDelta)
          if (input) emit(target, 'response.custom_tool_call_input.delta', { item_id: item.id, output_index: item.index, delta: input })
        } else if (!item.search) {
          emit(target, 'response.function_call_arguments.delta', { item_id: item.id, output_index: item.index, delta: argsDelta })
        }
      }
    }
    if (choice.finish_reason) finishReason = choice.finish_reason
  }, finish)
}
