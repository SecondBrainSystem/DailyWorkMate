import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { explicitThinking } from '../../shared/modelFeatures'
import type { ChatCompletionRequest, ForwardResult } from '../proxy/types'
import { chatRequestToResponses } from '../proxy/protocol/responses.ts'
import { createResponsesToOpenAIStream } from '../proxy/protocol/responsesStream.ts'
import { createClaudeToOpenAIStream, openAIToClaudeRequest } from '../proxy/ollamaProtocol.ts'
import { OPENCODE_ANTHROPIC_BASE_URL, OPENCODE_OPENAI_BASE_URL, OpenCodeModelError,
  resolveOpenCodeFreeModel, type OpenCodeFreeModel } from '../companion/opencodeModels'
import { statedDirectory } from './opencodeEnvironment'
import { OPENCODE_COMPLETION_LIMIT, openCodeGatewayHeaders, openCodeSessionFor, shapeOpenCodeBody, type WireShape } from './opencodeShape'
import { bunFetch } from './bunFetch'
import { forwardFreeChat, type FreeChatWire } from './freeTransport'

/**
 * Upstream URL per catalogue protocol: the provider-family paths the 2.x client posts to.
 * The flat `/inference/v1/...` routes still answer, but the client does not use them.
 */
const OPENCODE_URLS: Readonly<Record<OpenCodeFreeModel['protocol'], string>> = {
  'chat-completions': OPENCODE_OPENAI_BASE_URL + '/chat/completions',
  responses: OPENCODE_OPENAI_BASE_URL + '/responses',
  messages: OPENCODE_ANTHROPIC_BASE_URL + '/messages?beta=true',
}
const SHAPES: Readonly<Record<OpenCodeFreeModel['protocol'], WireShape>> = { 'chat-completions': 'chat', responses: 'flat', messages: 'claude' }

interface Conversation {
  /** Local hash of the client key, user and session hint or first user turn; none of them leaves the app. */
  seed: string
  /** The client's own session value, when it sent one. */
  hint?: string
}

function conversation(request: ChatCompletionRequest, headers: Record<string, unknown>): Conversation {
  const input = request as ChatCompletionRequest & { session_id?: unknown; sessionId?: unknown }
  const hint = headers['x-opencode-session-id'] ?? headers['x-opencode-session'] ?? headers['x-session-id']
    ?? input.session_id ?? input.sessionId
  if (hint !== undefined && (typeof hint !== 'string' || !hint.trim() || hint.length > 256 || /[\x00-\x1f\x7f]/.test(hint))) {
    throw new OpenCodeModelError('会话 ID 无效。 / Invalid conversation session ID.', 400)
  }
  // Without an explicit session, the first user turn anchors a stateless client's later full-history turns.
  const seed = createHash('sha256').update(JSON.stringify([
    headers.authorization ?? headers['x-api-key'] ?? '', request.user ?? '',
    hint ?? request.messages.find(message => message.role === 'user')?.content ?? '',
  ])).digest('hex')
  return { seed, hint: typeof hint === 'string' ? hint.trim() : undefined }
}

/**
 * A stable local session id for one conversation (used by Kilo as its task id). Same input, same id,
 * across turns and restarts; a rate limit never rotates it.
 */
export function openCodeProxySession(request: ChatCompletionRequest, headers: Record<string, unknown> = {}): string {
  const digest = Buffer.from(conversation(request, headers).seed, 'hex')
  const timestamp = (~((BigInt('0x' + digest.subarray(0, 5).toString('hex')) >> 4n) << 12n | 1n) & 0xffffffffffffn)
    .toString(16).padStart(12, '0')
  let suffix = '', number = BigInt('0x' + digest.subarray(6, 16).toString('hex'))
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
  for (let i = 0; i < 14; i++) { suffix = alphabet[Number(number % 62n)] + suffix; number /= 62n }
  return 'ses_' + timestamp + suffix
}

/** The session OpenCode accepts: the client's own OpenCode id, or one minted once per conversation. */
export function openCodeWireSession(request: ChatCompletionRequest, headers: Record<string, unknown> = {}): string {
  const { seed, hint } = conversation(request, headers)
  return openCodeSessionFor(seed, hint)
}

