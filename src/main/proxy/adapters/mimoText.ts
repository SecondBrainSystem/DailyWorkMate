/**
 * MiMo marks its sources as "(citation:3)" inside the text. These markers are removed; everything else is passed on
 * as written. Earlier versions also collapsed all whitespace to single spaces, trimmed every streamed piece and
 * deleted "[3]": words ran together ("Hello" + " world" became "Helloworld"), line breaks and code indentation were
 * lost, and array indexes vanished from code ("arr[0]" became "arr").
 */
const CITATION_START = '(citation'
const withoutCitations = (text: string) => text
  .replace(/从\(citation:\d+\)中[：:]\s*/g, '')
  .replace(/-?\s*citation:\d+[：:]\s*/g, '')
  .replace(/[（\(]\s*citation:\d+(?:,\s*citation:\d+)*\s*[）\)]/g, '')
  .replace(/citation:\d+(?:,\s*citation:\d+)*/g, '')
  .replace(/\(citation:\d+\)/g, '')

/** A complete reply. */
export function stripCitations(text: string): string {
  return withoutCitations(text).trim()
}

/** A marker that opened and never closes is released after this many characters. */
const MAX_HELD = 200

/**
 * One streamed piece. A marker that has opened but not closed yet waits in `buffer` for the next piece, so it is
 * removed even when it arrives in two parts.
 */
export function stripCitationsWithBuffer(text: string, buffer: { value: string }): string {
  let combined = buffer.value + text
  buffer.value = ''
  const open = Math.max(combined.lastIndexOf(CITATION_START), combined.lastIndexOf('（citation'))
  if (open !== -1 && combined.length - open <= MAX_HELD && !/[)）]/.test(combined.slice(open))) {
    buffer.value = combined.slice(open)
    combined = combined.slice(0, open)
  }
  return withoutCitations(combined)
}
