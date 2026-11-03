/**
 * Proxy Service Module - Request Forwarder
 * Forwards requests to corresponding API based on provider configuration
 */

import axios, { AxiosRequestConfig, AxiosResponse } from 'axios'
import http2 from 'http2'
import { createHash } from 'node:crypto'
import { PassThrough, Readable } from 'stream'
import { Account, Provider } from '../store/types'
import { ANTHROPIC_PASSTHROUGH, ForwardResult, ChatCompletionRequest, ProxyContext, type ChatMessage as ContextChatMessage } from './types'
import { proxyStatusManager } from './status'
import { storeManager } from '../store/store'
import { DeepSeekAdapter } from './adapters/deepseek'
import { DeepSeekStreamHandler } from './adapters/deepseek-stream'
import { GLMAdapter, GLMStreamHandler } from './adapters/glm'
import { KimiAdapter, KimiStreamHandler } from './adapters/kimi'
import { MimoAdapter, MimoStreamHandler } from './adapters/mimo'
import { QwenAdapter, QwenStreamHandler } from './adapters/qwen'
import { QwenAiAdapter, QwenAiStreamHandler } from './adapters/qwen-ai'
import { ZaiAdapter, ZaiStreamHandler } from './adapters/zai'
import { MiniMaxAdapter, MiniMaxStreamHandler } from './adapters/minimax'
import { PerplexityAdapter } from './adapters/perplexity'
import { PerplexityStreamHandler } from './adapters/perplexity-stream'
import { OllamaAdapter } from './adapters/ollama'
import { ToolCallingEngine } from './toolCalling/ToolCallingEngine'
import type { ToolCallingTransformResult } from './toolCalling/types'
import { sessionManager } from './sessionManager'
import { ModelFeatureError, normalizeFeatureRequest, validateProviderFeatures, openAIThinkingFields } from './modelFeatures'
import { thinkingForModel } from '../../shared/modelFeatures'
import { readUpstreamErrorBody } from './upstreamError'
import { createValidatedOpenAIStream } from './ollamaProtocol'
import { afterStream, convertUpstreamStream, watchResponseStream } from './responseStream'
import { retryAfter, upstreamFailure } from './upstreamFailure'
import { buildUpstreamUrl } from './upstreamUrl'
import { isOllamaResponse } from '../ollama/transport'
import {
  createContextManagementService,
  SummaryGenerator,
} from './services/contextManagementService'
import { forwardAnthropicApi, forwardAnthropicNative, speaksAnthropic } from './adapters/anthropicApi'
import { apiOutputLimit } from '../catalog/apiModelMeta'
import { capMaxTokens } from '../providers/apiProviders'
import {
  applyDegradations,
  degradationMemory,
  describeDegradation,
  detectDegradation,
  isRememberable,
  MAX_DEGRADATION_RETRIES,
  refusalText,
  sameDegradation,
  type Degradation,
} from './degradation'
import { classifyFailure, statusFromErrorText } from './failureClass'

type ClineEnvelope = { ok: true; data: Record<string, unknown> } | { ok: false; error: string }

/**
 * Cline puts a whole (non-streamed) reply in {success, data}: {success:true, data:{chat.completion}}
 * is the completion, {success:false, error:…} an upstream error. Any other body is not an envelope.
 * Adapted from yetone/magpie (MIT): internal/gateway/cline_envelope.go
 */
function clineEnvelope(body: unknown): ClineEnvelope | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined
  const { success, data, error, message } = body as Record<string, unknown>
  if (success === true) {
    return typeof data === 'object' && data !== null && !Array.isArray(data) ? { ok: true, data: data as Record<string, unknown> } : undefined
  }
  if (success !== false) return undefined
  const nested = typeof error === 'object' && error !== null ? (error as Record<string, unknown>).message : undefined
  const text = [error, nested, message].find((value): value is string => typeof value === 'string' && value.trim() !== '')
  return { ok: false, error: text ?? 'Cline 请求失败 / Cline request failed' }
}

/** A failure Cline sent with a 2xx: the status its text names, else the one its kind implies, else 502. */
function clineFailureStatus(error: string, body: unknown): number {
  let raw = ''
  try { raw = JSON.stringify(body) } catch (cause) { console.warn('[Forwarder] Could not serialize a Cline error body:', cause) }
  const named = statusFromErrorText(error) ?? statusFromErrorText(raw)
  if (named) return named
  const kind = classifyFailure({ error }).kind
  return kind === 'quota' || kind === 'rate' ? 429 : kind === 'auth' ? 401 : kind === 'credit' ? 402 : 502
}

/** A JSON reply (not an event stream) to what was sent as a streamed request. */
function isJsonReply(headers: unknown): boolean {
  const type = headers && typeof headers === 'object' ? String((headers as Record<string, unknown>)['content-type'] ?? '') : ''
  return /json/i.test(type) && !/event-stream/i.test(type)
}

/** A whole chat completion as the SSE stream it would have been: one content chunk and one finish chunk per choice. */
function completionToSse(completion: Record<string, unknown>): string {
  const base = { id: completion.id, object: 'chat.completion.chunk', created: completion.created ?? Math.floor(Date.now() / 1000), model: completion.model }
  const choices = Array.isArray(completion.choices) ? completion.choices as Array<Record<string, any>> : []
  const chunks = choices.flatMap((choice, position) => {
    const index = typeof choice.index === 'number' ? choice.index : position
    const message = choice.message ?? {}
    const delta = {
      role: 'assistant',
      ...(message.content != null ? { content: message.content } : {}),
      ...(message.reasoning_content ? { reasoning_content: message.reasoning_content } : {}),
      ...(Array.isArray(message.tool_calls) ? { tool_calls: message.tool_calls.map((call: Record<string, unknown>, at: number) => ({ index: at, ...call })) } : {}),
    }
    return [
      { ...base, choices: [{ index, delta, finish_reason: null }] },
      { ...base, choices: [{ index, delta: {}, finish_reason: choice.finish_reason ?? 'stop' }] },
    ]
  })
  const usage = completion.usage ? [{ ...base, choices: [], usage: completion.usage }] : []
  return [...chunks, ...usage].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n'
}

function shouldDeleteSession(): boolean {
  return sessionManager.shouldDeleteAfterChat()
}

