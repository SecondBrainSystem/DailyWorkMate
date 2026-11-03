import { INTERNAL_INFERENCE_HEADERS, type InternalInferenceRequest } from '../../shared/inference'

// Kept free of Electron and proxy imports so tests can run every renderer request through the real check.
const MAX_REQUEST_BYTES = 50 * 1024 * 1024
const allowedHeaders = new Set(INTERNAL_INFERENCE_HEADERS)

export function validateInferenceId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(id)) throw new Error('Invalid inference request ID')
}

/** Only the three desktop operations are accepted; arbitrary URLs and upstream credentials are never forwarded. */
export function validateInferenceRequest(input: unknown): InternalInferenceRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid inference request')
  const request = input as InternalInferenceRequest
  validateInferenceId(request.id)
  if (!['/v1/models', '/v1/models/verify', '/v1/chat/completions'].includes(request.path)) throw new Error('Unsupported inference operation')
  const method = request.path === '/v1/models' ? 'GET' : 'POST'
  if (request.method !== undefined && request.method !== method) throw new Error('Unsupported inference method')
  if (request.headers !== undefined && (!request.headers || typeof request.headers !== 'object' || Array.isArray(request.headers))) throw new Error('Invalid inference headers')
  const headers = Object.fromEntries(Object.entries(request.headers || {}).map(([key, value]) => {
    const normalized = key.toLowerCase()
    if (!allowedHeaders.has(normalized) || typeof value !== 'string' || value.length > 4096 || /[\r\n]/.test(value)) throw new Error('Unsupported inference header')
    return [normalized, value]
  }))
  let body = request.body
  if (body !== undefined) {
    const encoded = typeof body === 'string' ? body : JSON.stringify(body)
    if (typeof encoded !== 'string' || Buffer.byteLength(encoded, 'utf8') > MAX_REQUEST_BYTES) throw new Error('Inference request body exceeds 50 MB')
    if (typeof body === 'string') {
      try { body = JSON.parse(body) } catch { throw new Error('Inference request body must contain valid JSON') }
    }
  }
  if (method === 'GET' && body !== undefined) throw new Error('Model listing does not accept a request body')
  return { id: request.id, path: request.path, method, headers, ...(body === undefined ? {} : { body }) }
}
