/**
 * Whether a store file holds the legacy plaintext JSON rather than the encrypted format, which is 16 random bytes,
 * a colon and the ciphertext.
 *
 * The first character alone cannot tell them apart: the random bytes begin with "{" (or whitespace and "{") about
 * once in 250 writes. The file was then opened without its key, failed to parse, and the application could not
 * start again until data.json was removed by hand. Plaintext is therefore only what parses as a JSON object.
 */
export function isPlaintextStore(bytes: Uint8Array): boolean {
  // trim() also removes a byte order mark.
  const text = Buffer.from(bytes).toString('utf8').trim()
  if (!text.startsWith('{')) return false
  try {
    const value: unknown = JSON.parse(text)
    return !!value && typeof value === 'object' && !Array.isArray(value)
  } catch { return false }
}