type ProviderForwarder = {
  name: string
  matches: (provider: Provider) => boolean
  forward: (
    request: ChatCompletionRequest,
    account: Account,
    provider: Provider,
    actualModel: string,
    startTime: number,
    signal?: AbortSignal,
  ) => Promise<ForwardResult>
}

/**
 * Request Forwarder
 */
export class RequestForwarder {
  private summaryCache = new Map<string, { content: string; expiresAt: number }>()
  private axiosInstance = axios.create({
    timeout: 120000,
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
  })

  private readonly providerForwarders: ProviderForwarder[] = [
    {
      name: 'ollama',
      matches: OllamaAdapter.isOllamaProvider,
      forward: (request, account, provider, actualModel, startTime, signal) =>
        this.forwardOllama(request, account, provider, actualModel, startTime, signal),
    },
    {
      name: 'deepseek',
      matches: DeepSeekAdapter.isDeepSeekProvider,
      forward: (request, account, provider, actualModel, startTime) =>
        this.forwardDeepSeek(request, account, provider, actualModel, startTime),
    },
    {
      name: 'glm',
      matches: GLMAdapter.isGLMProvider,
      forward: (request, account, provider, actualModel, startTime) =>
        this.forwardGLM(request, account, provider, actualModel, startTime),
    },
    {
      name: 'kimi',
      matches: KimiAdapter.isKimiProvider,
      forward: (request, account, provider, actualModel, startTime) =>
        this.forwardKimi(request, account, provider, actualModel, startTime),
    },
    {
      name: 'qwen',
      matches: QwenAdapter.isQwenProvider,
      forward: (request, account, provider, actualModel, startTime) =>
        this.forwardQwen(request, account, provider, actualModel, startTime),
    },
    {
      name: 'qwen-ai',
      matches: QwenAiAdapter.isQwenAiProvider,
      forward: (request, account, provider, actualModel, startTime) =>
        this.forwardQwenAi(request, account, provider, actualModel, startTime),
    },
    {
      name: 'zai',
      matches: ZaiAdapter.isZaiProvider,
      forward: (request, account, provider, actualModel, startTime) =>
        this.forwardZai(request, account, provider, actualModel, startTime),
    },
    {
      name: 'minimax',
      matches: MiniMaxAdapter.isMiniMaxProvider,
      forward: (request, account, provider, actualModel, startTime) =>
        this.forwardMiniMax(request, account, provider, actualModel, startTime),
    },
    {
      name: 'mimo',
      matches: MimoAdapter.isMimoProvider,
      forward: (request, account, provider, actualModel, startTime) =>
        this.forwardMimo(request, account, provider, actualModel, startTime),
    },
    {
      name: 'perplexity',
      matches: PerplexityAdapter.isPerplexityProvider,
      forward: (request, account, provider, actualModel, startTime) =>
        this.forwardPerplexity(request, account, provider, actualModel, startTime),
    },
  ]

  /**
   * Transform request for prompt-based tool calling
   * For models that don't support native function calling
   * Delegates tool normalization, prompt injection, and parser planning to ToolCallingEngine.
   */
  private transformRequestForPromptToolUse(
    request: ChatCompletionRequest,
    provider?: Provider
  ): ToolCallingTransformResult {
    const config = storeManager.getConfig().toolCallingConfig
    const engine = new ToolCallingEngine(config)

    return engine.transformRequest({
      request,
      provider: provider ?? {
        id: 'custom',
        name: 'Custom',
        type: 'custom',
        authType: 'token',
        apiEndpoint: '',
        headers: {},
        enabled: true,
        createdAt: 0,
        updatedAt: 0,
      },
      actualModel: request.model,
    })
  }

  private applyToolCallsToResponse(result: any, transformed: ToolCallingTransformResult): void {
    const engine = new ToolCallingEngine(storeManager.getConfig().toolCallingConfig)
    engine.applyNonStreamResponse(result, transformed.plan)
  }

  /**
   * Create summary generator function for context management
   * Uses the current provider and account to generate summaries
   */
  private createSummaryGenerator(
    account: Account,
    provider: Provider,
    actualModel: string,
    context: ProxyContext,
  ): SummaryGenerator {
    return async (messages: ContextChatMessage[], prompt?: string): Promise<string> => {
      const key = createHash('sha256').update(JSON.stringify([account.id, provider.id, actualModel, prompt, messages.map(message => { const { timestamp: _timestamp, ...clean } = message as ContextChatMessage & { timestamp?: number }; return clean })])).digest('hex')
      const cached = this.summaryCache.get(key)
      if (cached && cached.expiresAt > Date.now()) return cached.content
      try {
        console.log('[SummaryGenerator] Generating summary for', messages.length, 'messages')

        const summaryPrompt = prompt || 'Please summarize the following conversation concisely, keeping key information and context:'

        const conversationText = messages
          .map(msg => {
            const role = msg.role.toUpperCase()
            const content = typeof msg.content === 'string'
              ? msg.content
              : Array.isArray(msg.content)
                ? msg.content
                    .filter(part => part.type === 'text' && part.text)
                    .map(part => part.text)
                    .join('\n')
                : ''
            return `${role}: ${content}`
          })
          .join('\n\n')

        const summaryRequest: ChatCompletionRequest = {
          model: actualModel,
          messages: [
            {
              role: 'system',
              content: summaryPrompt,
            },
            {
              role: 'user',
              content: conversationText,
            },
          ],
          stream: false,
          temperature: 0.3,
        }

        const result = await this.doForward(
          summaryRequest,
          account,
          provider,
          actualModel,
          context
        )

        if (result.success && result.body) {
          const summaryContent = result.body.choices?.[0]?.message?.content || ''
          if (!summaryContent.trim()) throw new Error('The conversation summary was empty')
          if (this.summaryCache.size >= 128) this.summaryCache.delete(this.summaryCache.keys().next().value!)
          this.summaryCache.set(key, { content: summaryContent, expiresAt: Date.now() + 300000 })
          console.log('[SummaryGenerator] Summary generated successfully, length:', summaryContent.length)
          return summaryContent
        }

        console.warn('[SummaryGenerator] Failed to generate summary:', result.error)
        throw new Error(result.error || 'Failed to generate conversation summary')
      } catch (error) {
        console.error('[SummaryGenerator] Error generating summary:', error)
        throw error
      }
    }
  }

