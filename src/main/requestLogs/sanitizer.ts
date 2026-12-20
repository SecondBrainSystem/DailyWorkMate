import type { RequestAttempt, RequestLogEntry } from '../store/types.ts'
import type { RequestLogConfig } from './types.ts'
import { redactSecrets } from '../../shared/redaction.ts'

export function sanitizeRequestLogEntry(
  entry: Omit<RequestLogEntry, 'id'>,
  config: RequestLogConfig,
): Omit<RequestLogEntry, 'id'> {
  const text = (value: string | undefined, limit: number) => truncateText(
    value && config.redactSensitiveData ? String(redactSecrets(value)) : value, limit,
  )
  return {
    ...entry,
    userInput: text(entry.userInput, 500),
    errorStack: text(entry.errorStack, 4000),
    responsePreview: text(entry.responsePreview, 1000),
    errorMessage: text(entry.errorMessage, 1000),
    requestBody: config.includeBodies ? sanitizeRequestLogBody(entry.requestBody, config) : undefined,
    responseBody: config.includeBodies ? sanitizeRequestLogBody(entry.responseBody, config) : undefined,
    requestId: typeof entry.requestId === 'string' ? entry.requestId.slice(0, MAX_REQUEST_ID_CHARS) || undefined : undefined,
    attempts: sanitizeAttempts(entry.attempts, value => text(value, MAX_ATTEMPT_ERROR_CHARS)),
  }
}

/** A request rarely makes more attempts; a runaway chain must not bloat the log file. */
const MAX_ATTEMPTS = 20
const MAX_ATTEMPT_ERROR_CHARS = 500
const MAX_REQUEST_ID_CHARS = 128

/** Keep only well-formed attempts with bounded text; saved logs are read back through here too. */
function sanitizeAttempts(value: unknown, errorText: (value: string | undefined) => string | undefined): RequestAttempt[] | undefined {
  if (!Array.isArray(value)) return undefined
  const short = (item: unknown, limit = 200) => typeof item === 'string' && item ? item.slice(0, limit) : undefined
  const attempts = value.slice(0, MAX_ATTEMPTS).flatMap((item): RequestAttempt[] => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return []
    const attempt = item as Record<string, unknown>
    const model = short(attempt.model, 512)
    if (!model || typeof attempt.success !== 'boolean') return []
    const status = typeof attempt.status === 'number' && Number.isInteger(attempt.status) ? attempt.status : undefined
    const duration = typeof attempt.durationMs === 'number' && Number.isFinite(attempt.durationMs) ? Math.max(0, Math.round(attempt.durationMs)) : 0
    const fields: RequestAttempt = {
      providerId: short(attempt.providerId), providerName: short(attempt.providerName), accountId: short(attempt.accountId),
      accountName: short(attempt.accountName), model, member: short(attempt.member, 512), success: attempt.success, status,
      failureKind: short(attempt.failureKind, 40), error: errorText(typeof attempt.error === 'string' ? attempt.error : undefined), durationMs: duration,
    }
    return [Object.fromEntries(Object.entries(fields).filter(([, field]) => field !== undefined)) as unknown as RequestAttempt]
  })
  return attempts.length ? attempts : undefined
}

export function sanitizeRequestLogUpdates(
  updates: Partial<RequestLogEntry>,
  config: RequestLogConfig,
): Partial<RequestLogEntry> {
  // A partial update must never create absent fields and erase the initial request.
  const sanitized = sanitizeRequestLogEntry(updates as Omit<RequestLogEntry, 'id'>, config)
  return Object.fromEntries(Object.keys(updates)
    .filter(key => updates[key as keyof RequestLogEntry] !== undefined)
    .map(key => [key, sanitized[key as keyof typeof sanitized]]))
}

export function trimRequestLogsToMaxEntries(
  entries: RequestLogEntry[],
  config: RequestLogConfig,
): RequestLogEntry[] {
  const maxEntries = Math.max(0, config.maxEntries)
  if (maxEntries === 0) {
    return []
  }

  if (entries.length <= maxEntries) {
    return entries
  }

  return entries.slice(entries.length - maxEntries)
}

function sanitizeRequestLogBody(value: string | undefined, config: RequestLogConfig): string | undefined {
  if (!value) return value

  const redacted = config.redactSensitiveData ? redactSensitiveText(value) : value
  return truncateText(redacted, config.maxBodyChars)
}

function truncateText(value: string | undefined, maxChars: number): string | undefined {
  if (!value) return value
  if (maxChars <= 0) return undefined
  if (value.length <= maxChars) return value
  // Saved logs are sanitized again when loaded; text already cut at this limit keeps its original count.
  if (/^\.\.\.\[truncated \d+ chars\]$/.test(value.slice(maxChars))) return value
  return `${value.slice(0, maxChars)}...[truncated ${value.length - maxChars} chars]`
}

function redactSensitiveText(value: string): string {
  try { return JSON.stringify(redactSecrets(JSON.parse(value))) }
  catch { return String(redactSecrets(value)) }
}
