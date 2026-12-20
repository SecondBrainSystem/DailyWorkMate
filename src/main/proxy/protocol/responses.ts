/**
 * OpenAI Responses API <-> OpenAI Chat Completions (the proxy's hub format).
 *
 * Pure functions only: every converter builds new objects and never mutates its input.
 * The proxy is stateless, so Responses features that point at server-side state
 * (`previous_response_id`, `conversation`, `item_reference`) are refused with 400.
 *
 * Event and field shapes follow the public Responses API; the mapping of finish
 * reasons and usage was cross-checked against yetone/magpie (MIT):
 * internal/gateway/responses.go
 */
import { ModelFeatureError } from '../modelFeatures.ts'
import { SEARCH_OFFERED, type ChatCompletionRequest, type ChatCompletionTool, type ChatCompletionToolChoice, type ChatMessage, type ChatMessageContent } from '../types.ts'

type JsonObject = Record<string, any>

const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh'])
const WEB_SEARCH_TOOLS = /^web_search(_preview)?(_\d{4}_\d{2}_\d{2})?$/

export function randomId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
}

function isObject(value: unknown): value is JsonObject {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function fail(zh: string, en: string, param: string): never {
  throw new ModelFeatureError(`${zh} / ${en}`, param)
}

// ---------------------------------------------------------------------------
// Custom (freeform) tools
// ---------------------------------------------------------------------------
// Codex offers some tools (apply_patch under GPT-5, ...) as `{type:'custom'}`: the call carries
// free text, not JSON arguments. The hub only knows function tools, so a custom tool is offered
// as a function taking that text as its single `input` string, and the model's call to it goes
// back to the client as a `custom_tool_call`.
// Adapted from yetone/magpie (MIT): internal/gateway/responses.go (customSchema, customDescription, customInput)

/** Parameters a custom tool is offered with as a function. */
export const CUSTOM_TOOL_PARAMETERS: Readonly<Record<string, unknown>> = Object.freeze({
  type: 'object',
  properties: {
    input: { type: 'string', description: "The tool's free-form input, the whole of it, exactly as it is to be run." },
  },
  required: ['input'],
  additionalProperties: false,
})

/** A custom tool's description as a function's: its own, that the input is raw text, and its grammar if any. */
export function customToolDescription(tool: { description?: unknown; format?: unknown }): string {
  const own = typeof tool.description === 'string' ? tool.description.trim() : ''
  const parts = [
    ...(own ? [own] : []),
    "Put the tool's whole free-form input, as it is to be run, in the `input` string; it is passed on verbatim as raw text, so it is not itself JSON.",
  ]
  const format = isObject(tool.format) ? tool.format : undefined
  if (format?.type === 'grammar' && typeof format.definition === 'string' && format.definition.trim()) {
    const syntax = typeof format.syntax === 'string' && format.syntax.trim() ? format.syntax.trim() : 'the'
    parts.push(`The input follows this ${syntax} grammar:\n${format.definition.trim()}`)
  }
  return parts.join('\n\n')
}

/**
 * The free-form input of a model's call to a custom tool offered as a function: its `input`
 * string; a lone JSON string; otherwise the whole arguments text (invalid JSON or no `input`).
 */
export function customToolInput(args: unknown): string {
  if (typeof args !== 'string') return ''
  // Models often put raw newlines of a patch inside the JSON string; read them as escaped.
  for (const text of [args, escapeControlChars(args)]) {
    try {
      const parsed = JSON.parse(text)
      if (isObject(parsed) && typeof parsed.input === 'string') return parsed.input
      if (typeof parsed === 'string') return parsed
      return args
    } catch {
      // Not JSON (yet): try the repaired text, then hand over the arguments as written.
    }
  }
  return args
}

/** Escapes raw control characters, which JSON does not allow inside strings. */
export function escapeControlChars(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

// ---------------------------------------------------------------------------
// Declared tools
// ---------------------------------------------------------------------------

// Codex's recent models use "Responses lite": no `tools` field, the tools come as an `additional_tools` input item.
// Its client-side tool search (`{type:'tool_search', execution:'client'}`) finds further tools; Codex sends them back
// in a `tool_search_output` item, and they can be called from then on.
// Follows openai/codex (Apache-2.0): codex-rs/core/src/client.rs (additional_tools), codex-rs/core/src/tools/router.rs
// (a client tool_search_call) and codex-rs/protocol/src/models.rs (AdditionalTools, ToolSearchCall, ToolSearchOutput).

/** The name a client tool search is offered under, and the name its calls come back with. */
export const TOOL_SEARCH = 'tool_search'
const TOOL_SEARCH_PARAMETERS = Object.freeze({
  type: 'object',
  properties: { query: { type: 'string', description: 'Search query for deferred tools.' }, limit: { type: 'number', description: 'Maximum number of tools to return.' } },
  required: ['query'],
})
const isClientToolSearch = (tool: unknown) => isObject(tool) && tool.type === 'tool_search' && tool.execution === 'client'

/** A tool a request declares; `searched` when a tool search returned it (it may be returned more than once). */
interface DeclaredTool { tool: unknown; param: string; searched: boolean }
/** `tools`, then the tools of `additional_tools` and `tool_search_output` input items, in order. */
function declaredTools(body: unknown): DeclaredTool[] {
  if (!isObject(body)) return []
  const top: DeclaredTool[] = Array.isArray(body.tools) ? body.tools.map((tool: unknown, index: number) => ({ tool, param: `tools[${index}]`, searched: false })) : []
  const input: unknown[] = Array.isArray(body.input) ? body.input : []
  return [...top, ...input.flatMap((item, index) => isObject(item) && (item.type === 'additional_tools' || item.type === 'tool_search_output') && Array.isArray(item.tools)
    ? item.tools.map((tool: unknown, inner: number) => ({ tool, param: `input[${index}].tools[${inner}]`, searched: item.type === 'tool_search_output' }))
    : [])]
}

/** Names of the custom tools a Responses request offers, nested ones by their flat name (empty for anything else). */
export function responsesCustomToolNames(body: unknown): Set<string> {
  const named = (tool: unknown): tool is JsonObject & { name: string } => isObject(tool) && typeof tool.name === 'string' && tool.name !== ''
  return new Set(declaredTools(body).flatMap(({ tool }) => !named(tool) ? []
    : tool.type === 'custom' ? [tool.name]
      : tool.type === 'namespace' && Array.isArray(tool.tools)
        ? tool.tools.filter((nested: unknown) => named(nested) && nested.type === 'custom').map((nested: { name: string }) => namespacedToolName(tool.name, nested.name)) : []))
}

/** Whether a Responses request offers Codex's client tool search: a call to it becomes a tool_search_call item. */
export function responsesToolSearch(body: unknown): boolean {
  return declaredTools(body).some(({ tool }) => isClientToolSearch(tool))
}

// ---------------------------------------------------------------------------
// Namespaced tools
// ---------------------------------------------------------------------------

// Codex groups some tools as `{type:'namespace', name, tools:[...]}` (its sub-agents, goals, questions for the user,
// MCP servers) and resolves a call to one of them by `namespace` + `name`. Chat upstreams know flat function names
// only: a nested tool is offered as `<namespace>__<name>` (or by its name alone when that already starts with the
// namespace, as Codex names MCP tools), and a call to it gets its namespace back.
// Follows openai/codex (Apache-2.0): codex-rs/protocol/src/models.rs (ResponseItem::FunctionCall.namespace) and
// codex-rs/core/src/tools/router.rs (build_tool_call: a call is resolved by namespace and name).

/** A tool inside a namespace, by the flat name the Chat upstream sees. */
export interface NamespacedTool { namespace: string; name: string }
/** Codex's default namespace: a call without a namespace goes there, so its tools keep their own names. */
const DEFAULT_NAMESPACE = 'functions'
export function namespacedToolName(namespace: string, name: string): string {
  return namespace === DEFAULT_NAMESPACE || name.startsWith(namespace) ? name : namespace + '__' + name
}
/** The tools inside namespaces that a Responses request offers, by flat name. */
export function responsesNamespacedTools(body: unknown): Map<string, NamespacedTool> {
  const found = new Map<string, NamespacedTool>()
  for (const { tool } of declaredTools(body)) {
    if (!isObject(tool) || tool.type !== 'namespace' || typeof tool.name !== 'string' || !tool.name || tool.name === DEFAULT_NAMESPACE || !Array.isArray(tool.tools)) continue
    for (const nested of tool.tools) {
      if (isObject(nested) && (nested.type === 'function' || nested.type === 'custom') && typeof nested.name === 'string' && nested.name) {
        found.set(namespacedToolName(tool.name, nested.name), { namespace: tool.name, name: nested.name })
      }
    }
  }
  return found
}
const NO_NAMESPACES: ReadonlyMap<string, NamespacedTool> = new Map()
/** A Responses item's tool name as the Chat upstream knows it. */
function flatToolName(raw: JsonObject): string {
  return typeof raw.namespace === 'string' && raw.namespace ? namespacedToolName(raw.namespace, raw.name) : raw.name
}

/** Normalizes the optional custom tool names an encoder is given. */
export function customToolSet(names: Iterable<string> | undefined): ReadonlySet<string> {
  return names instanceof Set ? names : new Set(names || [])
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

/** Responses usage → Chat usage (prompt_tokens includes cached tokens on both sides). */
export function responsesUsageToChat(usage: unknown): Record<string, unknown> {
  const u = isObject(usage) ? usage : {}
  const input = Number(u.input_tokens) || 0
  const output = Number(u.output_tokens) || 0
  const cached = Number(u.input_tokens_details?.cached_tokens) || 0
  const reasoning = Number(u.output_tokens_details?.reasoning_tokens) || 0
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: Number(u.total_tokens) || input + output,
    ...(cached ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    ...(reasoning ? { completion_tokens_details: { reasoning_tokens: reasoning } } : {}),
  }
}

/** Chat usage → Responses usage, always with both detail objects present. */
export function chatUsageToResponses(usage: unknown): Record<string, unknown> {
  const u = isObject(usage) ? usage : {}
  const input = Number(u.prompt_tokens) || 0
  const output = Number(u.completion_tokens) || 0
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: Number(u.total_tokens) || input + output,
    input_tokens_details: { cached_tokens: Number(u.prompt_tokens_details?.cached_tokens) || 0 },
    output_tokens_details: { reasoning_tokens: Number(u.completion_tokens_details?.reasoning_tokens) || 0 },
  }
}

/** Chat finish_reason → Responses status and incomplete_details. */
export function finishReasonToStatus(finishReason: string | null | undefined): { status: 'completed' | 'incomplete'; incomplete_details: { reason: string } | null } {
  if (finishReason === 'length') return { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }
  if (finishReason === 'content_filter') return { status: 'incomplete', incomplete_details: { reason: 'content_filter' } }
  return { status: 'completed', incomplete_details: null }
}

/** Finish reason of a finished Responses response object. */
export function responsesFinishReason(response: unknown, sawFunctionCall: boolean): 'tool_calls' | 'length' | 'content_filter' | 'stop' {
  const r = isObject(response) ? response : {}
  const reason = r.incomplete_details?.reason
  if (reason === 'max_output_tokens') return 'length'
  if (reason === 'content_filter') return 'content_filter'
  if (sawFunctionCall) return 'tool_calls'
  if (Array.isArray(r.output) && r.output.some((item: any) => item?.type === 'function_call')) return 'tool_calls'
  if (r.status === 'incomplete') return 'length'
  return 'stop'
}

/** The error message carried by a failed response or an `error` event, if any. */
export function responsesErrorMessage(data: unknown): string | undefined {
  if (!isObject(data)) return undefined
  const candidates = [data.response?.error, data.error]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate) return candidate
    if (isObject(candidate) && typeof candidate.message === 'string' && candidate.message) return candidate.message
  }
  if (typeof data.message === 'string' && data.message) return data.message
  return undefined
}