  /**
   * Forward Chat Completions Request
   */
  async forwardChatCompletion(
    request: ChatCompletionRequest,
    account: Account,
    provider: Provider,
    actualModel: string,
    context: ProxyContext,
  ): Promise<ForwardResult> {
    const startTime = Date.now()
    const config = storeManager.getConfig()

    try {
      const defaults = provider.type === 'builtin' && (provider.id === 'perplexity' || provider.id === 'minimax') ? { ...config.modelFeatureDefaults, thinking: 'auto' as const } : config.modelFeatureDefaults
      request = normalizeFeatureRequest(request, defaults)
      validateProviderFeatures(request, provider, actualModel)
    } catch (error) {
      if (error instanceof ModelFeatureError) return { success: false, status: 400, error: error.message }
      throw error
    }

    if (context.signal?.aborted) return { success: false, status: 499, error: 'Client cancelled the request' }
    let modifiedRequest = request
    if (config.contextManagement?.enabled && modifiedRequest.messages && modifiedRequest.messages.length > 0) {
      try {
        const summaryGenerator = this.createSummaryGenerator(account, provider, actualModel, context)
        const contextService = createContextManagementService(config.contextManagement || {}, summaryGenerator)
        const originalCount = modifiedRequest.messages.length
        const contextMessages: ContextChatMessage[] = modifiedRequest.messages.map(msg => ({
          ...msg,
          role: msg.role as 'user' | 'assistant' | 'system' | 'tool',
          content: msg.content,
          timestamp: Date.now(),
        }))

        const processResult = await contextService.process(contextMessages)

        if (processResult.strategyResults.some(result => result.trimmed)) {
          console.log(`[Forwarder] Context management applied: ${originalCount} -> ${processResult.finalCount} messages`)
          processResult.strategyResults.forEach(result => {
            if (result.trimmed) {
              console.log(`[Forwarder] Strategy ${result.strategyName}: ${result.originalCount} -> ${result.processedCount} messages`)
            }
          })

          modifiedRequest = {
            ...modifiedRequest,
            messages: processResult.messages.map(msg => { const { timestamp: _timestamp, ...clean } = msg as typeof msg & { timestamp?: number }; return clean }),
          }
        }
      } catch (error) {
        // The untrimmed request is still valid; the upstream decides whether it fits.
        console.error('[Forwarder] Context management failed:', error)
      }
    }

    // One attempt only: dispatch owns the retry budget, Retry-After handling and account failover.
    try {
      const result = await this.doForward(modifiedRequest, account, provider, actualModel, context)
      if (result.success && result.stream) return { ...result, stream: watchResponseStream(result.stream as import('stream').Readable, config.requestTimeout, context.signal) }
      return result.success ? result : { ...result, error: result.error || 'Request failed', latency: result.latency ?? Date.now() - startTime }
    } catch (error) {
      return { success: false, ...upstreamFailure(error, context.signal), latency: Date.now() - startTime }
    }
  }

