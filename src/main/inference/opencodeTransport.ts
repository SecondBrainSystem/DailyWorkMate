import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { explicitThinking } from '../../shared/modelFeatures'
import type { ChatCompletionRequest, ChatCompletionTool, ChatMessage, ForwardResult } from '../proxy/types'
import { chatRequestToResponses } from '../proxy/protocol/responses.ts'
import { createResponsesToOpenAIStream } from '../proxy/protocol/responsesStream.ts'
import { createClaudeToOpenAIStream, openAIToClaudeRequest } from '../proxy/ollamaProtocol.ts'
import { OPENCODE_INFERENCE_BASE_URL, OPENCODE_PUBLIC_API_KEY, OpenCodeModelError,
  resolveOpenCodeFreeModel, type OpenCodeFreeModel } from '../companion/opencodeModels'
import { openCodeCompatTools, STUB_STYLE, type OpenCodeToolStyle } from './opencodeToolDefinitions'
import { OPENCODE_USER_AGENT, withOpenCodeEnvironment, type OpenCodeEnvironmentOptions } from './opencodeEnvironment'
import { forwardFreeChat, type FreeChatWire } from './freeTransport'

/**
 * Upstream path per catalogue protocol, all under the inference base.
 * Adapted from magpie-community/plugins (MIT): packages/zen-free/provider.mjs (`PATHS`).
 */
const OPENCODE_PATHS: Readonly<Record<OpenCodeFreeModel['protocol'], string>> = {
  'chat-completions': '/chat/completions', responses: '/responses', messages: '/messages',
}
const ANTHROPIC_VERSION = '2023-06-01'

/** Stable across turns and restarts. A rate limit never rotates this identity. */
export function openCodeProxySession(request: ChatCompletionRequest, headers: Record<string, unknown> = {}): string {
  const input = request as ChatCompletionRequest & { session_id?: unknown; sessionId?: unknown }
  const hint = headers['x-opencode-session-id'] ?? headers['x-opencode-session'] ?? headers['x-session-id']
    ?? input.session_id ?? input.sessionId
  if (hint !== undefined && (typeof hint !== 'string' || !hint.trim() || hint.length > 256 || /[\x00-\x1f\x7f]/.test(hint))) {
    throw new OpenCodeModelError('会话 ID 无效。 / Invalid conversation session ID.', 400)
  }
  // Client keys are hashed locally, never forwarded. Without an explicit session,
  // the first user turn anchors a stateless client's subsequent full-history turns.
  const digest = createHash('sha256').update(JSON.stringify([
    headers.authorization ?? headers['x-api-key'] ?? '', request.user ?? '',
    hint ?? request.messages.find(message => message.role === 'user')?.content ?? '',
  ])).digest()
  const timestamp = (~((BigInt('0x' + digest.subarray(0, 5).toString('hex')) >> 4n) << 12n | 1n) & 0xffffffffffffn)
    .toString(16).padStart(12, '0')
  let suffix = '', number = BigInt('0x' + digest.subarray(6, 16).toString('hex'))
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
  for (let i = 0; i < 14; i++) { suffix = alphabet[Number(number % 62n)] + suffix; number /= 62n }
  return 'ses_' + timestamp + suffix
}

/** Chat Completions, Responses and Messages models are proxied; an unknown protocol stays hidden. */
export function supportsOpenCodeProxy(model: OpenCodeFreeModel): boolean {
  return typeof model?.protocol === 'string' && Object.hasOwn(OPENCODE_PATHS, model.protocol)
}

export async function resolveOpenCodeProxyModel(id: string): Promise<OpenCodeFreeModel> {
  const model = await resolveOpenCodeFreeModel(id)
  if (!supportsOpenCodeProxy(model)) throw new OpenCodeModelError('该 OpenCode 模型的协议尚未支持公共转发，请使用原生 OpenCode 入口。 / This model requires the native OpenCode connection.', 400)
  return model
}

export const OPENCODE_PLACEHOLDER_NOTE = '（模型请求了当前会话不可用的工具。） / (The model asked for a tool this session doesn\'t have.)'

export interface OpenCodeWireOptions extends OpenCodeEnvironmentOptions {
  /** Environment-block directory when the client states none (D1: the real local home folder). */
  homeDirectory?: string
  toolStyle?: OpenCodeToolStyle
}

/**
 * The environment block for `messages`, or '' when a system message already carries one.
 * `withOpenCodeEnvironment` appends to the first system message, so an empty one placed
 * first becomes exactly the block, and stays empty when the conversation already has one.
 */
