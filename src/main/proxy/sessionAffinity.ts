import { createHash } from 'node:crypto'

/**
 * Session affinity for every upstream: later turns of one conversation stay on the routing-group
 * member and account that last answered it, which keeps provider-side prompt caches warm. A
 * session id is a routing hint, never an authorization grant; keys are hashed, never stored raw.
 *
 * Header list adapted from yetone/magpie (MIT): internal/gateway/gateway.go (sessionHeaders).
 */
const OPENCODE_SESSION = /^ses_[A-Za-z0-9_-]{1,160}$/
const GENERIC_SESSION = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,199}$/
/**
 * Checked in order; the first valid value names the session. `session_id` (no `x-` prefix) is what
 * Codex sends on `/v1/responses`; it comes after the established headers and before the body's
 * `session_id`. Codex's body field `prompt_cache_key` carries the same conversation id but is dropped
 * when the Responses request is converted to Chat, so the header is the source used for Codex.
 */
const SESSION_HEADERS: readonly { name: string; pattern: RegExp }[] = [
  { name: 'x-session-id', pattern: GENERIC_SESSION },
  { name: 'x-claude-code-session-id', pattern: GENERIC_SESSION },
  { name: 'x-opencode-session-id', pattern: OPENCODE_SESSION },
  { name: 'session_id', pattern: GENERIC_SESSION },
]

const hash = (parts: readonly unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('base64url')
const valid = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value)

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
    ? (part as { text: string }).text : '').join('\n')
}

/** The client's own credential, so two clients sending the same first message do not share a key. */
function clientKey(headers: Record<string, unknown>): string {
  const auth = headers.authorization
  const apiKey = headers['x-api-key']
  return typeof auth === 'string' ? auth : typeof apiKey === 'string' ? apiKey : ''
}

/**
 * The affinity key of a request, scoped by the requested model (or group). The session is named by
 * the headers `x-session-id`, `x-claude-code-session-id`, `x-opencode-session-id`, `session_id`
 * (Codex), or else the body's `session_id`; without one, by the first user message together with the
 * client's key. Undefined when neither exists.
 */
export function sessionAffinityKey(
  headers: Record<string, unknown>,
  body: { messages?: readonly { role?: unknown; content?: unknown }[]; session_id?: unknown } | undefined,
  scope: string,
): string | undefined {
  for (const { name, pattern } of SESSION_HEADERS) {
    if (valid(headers[name], pattern)) return hash(['session', headers[name], scope])
  }
  if (valid(body?.session_id, GENERIC_SESSION)) return hash(['session', body!.session_id, scope])
  const first = Array.isArray(body?.messages) ? body!.messages.find(message => message?.role === 'user') : undefined
  const text = textOf(first?.content).trim()
  if (!text) return undefined
  return hash(['first-user', text, clientKey(headers), scope])
}

/** Where a session was last answered: the group member (or the model itself) and the account. */
export interface AffinityTarget {
  member: string
  /** Absent for the free pools, which have no accounts. */
  accountId?: string
}

export const sameTarget = (left: AffinityTarget, right: AffinityTarget) =>
  left.member === right.member && left.accountId === right.accountId

export class SessionAffinity<T = string> {
  private entries: ReadonlyMap<string, { value: T; expiresAt: number }> = new Map()
  private readonly limit: number
  private readonly ttl: number
  private readonly now: () => number
  private readonly same: (left: T, right: T) => boolean
  constructor(limit = 1024, ttl = 30 * 60 * 1000, now = Date.now, same: (left: T, right: T) => boolean = Object.is) {
    this.limit = limit; this.ttl = ttl; this.now = now; this.same = same
  }

  get(key: string | undefined): T | undefined {
    if (!key) return undefined
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (entry.expiresAt <= this.now()) { this.forget(key, entry.value); return undefined }
    return entry.value
  }

  remember(key: string | undefined, value: T): void {
    if (!key) return
    this.entries = new Map([
      ...[...this.entries].filter(([existing]) => existing !== key),
      [key, { value, expiresAt: this.now() + this.ttl }] as const,
    ].slice(-this.limit))
  }

  /** Forget the binding only while it still points at `value`: an older failure cannot erase a newer success. */
  forget(key: string | undefined, value: T): void {
    const entry = key ? this.entries.get(key) : undefined
    if (key && entry && this.same(entry.value, value)) {
      this.entries = new Map([...this.entries].filter(([existing]) => existing !== key))
    }
  }

  clear(): void {
    this.entries = new Map()
  }
}

/** Shared by every inbound route and upstream kind. */
export const sessionAffinity = new SessionAffinity<AffinityTarget>(1024, 30 * 60 * 1000, Date.now, sameTarget)