  /**
   * Execute Forward
   */
  private async doForward(
    request: ChatCompletionRequest,
    account: Account,
    provider: Provider,
    actualModel: string,
    context: ProxyContext
  ): Promise<ForwardResult> {
    const startTime = Date.now()
    // The Anthropic passthrough (set only by routes/claude.ts, under a Symbol key a client cannot
    // produce) is for Anthropic upstreams only. The old string-keyed fields can only come from a
    // client body: they are dropped and never forwarded.
    const { [ANTHROPIC_PASSTHROUGH]: passthrough, ...withoutPassthrough } = request
    const { _anthropicNative: forgedNative, _clientHeaders: forgedHeaders, ...hubRequest } = withoutPassthrough as ChatCompletionRequest & { _anthropicNative?: unknown; _clientHeaders?: unknown }
    if (forgedNative !== undefined || forgedHeaders !== undefined) {
      console.warn('[Forwarder] Ignored client-supplied internal fields _anthropicNative / _clientHeaders', { requestId: context.requestId, providerId: provider.id })
    }
    request = hubRequest

    const dedicatedForwarder = this.providerForwarders.find(forwarder =>
      (forwarder.name === 'ollama' || provider.type === 'builtin') && forwarder.matches(provider))
    if (dedicatedForwarder) {
      return dedicatedForwarder.forward({ ...request, _signal: context.signal, _timeout: storeManager.getConfig().requestTimeout }, account, provider, actualModel, startTime, context.signal)
    }
    // Claude API keys, and Claude models on API providers with an Anthropic endpoint, use the
    // Messages API: an Anthropic client's body goes through unchanged, an OpenAI request is converted.
    if (speaksAnthropic(provider, actualModel)) {
      const timeout = storeManager.getConfig().requestTimeout || 120000
      // models.dev output limit, read live: sets the default max_tokens and caps a larger one.
      const outputLimit = apiOutputLimit(provider, actualModel)
      return passthrough
        ? forwardAnthropicNative(passthrough.body, account, provider, actualModel, timeout, context.signal, passthrough.headers, outputLimit)
        : forwardAnthropicApi(request, account, provider, actualModel, timeout, context.signal, outputLimit)
    }

    try {
      const chatPath = provider.chatPath || '/chat/completions'
      const url = buildUpstreamUrl(provider.apiEndpoint, chatPath)
      const headers = this.buildHeaders(provider, account)
      const built: Record<string, unknown> = { ...this.buildRequestBody(request, actualModel, account, provider), ...openAIThinkingFields(request, actualModel, provider.apiEndpoint) }

      // Learned degradation: optional fields this provider's model refused before are left out from
      // the start, and a new refusal is resent on the same key (outside dispatch's retry budget).
      const learns = provider.type !== 'builtin' && Boolean(provider.id) && Boolean(actualModel)
      let applied: Degradation[] = learns ? degradationMemory.list(provider.id, actualModel) : []
      let body = applyDegradations(built, applied)

      const send = (data: Record<string, unknown>): Promise<AxiosResponse> => {
        const axiosConfig: AxiosRequestConfig = {
          method: 'POST',
          url,
          headers,
          data,
          timeout: proxyStatusManager.getConfig().timeout,
          signal: context.signal,
          responseType: request.stream ? 'stream' : 'json',
          validateStatus: () => true,
        }
        return this.axiosInstance.request(axiosConfig)
      }

      let response: AxiosResponse = await send(body)
      let resent = 0
      while (response.status >= 400) {
        const errorBody = await readUpstreamErrorBody(response.data)
        const error = await this.extractErrorMessage({ ...response, data: errorBody })
        const degradation = learns && resent < MAX_DEGRADATION_RETRIES
          ? detectDegradation(response.status, refusalText(error, errorBody), body)
          : undefined
        if (!degradation || applied.some(item => sameDegradation(item, degradation))) {
          return {
            success: false,
            status: response.status,
            error,
            ...retryAfter(response.headers),
            latency: Date.now() - startTime,
          }
        }
        resent += 1
        // Logged when learned only: a remembered degradation applied up front is not logged again.
        const learned = `${provider.name || provider.id} refused a field for ${actualModel} (HTTP ${response.status}); resending ${describeDegradation(degradation)}`
        console.warn(`[Forwarder] ${learned}`)
        storeManager.addLog('warn', learned, {
          requestId: context.requestId, providerId: provider.id, model: actualModel,
          data: { degradation: degradation.kind, ...(degradation.kind === 'drop_field' ? { field: degradation.field } : {}), ...(degradation.kind === 'cap_max_tokens' ? { maxTokens: degradation.value } : {}), status: response.status, remembered: isRememberable(degradation) },
        })
        if (isRememberable(degradation)) degradationMemory.remember(provider.id, actualModel, degradation)
        applied = [...applied, degradation]
        body = applyDegradations(body, [degradation])
        response = await send(body)
      }
      const latency = Date.now() - startTime

      if (request.stream) {
        // Cline answers a streamed request it turns away (a daily limit) with a JSON body, not SSE:
        // read it by the same envelope rules as a whole reply, so the error keeps its status and model.
        let source: Readable = response.data
        if (provider.apiPreset === 'cline' && isJsonReply(response.headers)) {
          const parsed = await readUpstreamErrorBody(response.data)
          const envelope = clineEnvelope(parsed)
          if (envelope?.ok === false) {
            return { success: false, status: clineFailureStatus(envelope.error, parsed), error: envelope.error, latency }
          }
          const completion = envelope?.ok ? envelope.data : parsed
          if (!isOllamaResponse(completion, 'openai_chat')) {
            return {
              success: false,
              status: 502,
              error: await this.extractErrorMessage({ ...response, data: parsed }),
              latency,
            }
          }
          source = Readable.from([completionToSse(completion as Record<string, unknown>)])
        }
        return {
          success: true,
          status: response.status,
          headers: this.extractHeaders(response.headers),
          stream: convertUpstreamStream(source, createValidatedOpenAIStream()),
          skipTransform: true,
          latency,
        }
      }

      const envelope = provider.apiPreset === 'cline' ? clineEnvelope(response.data) : undefined
      if (envelope?.ok === false) {
        return { success: false, status: clineFailureStatus(envelope.error, response.data), error: envelope.error, latency }
      }
      if (envelope?.ok) response = { ...response, data: envelope.data }

      if (!isOllamaResponse(response.data, 'openai_chat')) {
        return {
          success: false,
          status: 502,
          error: response.data?.error
            ? await this.extractErrorMessage(response)
            : 'Upstream returned an invalid OpenAI chat completion',
          latency,
        }
      }

      return {
        success: true,
        status: response.status,
        headers: this.extractHeaders(response.headers),
        body: response.data,
        latency,
      }
    } catch (error) {
      const latency = Date.now() - startTime

      if (error instanceof ModelFeatureError) return { success: false, status: 400, error: error.message, latency }

      return {
        success: false,
        ...upstreamFailure(error, context.signal),
        latency,
      }
    }
  }

  /**
   * Ollama-compatible upstream forward
   */
  private async forwardOllama(
    request: ChatCompletionRequest,
    account: Account,
    provider: Provider,
    actualModel: string,
    startTime: number,
    signal?: AbortSignal,
  ): Promise<ForwardResult> {
    const result = await OllamaAdapter.forward(
      request,
      account,
      provider,
      actualModel,
      proxyStatusManager.getConfig().timeout,
      signal,
    )
    return { ...result, latency: Date.now() - startTime }
  }

  /**
   * DeepSeek Dedicated Forward
   */
  private async forwardDeepSeek(
    request: ChatCompletionRequest,
    account: Account,
    provider: Provider,
    actualModel: string,
    startTime: number
  ): Promise<ForwardResult> {
    try {
      const transformed = this.transformRequestForPromptToolUse(request, provider)
      const transformedRequest = {
        ...request,
        messages: transformed.messages,
        tools: transformed.tools,
      }

      const adapter = new DeepSeekAdapter(provider, account)
      
      const { response, sessionId } = await adapter.chatCompletion({
        _signal: request._signal, _timeout: request._timeout,
        model: request.model,
        messages: transformedRequest.messages as any,
        stream: transformedRequest.stream,
        temperature: transformedRequest.temperature,
        web_search: transformedRequest.web_search,
        reasoning_effort: transformedRequest.reasoning_effort,
        enable_thinking: transformedRequest.enable_thinking,
      })

      const latency = Date.now() - startTime

      if (response.status >= 400) {
        let errorMessage = `HTTP ${response.status}`
        if (response.data) {
          if (typeof response.data === 'string') {
            errorMessage = response.data
          } else if (response.data.msg) {
            errorMessage = response.data.msg
          } else if (response.data.error?.message) {
            errorMessage = response.data.error.message
          }
        }
        return {
          success: false,
          status: response.status,
          error: errorMessage,
          ...retryAfter(response.headers),
          latency,
        }
      }

      // Prepare callback for deleting session
      const deleteSessionCallback = shouldDeleteSession()
        ? async () => {
            try {
              await adapter.deleteSession(sessionId)
            } catch (error) {
              console.error('[DeepSeek] Failed to delete session:', error)
            }
          }
        : undefined

      // DeepSeek always returns streaming response
      const handler = new DeepSeekStreamHandler(
        actualModel,
        sessionId,
        request.stream ? undefined : deleteSessionCallback,
        transformedRequest.web_search,
        thinkingForModel(request) ? 'medium' : undefined,
        transformed.plan,
        request.model
      )
      
      if (request.stream) {
        const transformedStream = await handler.handleStream(response.data)
        if (deleteSessionCallback) afterStream(transformedStream, 'DeepSeek', deleteSessionCallback)

        return {
          success: true,
          status: response.status,
          headers: this.extractHeaders(response.headers),
          stream: transformedStream,
          skipTransform: true,
          latency,
          providerSessionId: sessionId,
        }
      }

      // Non-streaming requests need to collect stream data and convert
      const result = await handler.handleNonStream(response.data)
      
      this.applyToolCallsToResponse(result, transformed)
      
      if (deleteSessionCallback) {
        await deleteSessionCallback()
      }

      return {
        success: true,
        status: response.status,
        headers: this.extractHeaders(response.headers),
        body: result,
        latency,
        providerSessionId: sessionId,
      }
    } catch (error) {
      const latency = Date.now() - startTime
      return {
        success: false,
        ...upstreamFailure(error, request._signal),
        latency,
      }
    }
  }

