import { createHash, timingSafeEqual } from 'crypto'

/**
 * Compare two secrets in constant time. Both sides are hashed with SHA-256 first, so the
 * buffers passed to timingSafeEqual always have the same length and the comparison time
 * reveals neither the content nor the length of the expected secret.
 * Non-string inputs never match.
 */
export function safeEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const digestA = createHash('sha256').update(a, 'utf8').digest()
  const digestB = createHash('sha256').update(b, 'utf8').digest()
  return timingSafeEqual(digestA, digestB)
}