/** Chat Completions, Responses and Messages models are proxied; an unknown protocol stays hidden. */
export function supportsOpenCodeProxy(model: OpenCodeFreeModel): boolean {
  return typeof model?.protocol === 'string' && Object.hasOwn(OPENCODE_URLS, model.protocol)
}

export async function resolveOpenCodeProxyModel(id: string): Promise<OpenCodeFreeModel> {
  const model = await resolveOpenCodeFreeModel(id)
  if (!supportsOpenCodeProxy(model)) throw new OpenCodeModelError('该 OpenCode 模型的协议尚未支持公共转发，请使用原生 OpenCode 入口。 / This model requires the native OpenCode connection.', 400)
  return model
}

export const OPENCODE_PLACEHOLDER_NOTE = '（模型请求了当前会话不可用的工具。） / (The model asked for a tool this session doesn\'t have.)'

export interface OpenCodeWireOptions {
  /** Working directory the prompt states when the client states none (the real local home folder). */
  homeDirectory?: string
  platform?: string
  now?: number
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
  const max = request.max_completion_tokens ?? request.max_tokens ?? OPENCODE_COMPLETION_LIMIT
  if (!Number.isSafeInteger(max) || max < 1) throw new OpenCodeModelError('max_tokens must be a positive integer', 400)

  const clientTools = request.tools || []
  const choice = request.tool_choice
  if ((choice === 'required' && !clientTools.length)
    || (typeof choice === 'object' && !clientTools.some(tool => tool.function.name === choice.function.name))) {
    throw new OpenCodeModelError('tool_choice must refer to a tool supplied by the client', 400)
  }
  const allowed = new Set(clientTools.map(tool => tool.function.name))
  if (allowed.size !== clientTools.length) throw new OpenCodeModelError('Duplicate tool names are not supported', 400)
  // tool_choice none: client tools are withheld (the upstream would read a declared tool as callable); only
  // the official set is offered, and any call to it is dropped below.
  const withheld = choice === 'none'
  const offered = withheld ? [] : clientTools
  const toolChoice = choice && choice !== 'none' ? { tool_choice: choice } : {}
  const temperature = model.temperature && request.temperature !== undefined ? { temperature: request.temperature } : {}
  const effort = model.reasoning && (thinking !== undefined || request.reasoning_effort)
    ? thinking === false ? 'none' as const : request.reasoning_effort || 'high' as const : undefined
  const maxTokens = Math.min(max, model.outputLimit)
  const session = openCodeWireSession(request, headers)
  const environment = { model: model.apiModel, platform: options.platform, now: options.now,
    directory: statedDirectory(request.messages) ?? options.homeDirectory ?? homedir() }
  const shape = SHAPES[model.protocol]

  let wireBody: Record<string, unknown>
  let responseTransform: FreeChatWire['responseTransform']
  if (model.protocol === 'chat-completions') {
    const fields = ['top_p', 'stop', 'seed', 'response_format', 'presence_penalty', 'frequency_penalty', 'parallel_tool_calls'] as const
    wireBody = {
      model: model.apiModel, messages: request.messages, ...(offered.length ? { tools: offered } : {}), ...toolChoice,
      ...Object.fromEntries(fields.flatMap(key => request[key] === undefined ? [] : [[key, request[key]]])),
      ...temperature, ...(effort ? { reasoning_effort: effort } : {}),
      stream: true, stream_options: { include_usage: true }, max_completion_tokens: maxTokens,
    }
  } else {
    // Responses and Messages: the same Chat request goes through the shared converters, and the reply is
    // converted back to Chat chunks before transformPacket, so tool checks stay the same on all three.
    const hub: ChatCompletionRequest = {
      model: model.apiModel,
      messages: request.messages.map(message => String(message.role) === 'developer' ? { ...message, role: 'system' as const } : message),
      ...(offered.length ? { tools: offered } : {}), ...toolChoice, ...temperature,
      ...(['top_p', 'stop', 'parallel_tool_calls', 'response_format'] as const).reduce((picked, key) =>
        request[key] === undefined ? picked : { ...picked, [key]: request[key] }, {}),
      max_tokens: maxTokens, stream: true,
    }
    if (model.protocol === 'responses') {
      const body = chatRequestToResponses({ ...hub, ...(effort ? { reasoning_effort: effort } : {}) }, model.apiModel)
      const reasoning = body.reasoning as { effort?: string } | undefined
      // Without a summary a Responses model streams no reasoning text at all.
      wireBody = { ...body, ...(reasoning?.effort && reasoning.effort !== 'none' ? { reasoning: { ...reasoning, summary: 'auto' } } : {}) }
      responseTransform = () => createResponsesToOpenAIStream(request.model)
    } else {
      const nativeThinking = typeof request.thinking === 'object' ? { thinking: request.thinking } : {}
      wireBody = withoutUndefined(openAIToClaudeRequest({ ...hub,
        ...(model.reasoning && thinking !== undefined ? { enable_thinking: thinking, ...nativeThinking } : {}) }, model.apiModel))
      responseTransform = () => createClaudeToOpenAIStream(request.model)
    }
  }
  const shaped = shapeOpenCodeBody(wireBody, shape, environment)