  /**
   * GLM Dedicated Forward
   */
  private async forwardGLM(
    request: ChatCompletionRequest,
    account: Account,
    provider: Provider,
    actualModel: string,
    startTime: number
  ): Promise<ForwardResult> {
    try {
      const transformed = this.transformRequestForPromptToolUse(request, provider)
      const transformedRequest = {
        ...request,
        messages: transformed.messages,
        tools: transformed.tools,
      }

      const adapter = new GLMAdapter(provider, account)
      const { response, conversationId } = await adapter.chatCompletion({
        _signal: request._signal, _timeout: request._timeout,
        model: actualModel,
        originalModel: request.model,
        messages: transformedRequest.messages,
        stream: transformedRequest.stream,
        temperature: transformedRequest.temperature,
        web_search: transformedRequest.web_search,
        reasoning_effort: transformedRequest.reasoning_effort,
        enable_thinking: transformedRequest.enable_thinking,
        deep_research: transformedRequest.deep_research,
      })

      const latency = Date.now() - startTime

      if (response.status >= 400) {
        let errorMessage = `HTTP ${response.status}`
        if (response.data) {
          if (typeof response.data === 'string') {
            errorMessage = response.data
          } else if (response.data.msg) {
            errorMessage = response.data.msg
          } else if (response.data.message) {
            errorMessage = response.data.message
          } else if (response.data.error?.message) {
            errorMessage = response.data.error.message
          }
        }
        return {
          success: false,
          status: response.status,
          error: errorMessage,
          ...retryAfter(response.headers),
          latency,
        }
      }

      const handler = new GLMStreamHandler(actualModel, undefined, undefined, transformed.plan)
      
      if (request.stream) {
        const transformedStream = await handler.handleStream(response.data)
        
        // If delete session after chat is enabled, we need to handle it after stream ends
        if (shouldDeleteSession()) {
          afterStream(transformedStream, 'GLM', () => {
            const convId = handler.getConversationId()
            return convId ? adapter.deleteConversation(convId) : undefined
          })
        }
        
        return {
          success: true,
          status: response.status,
          headers: this.extractHeaders(response.headers),
          stream: transformedStream,
          skipTransform: true,
          latency,
          providerSessionId: handler.getConversationId(),
        }
      }

      const result = await handler.handleNonStream(response.data)
      
      this.applyToolCallsToResponse(result, transformed)
      
      if (shouldDeleteSession()) {
        const convId = handler.getConversationId()
        if (convId) {
          await adapter.deleteConversation(convId)
        }
      }

      return {
        success: true,
        status: response.status,
        headers: this.extractHeaders(response.headers),
        body: result,
        latency,
        providerSessionId: handler.getConversationId() ?? undefined,
      }
    } catch (error) {
      const latency = Date.now() - startTime
      return {
        success: false,
        ...upstreamFailure(error, request._signal),
        latency,
      }
    }
  }

  private async forwardKimi(
    request: ChatCompletionRequest,
    account: Account,
    provider: Provider,
    actualModel: string,
    startTime: number
  ): Promise<ForwardResult> {
    try {
      const transformed = this.transformRequestForPromptToolUse(request, provider)
      
      const adapter = new KimiAdapter(provider, account)
      const { response, conversationId } = await adapter.chatCompletion({
        _signal: request._signal, _timeout: request._timeout,
        model: actualModel,
        originalModel: request.model,
        messages: transformed.messages,
        stream: request.stream,
        temperature: request.temperature,
        enableThinking: request.enable_thinking,
        enableWebSearch: !!request.web_search,
      })

      const latency = Date.now() - startTime

      if (response.status >= 400) {
        let errorMessage = `HTTP ${response.status}`
        return {
          success: false,
          status: response.status,
          error: errorMessage,
          ...retryAfter(response.headers),
          latency,
        }
      }

      const handler = new KimiStreamHandler(actualModel, conversationId, thinkingForModel(request), transformed.plan)
      
      if (request.stream) {
        const transformedStream = await handler.handleStream(response.data)
        
        // Add delete conversation callback if needed
        if (shouldDeleteSession()) {
          afterStream(transformedStream, 'Kimi', () => {
            const realChatId = handler.getConversationId()
            return realChatId ? adapter.deleteConversation(realChatId) : undefined
          })
        }
        
        return {
          success: true,
          status: response.status,
          headers: this.extractHeaders(response.headers),
          stream: transformedStream,
          skipTransform: true,
          latency,
          providerSessionId: undefined,
        }
      }

      const result = await handler.handleNonStream(response.data)

      this.applyToolCallsToResponse(result, transformed)

      if (shouldDeleteSession()) {
        const realChatId = handler.getConversationId()
        if (realChatId) {
          await adapter.deleteConversation(realChatId)
        }
      }

      return {
        success: true,
        status: response.status,
        headers: this.extractHeaders(response.headers),
        body: result,
        latency,
        providerSessionId: handler.getConversationId() ?? undefined,
      }
    } catch (error) {
      const latency = Date.now() - startTime
      return {
        success: false,
        ...upstreamFailure(error, request._signal),
        latency,
      }
    }
  }

