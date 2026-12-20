import { StringDecoder } from 'node:string_decoder'

/**
 * Decodes the chunks of one stream as UTF-8. A character whose bytes arrive in two chunks is kept whole;
 * `chunk.toString()` per chunk turned it into replacement characters (Chinese text broke at read boundaries).
 */
export function utf8Decoder(): (chunk: Buffer | string) => string {
  const decoder = new StringDecoder('utf8')
  return chunk => typeof chunk === 'string' ? chunk : decoder.write(chunk)
}
