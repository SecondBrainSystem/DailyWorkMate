/** Desktop-only inference transport. It never opens a local listening port. */
export interface InternalInferenceRequest {
  id: string
  path: '/v1/models' | '/v1/models/verify' | '/v1/chat/completions'
  method?: 'GET' | 'POST'
  body?: unknown
  headers?: Record<string, string>
}

export interface InternalInferenceResponse {
  status: number
  headers: Record<string, string>
  body?: unknown
  stream?: boolean
}

export interface InternalInferenceEvent {
  id: string
  data?: string
  done?: boolean
  error?: string
}

export interface InternalInferenceAPI {
  request(input: InternalInferenceRequest): Promise<InternalInferenceResponse>
  onData(callback: (event: InternalInferenceEvent) => void): () => void
  cancel(id: string): Promise<void>
}

/** Request headers the internal inference service accepts; anything else is rejected. */
export const INTERNAL_INFERENCE_HEADERS: readonly string[] = [
  'content-type', 'x-enable-thinking', 'x-enable-vision', 'x-reasoning-effort',
  'x-web-search', 'x-deep-research', 'x-dailyworkmate-model-selection', 'x-opencode-session', 'x-refresh-free-models',
]