  /**
   * Qwen Dedicated Forward
   */
  private async forwardQwen(
    request: ChatCompletionRequest,
    account: Account,
    provider: Provider,
    actualModel: string,
    startTime: number
  ): Promise<ForwardResult> {
    try {
      const transformed = this.transformRequestForPromptToolUse(request, provider)
      const transformedRequest = {
        ...request,
        messages: transformed.messages,
        tools: transformed.tools,
      }

      const adapter = new QwenAdapter(provider, account)
      const { response, sessionId, reqId } = await adapter.chatCompletion({
        _signal: request._signal, _timeout: request._timeout,
        model: actualModel,
        originalModel: request.model,
        messages: transformedRequest.messages as any,
        stream: request.stream,
        temperature: request.temperature,
        enableThinking: request.enable_thinking,
        enableWebSearch: !!request.web_search,
      })

      const latency = Date.now() - startTime

      if (response.status >= 400) {
        let errorMessage = `HTTP ${response.status}`
        return {
          success: false,
          status: response.status,
          error: errorMessage,
          ...retryAfter(response.headers),
          latency,
        }
      }

      const deleteSessionCallback = shouldDeleteSession()
        ? async (sid: string) => {
            try {
              await adapter.deleteSession(sid)
            } catch (err) {
              console.error('[Qwen] Failed to delete session:', err)
            }
          }
        : undefined

      const handler = new QwenStreamHandler(actualModel, request.stream ? undefined : deleteSessionCallback, transformed.plan)

      if (request.stream) {
        const transformedStream = await handler.handleStream(response.data, response)
        if (deleteSessionCallback) afterStream(transformedStream, 'Qwen', () => {
          const sid = handler.getSessionId() || sessionId
          return sid ? deleteSessionCallback(sid) : undefined
        })

        return {
          success: true,
          status: response.status,
          headers: this.extractHeaders(response.headers),
          stream: transformedStream,
          skipTransform: true,
          latency,
          providerSessionId: sessionId,
        }
      }

      const result = await handler.handleNonStream(response.data, response)

      this.applyToolCallsToResponse(result, transformed)

      const sid = handler.getSessionId()
      if (deleteSessionCallback && sid) {
        await deleteSessionCallback(sid)
      }

      return {
        success: true,
        status: response.status,
        headers: this.extractHeaders(response.headers),
        body: result,
        latency,
        providerSessionId: sessionId,
      }
    } catch (error) {
      const latency = Date.now() - startTime
      return {
        success: false,
        ...upstreamFailure(error, request._signal),
        latency,
      }
    }
  }

  /**
   * Qwen AI (International) Dedicated Forward
   */
  private async forwardQwenAi(
    request: ChatCompletionRequest,
    account: Account,
    provider: Provider,
    actualModel: string,
    startTime: number
  ): Promise<ForwardResult> {
    try {
      const transformed = this.transformRequestForPromptToolUse(request, provider)
      
      const adapter = new QwenAiAdapter(provider, account)
      const { response, chatId, parentId } = await adapter.chatCompletion({
        _signal: request._signal, _timeout: request._timeout,
        model: actualModel,
        originalModel: request.model,
        messages: transformed.messages as any,
        stream: request.stream,
        temperature: request.temperature,
        enable_thinking: request.enable_thinking,
      })

      const latency = Date.now() - startTime

      if (response.status >= 400) {
        let errorMessage = `HTTP ${response.status}`
        return {
          success: false,
          status: response.status,
          error: errorMessage,
          ...retryAfter(response.headers),
          latency,
        }
      }

      const handler = new QwenAiStreamHandler(actualModel)
      handler.setChatId(chatId)

      if (request.stream) {
        const transformedStream = await handler.handleStream(response.data)

        if (shouldDeleteSession()) afterStream(transformedStream, 'QwenAI', () => adapter.deleteChat(chatId))

        return {
          success: true,
          status: response.status,
          headers: this.extractHeaders(response.headers),
          stream: transformedStream,
          skipTransform: true,
          latency,
          providerSessionId: chatId,
        }
      }

      const result = await handler.handleNonStream(response.data)

      this.applyToolCallsToResponse(result, transformed)

      if (shouldDeleteSession()) {
        await adapter.deleteChat(chatId)
      }

      return {
        success: true,
        status: response.status,
        headers: this.extractHeaders(response.headers),
        body: result,
        latency,
        providerSessionId: chatId,
      }
    } catch (error) {
      const latency = Date.now() - startTime
      return {
        success: false,
        ...upstreamFailure(error, request._signal),
        latency,
      }
    }
  }

  /**
   * Z.ai Dedicated Forward
   */
  private async forwardZai(
    request: ChatCompletionRequest,
    account: Account,
    provider: Provider,
    actualModel: string,
    startTime: number
  ): Promise<ForwardResult> {
    console.log('[forwardZai] actualModel:', actualModel)
    console.log('[forwardZai] provider.modelMappings:', provider.modelMappings)
    try {
      const transformed = this.transformRequestForPromptToolUse(request, provider)
      
      const adapter = new ZaiAdapter(provider, account)
      const { response, chatId, requestId } = await adapter.chatCompletion({
        _signal: request._signal, _timeout: request._timeout,
        model: actualModel,
        originalModel: request.model,
        messages: transformed.messages as any,
        stream: request.stream,
        temperature: request.temperature,
        web_search: request.web_search,
        reasoning_effort: request.reasoning_effort,
        enable_thinking: request.enable_thinking,
      })

      const latency = Date.now() - startTime

      if (response.status >= 400) {
        let errorMessage = `HTTP ${response.status}`
        return {
          success: false,
          status: response.status,
          error: errorMessage,
          ...retryAfter(response.headers),
          latency,
        }
      }

      const deleteChatCallback = shouldDeleteSession()
        ? async (cid: string) => {
            try {
              await adapter.deleteChat(cid)
            } catch (error) {
              console.error('[Z.ai] Failed to delete chat:', error)
            }
          }
        : undefined

      const handler = new ZaiStreamHandler(actualModel, request.stream === true ? undefined : deleteChatCallback)
      handler.setChatId(chatId)

      if (request.stream === true) {
        const transformedStream = await handler.handleStream(response.data)
        if (deleteChatCallback) afterStream(transformedStream, 'Z.ai', () => deleteChatCallback(chatId))

        return {
          success: true,
          status: response.status,
          headers: this.extractHeaders(response.headers),
          stream: transformedStream,
          skipTransform: true,
          latency,
          providerSessionId: chatId,
        }
      }

      const result = await handler.handleNonStream(response.data)

      this.applyToolCallsToResponse(result, transformed)
      
      if (deleteChatCallback) {
        await deleteChatCallback(chatId)
      }

      return {
        success: true,
        status: response.status,
        headers: this.extractHeaders(response.headers),
        body: result,
        latency,
        providerSessionId: chatId,
      }
    } catch (error) {
      const latency = Date.now() - startTime
      return {
        success: false,
        ...upstreamFailure(error, request._signal),
        latency,
      }
    }
  }