function environmentFor(messages: readonly ChatMessage[], home: string, options: OpenCodeEnvironmentOptions): string {
  const [probe] = withOpenCodeEnvironment([{ role: 'system', content: '' }, ...messages], home, options)
  return typeof probe?.content === 'string' ? probe.content : ''
}

const appendBlock = (text: unknown, block: string): string => typeof text === 'string' && text ? `${text}\n\n${block}` : block

function headerText(value: unknown, name: string): string | undefined {
  const text = Array.isArray(value) ? value.join(',') : value
  if (text === undefined || text === '') return undefined
  if (typeof text !== 'string') throw new OpenCodeModelError(`${name} 请求头无效。 / Invalid ${name} header.`, 400)
  return text.trim() || undefined
}

/** Messages authentication as the plugin sends it: the public key as x-api-key, never Bearer. */
function anthropicHeaders(headers: Record<string, unknown>): Record<string, string> {
  const version = headerText(headers['anthropic-version'], 'anthropic-version')
  const beta = headerText(headers['anthropic-beta'], 'anthropic-beta')
  if (version !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(version)) {
    throw new OpenCodeModelError('anthropic-version 请求头无效。 / Invalid anthropic-version header.', 400)
  }
  if (beta !== undefined && (beta.length > 1024 || !/^[A-Za-z0-9._-]+(?:\s*,\s*[A-Za-z0-9._-]+)*$/.test(beta))) {
    throw new OpenCodeModelError('anthropic-beta 请求头无效。 / Invalid anthropic-beta header.', 400)
  }
  return { 'x-api-key': OPENCODE_PUBLIC_API_KEY, 'anthropic-version': version || ANTHROPIC_VERSION, ...(beta ? { 'anthropic-beta': beta } : {}) }
}

const withoutUndefined = (body: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined))