// ---------------------------------------------------------------------------
// Inbound: Responses request → Chat request
// ---------------------------------------------------------------------------

function textOf(part: JsonObject, param: string): string {
  if (typeof part.text !== 'string') fail('文本内容必须是字符串。', 'Text content must be a string.', param)
  return part.text
}

function imagePart(part: JsonObject, param: string): ChatMessageContent {
  const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url
  if (typeof url !== 'string' || !url) {
    fail('不支持 file_id 形式的图片，请使用 URL 或 data URL。', 'Unsupported input_image without image_url; send a URL or data URL instead of a file_id.', param)
  }
  const detail = part.detail === 'low' || part.detail === 'high' || part.detail === 'auto' ? part.detail : undefined
  return { type: 'image_url', image_url: { url, ...(detail ? { detail } : {}) } }
}

/** Converts a message item's content into Chat content parts. */
function contentParts(content: unknown, param: string): ChatMessageContent[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  if (content === null || content === undefined) return []
  if (!Array.isArray(content)) fail('消息内容必须是字符串或数组。', 'Message content must be a string or an array.', param)
  return content.map((part: unknown): ChatMessageContent => {
    if (!isObject(part)) fail('消息内容项必须是对象。', 'Message content parts must be objects.', param)
    switch (part.type) {
      case 'input_text':
      case 'output_text':
      case 'text':
        return { type: 'text', text: textOf(part, param) }
      case 'refusal':
        return { type: 'text', text: typeof part.refusal === 'string' ? part.refusal : '' }
      case 'input_image':
        return imagePart(part, param)
      default:
        return fail(`不支持的内容类型 ${String(part.type)}。`, `Unsupported content part type ${String(part.type)}.`, param)
    }
  })
}