  type ToolCall = { id: string; name: string; arguments: string }
  let pending: ReadonlyMap<number, ToolCall> = new Map(), size = 0, answered = false
  const required = choice === 'required' || typeof choice === 'object'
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
      if (required) throw new OpenCodeModelError('OpenCode did not return the required client tool call', 502)
      return { ...entry, delta }
    }
    // Hold tool fragments until their full names can be checked. Calls to the official tools added for the
    // gate are dropped, never exposed; any other undeclared call still fails.
    const held = [...pending].sort(([a], [b]) => a - b).map(([, call]) => call)
    pending = new Map()
    const completed = held.filter(call => !shaped.injected.has(call.name)).map((call, index) => {
      const name = shaped.names.resolve(call.name)
      if (withheld || !allowed.has(name) || (typeof choice === 'object' && choice.function.name !== name)) {
        throw new OpenCodeModelError('OpenCode 返回了客户端未授权的工具调用；代理未执行任何工具。 / OpenCode returned an undeclared tool. No tool was executed.', 502)
      }
      return { index, id: call.id, type: 'function', function: { name, arguments: call.arguments } }
    })
    if (completed.length) return { ...entry, delta: { ...delta, tool_calls: completed } }
    // Only gate tools were called: end the turn as a plain answer.
    if (required) throw new OpenCodeModelError('OpenCode did not return the required client tool call', 502)
    const note = answered ? {} : { content: OPENCODE_PLACEHOLDER_NOTE }
    answered = true
    return { ...entry, finish_reason: 'stop', delta: { ...delta, ...note } }
  }) })
  return {
    url: OPENCODE_URLS[model.protocol], headers: openCodeGatewayHeaders(session, { anthropic: model.protocol === 'messages' }),
    body: shaped.body, transformPacket, ...(responseTransform ? { responseTransform } : {}),
    finalize: () => { if (pending.size) throw new OpenCodeModelError('OpenCode tool call ended before completion', 502) },
  }
}

/**
 * The free tier admits only Bun's TLS/HTTP client, so requests go through a Bun child (bunFetch.ts).
 * `DAILYWORKMATE_OPENCODE_TRANSPORT=node` pins Node's fetch instead: for offline tests that stub `fetch`,
 * and for diagnosis. The free tier itself refuses Node's client.
 */
function openCodeFetch(): typeof fetch {
  if (process.env.DAILYWORKMATE_OPENCODE_TRANSPORT === 'node') return ((url, init) => globalThis.fetch(url, init)) as typeof fetch
  return bunFetch as unknown as typeof fetch
}

export function forwardOpenCodeCompletion(request: ChatCompletionRequest, headers: Record<string, unknown> = {},
  signal?: AbortSignal, timeout = 120_000,
  dependencies: { fetch?: typeof fetch; resolve?: (id: string) => Promise<OpenCodeFreeModel>; wire?: OpenCodeWireOptions } = {}): Promise<ForwardResult> {
  return forwardFreeChat(request, { label: 'OpenCode', code: 'opencode', fetch: dependencies.fetch ?? openCodeFetch(),
    prepare: async () => buildOpenCodeWire(request, await (dependencies.resolve ?? resolveOpenCodeProxyModel)(request.model), headers, dependencies.wire),
  }, signal, timeout)
}