  /**
   * MiniMax Dedicated Forward
   */
  private async forwardMiniMax(
    request: ChatCompletionRequest,
    account: Account,
    provider: Provider,
    actualModel: string,
    startTime: number
  ): Promise<ForwardResult> {
    console.log('[forwardMiniMax] actualModel:', actualModel)
    console.log('[forwardMiniMax] provider.modelMappings:', provider.modelMappings)
    try {
      const transformed = this.transformRequestForPromptToolUse(request, provider)
      
      const adapter = new MiniMaxAdapter(provider, account)
      const { response, stream, chatId } = await adapter.chatCompletion({
        _signal: request._signal, _timeout: request._timeout,
        model: actualModel,
        originalModel: request.model,
        messages: transformed.messages as any,
        stream: request.stream,
        temperature: request.temperature,
      })

      const latency = Date.now() - startTime

      if (response && response.status >= 400) {
        let errorMessage = `HTTP ${response.status}`
        return {
          success: false,
          status: response.status,
          error: errorMessage,
          ...retryAfter(response.headers),
          latency,
        }
      }

      const deleteChatCallback = shouldDeleteSession()
        ? async (cid: string) => {
            try {
              await adapter.deleteChat(cid)
            } catch (error) {
              console.error('[MiniMax] Failed to delete chat:', error)
            }
          }
        : undefined

      if (request.stream === true && stream) {
        console.log('[forwardMiniMax] Using polling stream')
        
        if (deleteChatCallback) afterStream(stream.stream as unknown as PassThrough, 'MiniMax', () => deleteChatCallback(chatId))
        
        return {
          success: true,
          status: 200,
          headers: {},
          stream: stream.stream as any,
          skipTransform: true,
          latency,
          providerSessionId: chatId,
        }
      }

      if (response) {
        this.applyToolCallsToResponse(response.data, transformed)
        
        if (deleteChatCallback) {
          await deleteChatCallback(chatId)
        }

        return {
          success: true,
          status: response.status,
          headers: this.extractHeaders(response.headers),
          body: response.data,
          latency,
          providerSessionId: chatId,
        }
      }

      return {
        success: false,
        error: 'No response or stream received',
        latency,
      }
    } catch (error) {
      const latency = Date.now() - startTime
      return {
        success: false,
        ...upstreamFailure(error, request._signal),
        latency,
      }
    }
  }

  /**
   * Mimo Dedicated Forward
   * Uses Mimo adapter for Xiaomi AI Studio
   */
  private async forwardMimo(
    request: ChatCompletionRequest,
    account: Account,
    provider: Provider,
    actualModel: string,
    startTime: number
  ): Promise<ForwardResult> {
    try {
      const transformed = this.transformRequestForPromptToolUse(request, provider)
      const transformedRequest = {
        ...request,
        messages: transformed.messages,
        tools: transformed.tools,
      }
      const adapter = new MimoAdapter(provider, account)

      const { response, conversationId, query } = await adapter.chatCompletion({
        _signal: request._signal, _timeout: request._timeout,
        model: actualModel,
        originalModel: request.originalModel || request.model,
        enable_thinking: request.enable_thinking,
        messages: transformedRequest.messages as any,
        stream: transformedRequest.stream,
        temperature: transformedRequest.temperature,
      })

      const latency = Date.now() - startTime

      if (response.status >= 400) {
        let errorMessage = `HTTP ${response.status}`
        return {
          success: false,
          status: response.status,
          error: errorMessage,
          ...retryAfter(response.headers),
          latency,
        }
      }

      const deleteSessionCallback = shouldDeleteSession()
        ? async (sessionId: string) => {
            try {
              await adapter.deleteSession(sessionId)
            } catch (error) {
              console.error('[Mimo] Failed to delete session:', error)
            }
          }
        : undefined

      const handler = new MimoStreamHandler(actualModel, conversationId, 'separate', transformed.plan)

      if (request.stream) {
        const transformedStream = new PassThrough()
        const openAIStream = handler.handleStream(response.data)

        ;(async () => {
          try {
            for await (const chunk of openAIStream) {
              if (transformedStream.destroyed) break
              transformedStream.write(chunk)
            }
            if (!transformedStream.destroyed) {
              await adapter.generateConversationTitle(
                conversationId,
                query,
                handler.getAssistantContentForTitle()
              )
            }
          } catch (error) {
            console.error('[Mimo] Stream error:', error)
          } finally {
            if (deleteSessionCallback) await deleteSessionCallback(conversationId)
            transformedStream.end()
          }
        })()

        return {
          success: true,
          status: response.status,
          headers: this.extractHeaders(response.headers),
          stream: transformedStream,
          skipTransform: true,
          latency,
          providerSessionId: conversationId,
        }
      }

      const result = await handler.handleNonStream(response.data)
      const parsedResult = JSON.parse(result)
      this.applyToolCallsToResponse(parsedResult, transformed)
      await adapter.generateConversationTitle(
        conversationId,
        query,
        handler.getAssistantContentForTitle()
      )
      if (deleteSessionCallback) {
        await deleteSessionCallback(conversationId)
      }

      return {
        success: true,
        status: response.status,
        headers: this.extractHeaders(response.headers),
        body: parsedResult,
        skipTransform: true,
        latency,
        providerSessionId: conversationId,
      }
    } catch (error) {
      const latency = Date.now() - startTime
      console.error('[Mimo] Forward error:', error)
      return {
        success: false,
        ...upstreamFailure(error, request._signal),
        latency,
      }
    }
  }