function joinText(parts: ChatMessageContent[], param: string, separator = ''): string {
  if (parts.some(part => part.type !== 'text')) fail('该角色的消息不支持图片。', 'Images are only supported in user messages.', param)
  return parts.map(part => part.text || '').join(separator)
}

function userContent(parts: ChatMessageContent[]): ChatMessage['content'] {
  if (parts.length === 1 && parts[0].type === 'text') return parts[0].text || ''
  return parts
}

function toolOutput(output: unknown, param: string): string {
  if (typeof output === 'string') return output
  if (Array.isArray(output)) {
    return output.map((part: unknown) => {
      if (!isObject(part) || (part.type !== 'input_text' && part.type !== 'output_text' && part.type !== 'text')) {
        return fail('工具输出只支持文本。', 'Unsupported non-text function_call_output content; only text is supported.', param)
      }
      return textOf(part, param)
    }).join('')
  }
  if (output === undefined || output === null) return ''
  return JSON.stringify(output)
}

function summaryText(summary: unknown): string {
  if (!Array.isArray(summary)) return ''
  return summary
    .map((part: any) => (typeof part?.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n\n')
}

interface AssistantDraft {
  texts: string[]
  toolCalls: NonNullable<ChatMessage['tool_calls']>
  reasoning: string[]
}

const emptyDraft = (): AssistantDraft => ({ texts: [], toolCalls: [], reasoning: [] })

function draftMessage(draft: AssistantDraft): ChatMessage | undefined {
  if (!draft.texts.length && !draft.toolCalls.length) return undefined
  const content = draft.texts.join('')
  return {
    role: 'assistant',
    content: content || (draft.toolCalls.length ? null : ''),
    ...(draft.toolCalls.length ? { tool_calls: draft.toolCalls } : {}),
    ...(draft.reasoning.length ? { reasoning_content: draft.reasoning.join('\n\n') } : {}),
  }
}

/** A client tool search's result as tool text; the tools themselves are offered with the request's tools. */
function searchResult(tools: unknown): string {
  const names = (Array.isArray(tools) ? tools : []).flatMap((tool: unknown) => !isObject(tool) || typeof tool.name !== 'string' || !tool.name ? []
    : tool.type === 'namespace' && Array.isArray(tool.tools)
      ? tool.tools.flatMap((nested: unknown) => isObject(nested) && typeof nested.name === 'string' && nested.name ? [namespacedToolName(tool.name as string, nested.name)] : [])
      : [tool.name])
  return names.length ? 'These tools are now available: ' + names.join(', ') : 'No matching tools found.'
}

/** Converts Responses `input` items into Chat messages; consecutive assistant output is merged. */
function inputToMessages(input: unknown): ChatMessage[] {
  if (typeof input === 'string') return [{ role: 'user', content: input }]
  if (input === undefined || input === null) return []
  if (!Array.isArray(input)) fail('input 必须是字符串或数组。', 'input must be a string or an array.', 'input')

  const messages: ChatMessage[] = []
  let draft = emptyDraft()
  const flush = () => {
    const message = draftMessage(draft)
    if (message) messages.push(message)
    draft = emptyDraft()
  }

  input.forEach((raw: unknown, index: number) => {
    const param = `input[${index}]`
    if (!isObject(raw)) fail('input 中的每一项都必须是对象。', 'Every input item must be an object.', param)
    const type = raw.type ?? (raw.role ? 'message' : undefined)
    switch (type) {
      case 'message': {
        const role = raw.role
        const parts = contentParts(raw.content, param)
        if (role === 'assistant') {
          // Text after tool calls begins a new assistant turn.
          if (draft.toolCalls.length) flush()
          draft = { ...draft, texts: [...draft.texts, joinText(parts, param)] }
          return
        }
        flush()
        if (role === 'system' || role === 'developer') messages.push({ role: 'system', content: joinText(parts, param, '\n\n') })
        else if (role === 'user') messages.push({ role: 'user', content: userContent(parts) })
        else fail(`不支持的消息角色 ${String(role)}。`, `Unsupported message role ${String(role)}.`, param)
        return
      }
      case 'function_call': {
        if (typeof raw.name !== 'string' || !raw.name) fail('function_call 缺少 name。', 'function_call requires a name.', param)
        const callId = typeof raw.call_id === 'string' && raw.call_id ? raw.call_id : typeof raw.id === 'string' && raw.id ? raw.id : ''
        if (!callId) fail('function_call 缺少 call_id。', 'function_call requires a call_id.', param)
        const args = typeof raw.arguments === 'string' ? raw.arguments : raw.arguments === undefined ? '{}' : JSON.stringify(raw.arguments)
        draft = { ...draft, toolCalls: [...draft.toolCalls, { id: callId, type: 'function', function: { name: flatToolName(raw), arguments: args } }] }
        return
      }
      case 'custom_tool_call': {
        if (typeof raw.name !== 'string' || !raw.name) fail('custom_tool_call 缺少 name。', 'custom_tool_call requires a name.', param)
        const callId = typeof raw.call_id === 'string' && raw.call_id ? raw.call_id : typeof raw.id === 'string' && raw.id ? raw.id : ''
        if (!callId) fail('custom_tool_call 缺少 call_id。', 'custom_tool_call requires a call_id.', param)
        if (raw.input !== undefined && raw.input !== null && typeof raw.input !== 'string') {
          fail('custom_tool_call 的 input 必须是字符串。', 'custom_tool_call input must be a string.', param)
        }
        const args = JSON.stringify({ input: typeof raw.input === 'string' ? raw.input : '' })
        draft = { ...draft, toolCalls: [...draft.toolCalls, { id: callId, type: 'function', function: { name: flatToolName(raw), arguments: args } }] }
        return
      }
      case 'reasoning': {
        // Reasoning precedes the output it explains; after tool calls it starts the next turn.
        if (draft.toolCalls.length) flush()
        const text = summaryText(raw.summary) || summaryText(raw.content)
        // encrypted_content is opaque to every upstream except the one that wrote it; dropped.
        if (text) draft = { ...draft, reasoning: [...draft.reasoning, text] }
        return
      }
      case 'function_call_output':
      case 'custom_tool_call_output': {
        flush()
        if (typeof raw.call_id !== 'string' || !raw.call_id) fail(`${type} 缺少 call_id。`, `${type} requires a call_id.`, param)
        messages.push({ role: 'tool', tool_call_id: raw.call_id, content: toolOutput(raw.output, param) })
        return
      }
      case 'web_search_call':
        // A finished hosted search: its findings are already in the following message text.
        return
      case 'additional_tools':
        // Tool declarations (Responses lite), offered with the request's tools.
        return
      case 'tool_search_call': {
        // A hosted search has nothing to replay; a client one is a call of the tool_search function.
        if (raw.execution !== 'client') return
        if (typeof raw.call_id !== 'string' || !raw.call_id) fail('tool_search_call 缺少 call_id。', 'tool_search_call requires a call_id.', param)
        const args = typeof raw.arguments === 'string' ? raw.arguments : JSON.stringify(raw.arguments ?? {})
        draft = { ...draft, toolCalls: [...draft.toolCalls, { id: raw.call_id, type: 'function', function: { name: TOOL_SEARCH, arguments: args } }] }
        return
      }
      case 'tool_search_output': {
        if (raw.execution !== 'client') return
        flush()
        if (typeof raw.call_id !== 'string' || !raw.call_id) fail('tool_search_output 缺少 call_id。', 'tool_search_output requires a call_id.', param)
        messages.push({ role: 'tool', tool_call_id: raw.call_id, content: searchResult(raw.tools) })
        return
      }
      case 'item_reference':
        return fail(
          '不支持 item_reference：本代理不保存历史，请发送完整的对话内容。',
          'Unsupported item_reference: this proxy is stateless, send the full conversation history instead.',
          param,
        )
      default:
        return fail(`不支持的 input 项类型 ${String(type)}。`, `Unsupported input item type ${String(type)}.`, param)
    }
  })
  flush()
  return messages
}

function convertTools(body: JsonObject): { tools: ChatCompletionTool[]; webSearch: boolean } {
  if (body.tools !== undefined && body.tools !== null && !Array.isArray(body.tools)) fail('tools 必须是数组。', 'tools must be an array.', 'tools')
  const declared = declaredTools(body)
  let webSearch = false
  const converted: ChatCompletionTool[] = []
  /** A function or custom tool as a Chat function, under its flat name; `group` is the namespace it sits in. */
  const convert = (tool: JsonObject, param: string, searched: boolean, group?: { name: string; description?: unknown }) => {
    if (typeof tool.name !== 'string' || !tool.name) {
      tool.type === 'custom' ? fail('custom 工具缺少 name。', 'Custom tools require a name.', param) : fail('函数工具缺少 name。', 'Function tools require a name.', param)
    }
    const name = group ? namespacedToolName(group.name, tool.name) : tool.name
    // A search may return a tool again.
    if (searched && converted.some(known => known.function.name === name)) return
    const context = group && typeof group.description === 'string' && group.description ? group.description + '\n\n' : ''
    if (tool.type === 'custom') {
      converted.push({ type: 'function', function: { name, description: context + customToolDescription(tool), parameters: { ...CUSTOM_TOOL_PARAMETERS } } } as ChatCompletionTool)
      return
    }
    const description = typeof tool.description === 'string' ? context + tool.description : context.trim()
    converted.push({
      type: 'function',
      function: {
        name,
        ...(description ? { description } : {}),
        ...(isObject(tool.parameters) ? { parameters: tool.parameters } : {}),
        ...(typeof tool.strict === 'boolean' ? { strict: tool.strict } : {}),
      },
    } as ChatCompletionTool)
  }
  declared.forEach(({ tool, param, searched }) => {
    if (!isObject(tool)) fail('tools 中的每一项都必须是对象。', 'Every tool must be an object.', param)
    if (tool.type === 'function' || tool.type === 'custom') { convert(tool, param, searched); return }
    if (tool.type === 'namespace') {
      if (typeof tool.name !== 'string' || !tool.name) fail('namespace 工具缺少 name。', 'Namespace tools require a name.', param)
      if (!Array.isArray(tool.tools)) fail('namespace 工具缺少 tools。', 'Namespace tools require a tools list.', param)
      tool.tools.forEach((nested: unknown, inner: number) => {
        const nestedParam = `${param}.tools[${inner}]`
        if (!isObject(nested) || (nested.type !== 'function' && nested.type !== 'custom')) {
          fail('namespace 中不支持该工具，只支持 function 和 custom 工具。', 'Unsupported tool in a namespace; a namespace may only hold function and custom tools.', nestedParam)
        }
        convert(nested, nestedParam, searched, { name: tool.name, description: tool.description })
      })
      return
    }
    if (tool.type === 'tool_search') {
      // A hosted search runs over the deferred tools in `tools`, which are offered directly instead.
      if (!isClientToolSearch(tool)) return
      convert({ type: 'function', name: TOOL_SEARCH, description: tool.description, parameters: isObject(tool.parameters) ? tool.parameters : { ...TOOL_SEARCH_PARAMETERS } }, param, searched)
      return
    }
    if (typeof tool.type === 'string' && WEB_SEARCH_TOOLS.test(tool.type)) {
      webSearch = true
      return
    }
    fail(`不支持内置工具 ${String(tool.type)}，只支持 function、custom、namespace、tool_search 和 web_search。`, `Unsupported built-in tool ${String(tool.type)}; only function, custom, namespace, tool_search and web_search tools are supported.`, param)
  })
  // A call to a custom, namespaced or search tool is told apart from a function call by its name alone.
  const special = new Set([...responsesCustomToolNames(body), ...responsesNamespacedTools(body).keys(), ...(responsesToolSearch(body) ? [TOOL_SEARCH] : [])])
  const names = converted.map(tool => tool.function.name)
  const duplicate = names.find((name, index) => special.has(name) && names.indexOf(name) !== index)
  if (duplicate !== undefined) fail(`工具名 ${duplicate} 不能与其他工具重复。`, `Tool name ${duplicate} must not be shared with another tool.`, 'tools')
  return { tools: converted, webSearch }
}

function convertToolChoice(choice: unknown): ChatCompletionToolChoice | undefined {
  if (choice === undefined || choice === null) return undefined
  if (choice === 'auto' || choice === 'none' || choice === 'required') return choice
  if (isObject(choice) && (choice.type === 'function' || choice.type === 'custom') && typeof choice.name === 'string' && choice.name) {
    return { type: 'function', function: { name: flatToolName(choice) } }
  }
  if (isObject(choice) && typeof choice.type === 'string' && WEB_SEARCH_TOOLS.test(choice.type)) return 'auto'
  return fail('不支持该 tool_choice。', 'Unsupported tool_choice; use auto, none, required, {type:"function", name} or {type:"custom", name}.', 'tool_choice')
}

function convertTextFormat(text: unknown): ChatCompletionRequest['response_format'] | undefined {
  if (!isObject(text) || !isObject(text.format)) return undefined
  const format = text.format
  if (format.type === 'text') return undefined
  if (format.type === 'json_object') return { type: 'json_object' }
  if (format.type === 'json_schema') {
    if (typeof format.name !== 'string' || !format.name || !isObject(format.schema)) {
      fail('json_schema 格式需要 name 和 schema。', 'json_schema text.format requires a name and a schema.', 'text.format')
    }
    return {
      type: 'json_schema',
      json_schema: { name: format.name, schema: format.schema, ...(typeof format.strict === 'boolean' ? { strict: format.strict } : {}) },
    }
  }
  return fail(`不支持的 text.format 类型 ${String(format.type)}。`, `Unsupported text.format type ${String(format.type)}.`, 'text.format')
}

function optionalNumber(body: JsonObject, key: string): number | undefined {
  const value = body[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${key} 必须是数字。`, `${key} must be a number.`, key)
  return value
}

/** Responses request → Chat request. Unsupported features throw ModelFeatureError (400). */
export function responsesRequestToChat(body: unknown): ChatCompletionRequest {
  if (!isObject(body)) fail('请求体必须是 JSON 对象。', 'Request body must be a JSON object.', 'body')
  if (typeof body.model !== 'string' || !body.model.trim()) fail('缺少 model。', 'model is required.', 'model')
  if (body.previous_response_id !== undefined && body.previous_response_id !== null) {
    fail(
      '不支持 previous_response_id：本代理不保存历史，请发送完整的对话内容（例如 store=false）。',
      'Unsupported previous_response_id: this proxy is stateless, send the full conversation history instead (e.g. store=false).',
      'previous_response_id',
    )
  }
  if (body.conversation !== undefined && body.conversation !== null) {
    fail('不支持 conversation：本代理不保存历史，请发送完整的对话内容。', 'Unsupported conversation: this proxy is stateless, send the full conversation history instead.', 'conversation')
  }
  if (body.stream !== undefined && typeof body.stream !== 'boolean') fail('stream 必须是布尔值。', 'stream must be a boolean.', 'stream')
  if (body.parallel_tool_calls !== undefined && typeof body.parallel_tool_calls !== 'boolean') {
    fail('parallel_tool_calls 必须是布尔值。', 'parallel_tool_calls must be a boolean.', 'parallel_tool_calls')
  }
  if (body.instructions !== undefined && body.instructions !== null && typeof body.instructions !== 'string') {
    fail('instructions 必须是字符串。', 'instructions must be a string.', 'instructions')
  }

  const messages: ChatMessage[] = [
    ...(typeof body.instructions === 'string' && body.instructions ? [{ role: 'system' as const, content: body.instructions }] : []),
    ...inputToMessages(body.input),
  ]
  if (!messages.length) fail('input 不能为空。', 'input must not be empty.', 'input')

  const { tools, webSearch } = convertTools(body)
  const toolChoice = convertToolChoice(body.tool_choice)
  const responseFormat = convertTextFormat(body.text)

  let reasoningEffort: ChatCompletionRequest['reasoning_effort']
  if (body.reasoning !== undefined && body.reasoning !== null) {
    if (!isObject(body.reasoning)) fail('reasoning 必须是对象。', 'reasoning must be an object.', 'reasoning')
    const effort = body.reasoning.effort
    if (effort !== undefined && effort !== null) {
      if (typeof effort !== 'string' || !EFFORTS.has(effort)) fail(`不支持的 reasoning.effort ${String(effort)}。`, `Unsupported reasoning.effort ${String(effort)}.`, 'reasoning.effort')
      reasoningEffort = (effort === 'minimal' ? 'low' : effort) as ChatCompletionRequest['reasoning_effort']
    }
  }

  const temperature = optionalNumber(body, 'temperature')
  const topP = optionalNumber(body, 'top_p')
  const maxOutputTokens = optionalNumber(body, 'max_output_tokens')

  return {
    model: body.model,
    messages,
    ...(body.stream !== undefined ? { stream: body.stream } : {}),
    // Many upstreams report streamed usage only on request; response.completed always carries it.
    ...(body.stream === true ? { stream_options: { include_usage: true } } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { top_p: topP } : {}),
    ...(maxOutputTokens !== undefined ? { max_tokens: maxOutputTokens } : {}),
    ...(body.parallel_tool_calls !== undefined ? { parallel_tool_calls: body.parallel_tool_calls } : {}),
    ...(tools.length ? { tools } : {}),
    ...(toolChoice !== undefined && (tools.length || toolChoice === 'none') ? { tool_choice: toolChoice } : {}),
    ...(webSearch ? { web_search: true } : {}),
    // Offered, not required: only a tool_choice that names the search tool requires it.
    ...(webSearch && !(isObject(body.tool_choice) && typeof body.tool_choice.type === 'string' && WEB_SEARCH_TOOLS.test(body.tool_choice.type)) ? { [SEARCH_OFFERED]: true as const } : {}),
    ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
    ...(responseFormat ? { response_format: responseFormat } : {}),
    ...(typeof body.user === 'string' && body.user ? { user: body.user } : {}),
  }
}

// ---------------------------------------------------------------------------
// Outbound: Chat request → Responses request
// ---------------------------------------------------------------------------

function chatText(content: ChatMessage['content']): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(part => part.type === 'text').map(part => part.text || '').join('')
}

function chatUserParts(content: ChatMessage['content']): Array<Record<string, unknown>> {
  if (typeof content === 'string') return [{ type: 'input_text', text: content }]
  if (!Array.isArray(content)) return []
  return content.map(part => part.type === 'image_url'
    ? { type: 'input_image', image_url: part.image_url?.url || '', detail: part.image_url?.detail || 'auto' }
    : { type: 'input_text', text: part.text || '' })
}

function chatEffort(request: ChatCompletionRequest): string | undefined {
  const effort = request.reasoning_effort ?? request.reasoningEffort
  if (effort === undefined || effort === false) return undefined
  return effort === 'max' ? 'xhigh' : effort
}

/** Chat request → Responses request body for an upstream that only speaks Responses. */
export function chatRequestToResponses(request: ChatCompletionRequest, model: string): Record<string, unknown> {
  if (!request || !Array.isArray(request.messages) || !request.messages.length) {
    fail('messages 不能为空。', 'messages must not be empty.', 'messages')
  }
  if (request.n !== undefined && request.n !== 1) fail('Responses 上游只支持 n=1。', 'Responses upstreams support only n=1.', 'n')
  if (request.stop !== undefined && request.stop !== null && (Array.isArray(request.stop) ? request.stop.length : request.stop !== '')) {
    fail('Responses 上游不支持 stop 参数。', 'Unsupported stop sequences for a Responses upstream.', 'stop')
  }

  // Leading system messages become instructions; later ones stay in place as developer messages.
  let leading = 0
  while (leading < request.messages.length && request.messages[leading].role === 'system') leading++
  const instructions = request.messages.slice(0, leading).map(message => chatText(message.content)).filter(Boolean).join('\n\n')

  const input = request.messages.slice(leading).flatMap((message): Array<Record<string, unknown>> => {
    switch (message.role) {
      case 'system':
        return [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: chatText(message.content) }] }]
      case 'user':
        return [{ type: 'message', role: 'user', content: chatUserParts(message.content) }]
      case 'assistant': {
        // reasoning_content is dropped: a Responses upstream only accepts reasoning items it encrypted itself.
        const text = chatText(message.content)
        return [
          ...(text ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] : []),
          ...(message.tool_calls || []).map(call => ({
            type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments || '{}',
          })),
        ]
      }
      case 'tool':
        return [{ type: 'function_call_output', call_id: message.tool_call_id || '', output: chatText(message.content) }]
      default:
        return fail(`不支持的消息角色 ${String((message as any).role)}。`, `Unsupported message role ${String((message as any).role)}.`, 'messages')
    }
  })

  const tools: Array<Record<string, unknown>> = [
    ...(request.tools || []).map(tool => ({
      type: 'function',
      name: tool.function.name,
      ...(tool.function.description !== undefined ? { description: tool.function.description } : {}),
      parameters: tool.function.parameters || { type: 'object', properties: {} },
      ...(typeof (tool.function as any).strict === 'boolean' ? { strict: (tool.function as any).strict } : { strict: false }),
    })),
    ...(request.web_search ? [{ type: 'web_search' }] : []),
  ]

  const choice = request.tool_choice
  const toolChoice = choice === undefined ? undefined
    : typeof choice === 'string' ? choice
      : { type: 'function', name: choice.function.name }

  const format = request.response_format
  const textFormat = !format || format.type === 'text' ? undefined
    : format.type === 'json_object' ? { type: 'json_object' }
      : {
          type: 'json_schema',
          name: format.json_schema?.name || 'response',
          schema: format.json_schema?.schema || {},
          ...(typeof format.json_schema?.strict === 'boolean' ? { strict: format.json_schema.strict } : {}),
        }

  const effort = chatEffort(request)
  const maxTokens = request.max_completion_tokens ?? request.max_tokens

  return {
    model,
    ...(instructions ? { instructions } : {}),
    input,
    store: false,
    ...(request.stream !== undefined ? { stream: request.stream } : {}),
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.top_p !== undefined ? { top_p: request.top_p } : {}),
    ...(maxTokens !== undefined ? { max_output_tokens: maxTokens } : {}),
    ...(request.parallel_tool_calls !== undefined ? { parallel_tool_calls: request.parallel_tool_calls } : {}),
    ...(tools.length ? { tools } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    ...(effort ? { reasoning: { effort } } : {}),
    ...(textFormat ? { text: { format: textFormat } } : {}),
  }
}

// ---------------------------------------------------------------------------
// Non-streaming responses
// ---------------------------------------------------------------------------

/** Upstream Responses response → Chat completion. A failed response throws with its message. */
export function responsesResponseToChat(data: unknown, model: string): Record<string, unknown> {
  if (!isObject(data)) throw new Error('Responses 上游返回了无效的响应。 / Invalid response from Responses upstream.')
  if (data.status === 'failed' || data.error) {
    const message = responsesErrorMessage({ response: data }) || 'Responses upstream failed'
    throw new Error(`Responses 上游请求失败：${message} / Responses upstream failed: ${message}`)
  }
  const output: any[] = Array.isArray(data.output) ? data.output : []
  const texts: string[] = []
  const reasoning: string[] = []
  const toolCalls: Array<Record<string, unknown>> = []
  for (const item of output) {
    if (item?.type === 'message' && Array.isArray(item.content)) {
      texts.push(item.content.map((part: any) => part?.type === 'refusal' ? part.refusal || '' : typeof part?.text === 'string' ? part.text : '').join(''))
    } else if (item?.type === 'reasoning') {
      const text = summaryText(item.summary) || summaryText(item.content)
      if (text) reasoning.push(text)
    } else if (item?.type === 'function_call') {
      toolCalls.push({
        id: item.call_id || item.id || randomId('call_'),
        type: 'function',
        function: { name: item.name || '', arguments: typeof item.arguments === 'string' && item.arguments ? item.arguments : '{}' },
      })
    }
  }
  const text = texts.join('')
  return {
    id: typeof data.id === 'string' && data.id ? data.id.replace(/^resp_/, 'chatcmpl-') : randomId('chatcmpl-'),
    object: 'chat.completion',
    created: Number(data.created_at) || Math.floor(Date.now() / 1000),
    model: (typeof data.model === 'string' && data.model) || model,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: text || (toolCalls.length ? null : ''),
        ...(reasoning.length ? { reasoning_content: reasoning.join('\n\n') } : {}),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: responsesFinishReason(data, toolCalls.length > 0),
    }],
    usage: responsesUsageToChat(data.usage),
  }
}

/** Builds the Responses `response` object shared by the non-streaming and streaming encoders. */
export function responseObject(fields: {
  id: string
  model: string
  createdAt: number
  status: string
  output: unknown[]
  usage?: Record<string, unknown>
  incompleteDetails?: unknown
  error?: unknown
}): Record<string, unknown> {
  return {
    id: fields.id,
    object: 'response',
    created_at: fields.createdAt,
    status: fields.status,
    model: fields.model,
    output: fields.output,
    parallel_tool_calls: true,
    tool_choice: 'auto',
    tools: [],
    incomplete_details: fields.incompleteDetails ?? null,
    error: fields.error ?? null,
    ...(fields.usage ? { usage: fields.usage } : {}),
  }
}

/** Options of the Chat → Responses encoders. */
export interface ResponsesEncodeOptions {
  /** Names of the request's custom tools: calls to them become custom_tool_call items. */
  customTools?: Iterable<string>
  /** The request's tools inside namespaces, by flat name: calls to them get their name and namespace back. */
  namespaces?: ReadonlyMap<string, NamespacedTool>
  /** The request offers a client tool search: a call to it becomes a tool_search_call item. */
  toolSearch?: boolean
}

/** How the encoders tell a call's item type: the request's custom tools, namespaced tools and tool search. */
export interface EncodeTools { custom: ReadonlySet<string>; namespaces?: ReadonlyMap<string, NamespacedTool>; toolSearch?: boolean }

/** Whether a call is to the request's client tool search. */
export const isToolSearchCall = (name: string, tools: Pick<EncodeTools, 'toolSearch'>) => !!tools.toolSearch && name === TOOL_SEARCH

/** A tool search call's arguments as Codex reads them: an object (text that is not one becomes the query). */
function searchArguments(args: string): unknown {
  try {
    const parsed = JSON.parse(args)
    if (isObject(parsed)) return parsed
  } catch { /* not JSON: the text is the query */ }
  return { query: args }
}

/** A tool's name in a Responses output item: a tool inside a namespace by its own name and its namespace. */
export function responsesToolName(name: string, namespaces: ReadonlyMap<string, NamespacedTool> = NO_NAMESPACES): { name: string; namespace?: string } {
  const nested = namespaces.get(name)
  return nested ? { name: nested.name, namespace: nested.namespace } : { name }
}

/**
 * A finished Chat tool call as a Responses output item: tool_search_call for the client tool search, custom_tool_call
 * for a custom tool, else function_call.
 */
export function toolCallItem(id: string, callId: string, name: string, args: string, tools: EncodeTools): Record<string, unknown> {
  if (isToolSearchCall(name, tools)) return { id, type: 'tool_search_call', status: 'completed', call_id: callId, execution: 'client', arguments: searchArguments(args) }
  const named = responsesToolName(name, tools.namespaces)
  return tools.custom.has(name)
    ? { id, type: 'custom_tool_call', status: 'completed', call_id: callId, ...named, input: customToolInput(args) }
    : { id, type: 'function_call', status: 'completed', call_id: callId, ...named, arguments: args }
}

/** Chat completion → Responses response for a client that called /v1/responses. */
export function chatResponseToResponses(data: unknown, model: string, responseId: string, options: ResponsesEncodeOptions = {}): Record<string, unknown> {
  const customTools = customToolSet(options.customTools)
  const createdAt = Math.floor(Date.now() / 1000)
  if (!isObject(data)) {
    return responseObject({ id: responseId, model, createdAt, status: 'failed', output: [], error: { code: 'server_error', message: 'Invalid upstream response' } })
  }
  if (data.error) {
    const message = responsesErrorMessage(data) || 'Upstream request failed'
    return responseObject({ id: responseId, model, createdAt, status: 'failed', output: [], error: { code: data.error?.code || 'server_error', message } })
  }
  const choice = Array.isArray(data.choices) ? data.choices[0] || {} : {}
  const message = choice.message || {}
  const output: Array<Record<string, unknown>> = []
  if (typeof message.reasoning_content === 'string' && message.reasoning_content) {
    output.push({ id: randomId('rs_'), type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: message.reasoning_content }] })
  }
  const text = typeof message.content === 'string' ? message.content : Array.isArray(message.content) ? chatText(message.content) : ''
  if (text) {
    output.push({
      id: randomId('msg_'), type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }],
    })
  }
  for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    const name = call?.function?.name || ''
    const tools = { custom: customTools, namespaces: options.namespaces, toolSearch: options.toolSearch }
    output.push(toolCallItem(
      randomId(isToolSearchCall(name, tools) ? 'tsc_' : customTools.has(name) ? 'ctc_' : 'fc_'), call?.id || randomId('call_'), name, call?.function?.arguments || '{}', tools,
    ))
  }
  const { status, incomplete_details } = finishReasonToStatus(choice.finish_reason)
  return responseObject({
    id: responseId,
    model: (typeof data.model === 'string' && data.model) || model,
    createdAt: Number(data.created) || createdAt,
    status,
    output,
    usage: chatUsageToResponses(data.usage),
    incompleteDetails: incomplete_details,
  })
}