export function buildOpenCodeWire(request: ChatCompletionRequest, model: OpenCodeFreeModel,
  headers: Record<string, unknown> = {}, options: OpenCodeWireOptions = {}): FreeChatWire {
  if (!supportsOpenCodeProxy(model)) throw new OpenCodeModelError('该 OpenCode 模型的协议尚未支持公共转发。 / Unsupported OpenCode proxy protocol.', 400)
  if (request.n !== undefined && request.n !== 1) throw new OpenCodeModelError('OpenCode free proxy supports n = 1', 400)
  if (request.web_search || request.web_search_options || request.deep_research) throw new OpenCodeModelError('OpenCode free proxy does not support search or deep research parameters', 400)
  if (request.tools?.length && !model.toolCall) throw new OpenCodeModelError('This OpenCode model does not support tools', 400)
  if (!model.vision && request.messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url'))) {
    throw new OpenCodeModelError('This OpenCode model does not support images', 400)
  }
  const thinking = explicitThinking(request)
  if (thinking === true && !model.reasoning) throw new OpenCodeModelError('This OpenCode model does not support reasoning', 400)
  const max = request.max_completion_tokens ?? request.max_tokens ?? Math.min(8192, model.outputLimit)
  if (!Number.isSafeInteger(max) || max < 1) throw new OpenCodeModelError('max_tokens must be a positive integer', 400)

  const originalTools = request.tools || []
  if ((request.tool_choice === 'required' && !originalTools.length)
    || (typeof request.tool_choice === 'object' && !originalTools.some(tool => tool.function.name === (request.tool_choice as { function: { name: string } }).function.name))) {
    throw new OpenCodeModelError('tool_choice must refer to a tool supplied by the client', 400)
  }
  const usedNames = new Set(originalTools.map(tool => tool.function.name))
  if (usedNames.size !== originalTools.length) throw new OpenCodeModelError('Duplicate tool names are not supported', 400)
  const toolStyle = options.toolStyle ?? STUB_STYLE, compatTools = openCodeCompatTools(toolStyle)
  const renamed = new Map<string, string>()
  // Stub placeholders yield to a client tool of the same name; verbatim definitions keep
  // their name and a differing client tool is aliased instead.
  const tools = originalTools.map((tool): ChatCompletionTool => {
    const name = tool.function.name
    const definition = toolStyle === 'verbatim' && Object.hasOwn(compatTools, name) ? compatTools[name] : undefined
    if (!definition || (tool.function.description === definition.description
      && JSON.stringify(tool.function.parameters) === JSON.stringify(definition.parameters))) return tool
    let alias = name + '_client'
    for (let index = 2; usedNames.has(alias); index++) alias = name + '_client' + index
    usedNames.add(alias); renamed.set(name, alias)
    return { ...tool, function: { ...tool.function, name: alias } }
  })
  // tool_choice none: client tools are withheld from the upstream (which would treat the
  // request as auto) and only the placeholders are offered, so the fingerprint stays intact.
  // History tool calls and results are kept as sent; placeholders keep `tools` non-empty.
  const withheld = request.tool_choice === 'none'
  const injected = Object.entries(compatTools).filter(([name]) => withheld || !tools.some(tool => tool.function.name === name))
  const placeholders = new Set(injected.map(([name]) => name))
  const choice = request.tool_choice
  const selectedChoice = typeof choice === 'object' ? { ...choice, function: { ...choice.function,
    name: renamed.get(choice.function.name) || choice.function.name } } : choice
  const history = request.messages.map(message => ({ ...message,
    ...(message.tool_calls ? { tool_calls: message.tool_calls.map(call => ({ ...call,
      function: { ...call.function, name: renamed.get(call.function.name) || call.function.name } })) } : {}),
  }))
  const home = options.homeDirectory ?? homedir()
  const environment: OpenCodeEnvironmentOptions = { platform: options.platform, isGitRepo: options.isGitRepo }
  const offered: ChatCompletionTool[] = [...(withheld ? [] : tools), ...injected.map(([name, definition]): ChatCompletionTool =>
    ({ type: 'function', function: { name, ...structuredClone(definition) } }))]
  const toolChoice = selectedChoice && selectedChoice !== 'none' ? { tool_choice: selectedChoice } : {}
  const temperature = model.temperature && request.temperature !== undefined ? { temperature: request.temperature } : {}
  const effort = model.reasoning && (thinking !== undefined || request.reasoning_effort)
    ? thinking === false ? 'none' as const : request.reasoning_effort || 'high' as const : undefined
  const maxTokens = Math.min(max, model.outputLimit)
  const session = openCodeProxySession(request, headers)
  const restored = new Map([...renamed].map(([original, alias]) => [alias, original]))
  const allowed = new Set(tools.map(tool => tool.function.name))
  type ToolCall = { id: string; name: string; arguments: string }
  let pending: ReadonlyMap<number, ToolCall> = new Map(), size = 0, answered = false
  // A JSON upstream reply also carries the raw `message`; `delta` replaces it so that
  // held or dropped tool calls never reach the client through it.
  const transformPacket = (packet: any) => ({ ...packet, choices: packet.choices.map(({ message: _raw, ...entry }: any) => {
    const { tool_calls: calls, ...delta } = entry.delta || {}
    if (typeof delta.content === 'string' && delta.content) answered = true
    for (const call of calls || []) {
      const index = call.index ?? 0
      if (!Number.isSafeInteger(index) || index < 0 || index > 128) throw new OpenCodeModelError('Invalid OpenCode tool index', 502)
      size += JSON.stringify(call).length
      if (size > 4 * 1024 * 1024) throw new OpenCodeModelError('OpenCode tool output exceeds 4 MiB', 502)
      const previous = pending.get(index)
      pending = new Map([...pending, [index, { id: call.id || previous?.id || '',
        name: (previous?.name || '') + (call.function?.name || ''),
        arguments: (previous?.arguments || '') + (call.function?.arguments || '') }]])
    }
    if (!entry.finish_reason) return { ...entry, delta }
    if (!pending.size) {
      if (choice === 'required' || typeof choice === 'object') throw new OpenCodeModelError('OpenCode did not return the required client tool call', 502)
      return { ...entry, delta }
    }
    // Hold tool fragments until their full names can be checked. Calls to injected
    // placeholders are dropped, never exposed; any other undeclared call still fails.
    const held = [...pending].sort(([a], [b]) => a - b).map(([, call]) => call)
    pending = new Map()
    const completed = held.filter(call => !placeholders.has(call.name)).map((call, index) => {
      if (request.tool_choice === 'none' || !allowed.has(call.name)
        || (typeof selectedChoice === 'object' && selectedChoice.function.name !== call.name)) {
        throw new OpenCodeModelError('OpenCode 返回了客户端未授权的工具调用；代理未执行任何工具。 / OpenCode returned an undeclared tool. No tool was executed.', 502)
      }
      return { index, id: call.id, type: 'function', function: { name: restored.get(call.name) || call.name, arguments: call.arguments } }
    })
    if (completed.length) return { ...entry, delta: { ...delta, tool_calls: completed } }
    // Only placeholders were called: end the turn as a plain answer.
    if (choice === 'required' || typeof choice === 'object') throw new OpenCodeModelError('OpenCode did not return the required client tool call', 502)
    const note = answered ? {} : { content: OPENCODE_PLACEHOLDER_NOTE }
    answered = true
    return { ...entry, finish_reason: 'stop', delta: { ...delta, ...note } }
  }) })
  // Accept, User-Agent and the session headers are the same on every protocol (decision E9).
  const wireHeaders = { 'Content-Type': 'application/json', Accept: 'text/event-stream',
    ...(model.protocol === 'messages' ? anthropicHeaders(headers) : { Authorization: 'Bearer ' + OPENCODE_PUBLIC_API_KEY }),
    'User-Agent': OPENCODE_USER_AGENT, 'x-opencode-client': 'cli', 'x-opencode-project': 'global',
    'x-opencode-session': session, 'x-opencode-session-id': session, 'x-session-affinity': session, 'x-session-id': session }
  const shared = {
    url: OPENCODE_INFERENCE_BASE_URL + OPENCODE_PATHS[model.protocol], headers: wireHeaders, transformPacket,
    finalize: () => { if (pending.size) throw new OpenCodeModelError('OpenCode tool call ended before completion', 502) },
  }
  if (model.protocol === 'chat-completions') {
    const fields = ['top_p', 'stop', 'seed', 'response_format', 'presence_penalty', 'frequency_penalty', 'parallel_tool_calls'] as const
    return { ...shared, body: {
      ...Object.fromEntries(fields.flatMap(key => request[key] === undefined ? [] : [[key, request[key]]])),
      model: model.apiModel, messages: withOpenCodeEnvironment(history, home, environment),
      tools: offered, ...toolChoice, ...temperature, ...(effort ? { reasoning_effort: effort } : {}),
      max_tokens: maxTokens, stream: true, stream_options: { include_usage: true },
    } }
  }

  // Responses and Messages: the same Chat request (placeholders, renamed tools, bounded
  // output) goes through the shared converters; the reply is converted back to Chat chunks
  // before transformPacket, so tool checks and restoration stay the same on all three.
  const block = environmentFor(history, home, environment)
  const hub: ChatCompletionRequest = {
    model: model.apiModel,
    messages: history.map(message => String(message.role) === 'developer' ? { ...message, role: 'system' as const } : message),
    tools: offered, ...toolChoice, ...temperature,
    ...(['top_p', 'stop', 'parallel_tool_calls', 'response_format'] as const).reduce((picked, key) =>
      request[key] === undefined ? picked : { ...picked, [key]: request[key] }, {}),
    max_tokens: maxTokens, stream: true,
  }
  if (model.protocol === 'responses') {
    const body = chatRequestToResponses({ ...hub, ...(effort ? { reasoning_effort: effort } : {}) }, model.apiModel)
    const reasoning = body.reasoning as { effort?: string } | undefined
    return { ...shared, responseTransform: () => createResponsesToOpenAIStream(request.model), body: {
      ...body,
      // The environment block goes into the instructions, where OpenCode puts its own prompt.
      ...(block ? { instructions: appendBlock(body.instructions, block) } : {}),
      // Without a summary a Responses model streams no reasoning text at all.
      ...(reasoning?.effort && reasoning.effort !== 'none' ? { reasoning: { ...reasoning, summary: 'auto' } } : {}),
    } }
  }
  const nativeThinking = typeof request.thinking === 'object' ? { thinking: request.thinking } : {}
  const body = withoutUndefined(openAIToClaudeRequest({ ...hub,
    ...(model.reasoning && thinking !== undefined ? { enable_thinking: thinking, ...nativeThinking } : {}) }, model.apiModel))
  return { ...shared, responseTransform: () => createClaudeToOpenAIStream(request.model), body: {
    ...body, ...(block ? { system: appendBlock(body.system, block) } : {}),
  } }
}

export function forwardOpenCodeCompletion(request: ChatCompletionRequest, headers: Record<string, unknown> = {},
  signal?: AbortSignal, timeout = 120_000,
  dependencies: { fetch?: typeof fetch; resolve?: (id: string) => Promise<OpenCodeFreeModel>; wire?: OpenCodeWireOptions } = {}): Promise<ForwardResult> {
  return forwardFreeChat(request, { label: 'OpenCode', code: 'opencode', fetch: dependencies.fetch,
    prepare: async () => buildOpenCodeWire(request, await (dependencies.resolve ?? resolveOpenCodeProxyModel)(request.model), headers, dependencies.wire),
  }, signal, timeout)
}