  /**
   * Perplexity Dedicated Forward
   * Uses Electron's net API to bypass Cloudflare protection
   */
  private async forwardPerplexity(
    request: ChatCompletionRequest,
    account: Account,
    provider: Provider,
    actualModel: string,
    startTime: number
  ): Promise<ForwardResult> {
    console.log('[forwardPerplexity] actualModel:', actualModel)
    try {
      const transformed = this.transformRequestForPromptToolUse(request, provider)
      
      const adapter = new PerplexityAdapter(provider, account)
      
      const { stream, sessionId } = await adapter.chatCompletion({
        _signal: request._signal, _timeout: request._timeout,
        model: actualModel,
        messages: transformed.messages as any,
        stream: request.stream,
        temperature: request.temperature,
      })

      const latency = Date.now() - startTime

      if (request.stream === true) {
        const deleteSessionCallback = shouldDeleteSession()
          ? async () => {
              try {
                await adapter.deleteSession(sessionId)
              } catch (error) {
                console.error('[Perplexity] Failed to delete session:', error)
              }
            }
          : undefined

        const handler = new PerplexityStreamHandler(actualModel, sessionId, undefined, adapter)
        const transformedStream = await handler.handleStream(stream)
        if (deleteSessionCallback) afterStream(transformedStream, 'Perplexity', deleteSessionCallback)

        return {
          success: true,
          status: 200,
          headers: {},
          stream: transformedStream as any,
          skipTransform: true,
          latency,
          providerSessionId: sessionId,
        }
      }

      const handler = new PerplexityStreamHandler(actualModel, sessionId, undefined, adapter)
      const result = await handler.handleNonStream(stream)
      
      this.applyToolCallsToResponse(result, transformed)
      
      if (shouldDeleteSession()) {
        await adapter.deleteSession(sessionId)
      }
      
      return {
        success: true,
        status: 200,
        headers: {},
        body: result,
        latency,
        providerSessionId: sessionId,
      }
    } catch (error) {
      const latency = Date.now() - startTime
      return {
        success: false,
        ...upstreamFailure(error, request._signal),
        latency,
      }
    }
  }

  /**
   * Build Request Headers
   */
  private buildHeaders(provider: Provider, account: Account): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...provider.headers,
    }

    const credentials = account.credentials

    // API keys whose upstream takes them in x-api-key: that header only, never Authorization. Both are
    // set (or removed) after the provider's headers, so a custom header cannot replace the key; an
    // empty key (a local service) sends neither.
    if (provider.upstreamKind === 'api' && provider.apiAuthHeader === 'x-api-key') {
      const withoutAuth = Object.fromEntries(Object.entries(headers)
        .filter(([name]) => !/^(?:authorization|x-api-key)$/i.test(name)))
      return credentials.apiKey ? { ...withoutAuth, 'x-api-key': credentials.apiKey } : withoutAuth
    }

    if (credentials.authorization) {
      headers['Authorization'] = credentials.authorization
    } else if (credentials.token) {
      headers['Authorization'] = `Bearer ${credentials.token}`
    } else if (credentials.apiKey) {
      headers['Authorization'] = `Bearer ${credentials.apiKey}`
    } else if (credentials.accessToken) {
      headers['Authorization'] = `Bearer ${credentials.accessToken}`
    } else if (credentials.refresh_token) {
      headers['Authorization'] = `Bearer ${credentials.refresh_token}`
    } else if (credentials.ticket) {
      headers['Cookie'] = `tongyi_sso_ticket=${credentials.ticket}`
    } else if (credentials.refreshToken) {
      headers['Authorization'] = `Bearer ${credentials.refreshToken}`
    }

    if (credentials.cookie || credentials.sessionToken) {
      headers['Cookie'] = credentials.cookie || credentials.sessionToken
    }

    if (credentials.sessionKey) {
      headers['X-Session-Key'] = credentials.sessionKey
    }

    return headers
  }

  /**
   * Build Request Body. For an API provider whose model has a known models.dev output limit,
   * max_tokens / max_completion_tokens above it are lowered to it (never raised, never added); a
   * limit learned from a refusal (degradation) can only lower them further.
   */
  private buildRequestBody(
    request: ChatCompletionRequest,
    actualModel: string,
    account: Account,
    provider?: Provider
  ): any {
    const forwardedFields = [
      'temperature', 'top_p', 'n', 'stop', 'max_tokens', 'max_completion_tokens',
      'presence_penalty', 'frequency_penalty', 'logit_bias', 'user', 'seed',
      'response_format', 'tools', 'tool_choice', 'parallel_tool_calls',
      'stream_options', 'web_search_options',
    ] as const
    const outputLimit = provider && (request.max_tokens !== undefined || request.max_completion_tokens !== undefined)
      ? apiOutputLimit(provider, actualModel) : undefined
    return {
      ...Object.fromEntries(forwardedFields
        .filter(key => request[key] !== undefined)
        .map(key => [key, key === 'max_tokens' || key === 'max_completion_tokens' ? capMaxTokens(request[key], outputLimit) : request[key]])),
      model: actualModel,
      messages: request.messages,
      stream: request.stream || false,
    }
  }

  /**
   * Extract Response Headers
   */
  private extractHeaders(headers: any): Record<string, string> {
    const result: Record<string, string> = {}

    for (const [key, value] of Object.entries(headers)) {
      if (typeof value === 'string') {
        result[key] = value
      } else if (Array.isArray(value)) {
        result[key] = value.join(', ')
      }
    }

    return result
  }

  /**
   * Extract Error Message
   */
  private async extractErrorMessage(input: AxiosResponse): Promise<string> {
    const response: AxiosResponse = { ...input, data: await readUpstreamErrorBody(input.data) }
    if (response.data) {
      if (typeof response.data === 'string') {
        return response.data
      }

      if (typeof response.data.error === 'string') return response.data.error
      if (response.data.error?.message) {
        return response.data.error.message
      }

      if (response.data.message) {
        return response.data.message
      }

      if (response.data.msg) {
        return response.data.msg
      }

      try {
        return JSON.stringify(response.data)
      } catch {
        return 'Unknown error'
      }
    }

    return `HTTP ${response.status}`
  }
}

export const requestForwarder = new RequestForwarder()
export default requestForwarder
