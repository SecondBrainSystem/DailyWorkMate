// Adapted from yetone/magpie (MIT): internal/catalog/samemodel.go
//
// A model's id as vendors agree on it, used to find a model that models.dev lists under
// another spelling. The order follows the Chat2API plan (WP7), which differs from magpie
// in two places: only the prefix before the first "/" is removed (magpie keeps the part
// after the last "/"), and a dashed date snapshot ("-2025-05-14") is removed as well.

/** `-20250514`, `@20250514` (Vertex) or `-2025-05-14` at the end of an id. */
const SNAPSHOT_DATE = /[-@](?:20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))$/
/** Runs of whitespace, `.`, `_` and `-` become one `-`. */
const GAPS = /[\s._-]+/g

/** Strip the vendor prefix before the first `/` ("anthropic/claude-x" -> "claude-x"). */
export function stripVendorPrefix(id: string): string {
  const slash = id.indexOf('/')
  return slash >= 0 ? id.slice(slash + 1) : id
}

/**
 * Normalise a model id:
 * 1. lowercase; 2. drop a `:free` suffix; 3. drop the vendor prefix before the first `/`;
 * 4. drop a date snapshot suffix (`-20250514`, `-2025-05-14`); 5. spell `.` and `_` as `-`.
 * Other variants (`:batch`, `-thinking`, four-digit releases such as `-2507`) are kept.
 */
export function normalizeModelId(id: string): string {
  if (typeof id !== 'string') return ''
  let key = id.trim().toLowerCase()
  if (key.endsWith(':free')) key = key.slice(0, -':free'.length)
  key = stripVendorPrefix(key)
  key = key.replace(SNAPSHOT_DATE, '')
  return key.replace(GAPS, '-').replace(/^-+|-+$/g, '')
}
