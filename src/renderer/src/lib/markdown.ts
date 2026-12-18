/** One piece of a line of Markdown. Markers that are not properly closed stay in a `text` piece. */
export type InlinePart =
  | { kind: 'text' | 'code' | 'strong' | 'em' | 'strongEm' | 'del'; text: string }
  | { kind: 'link'; text: string; href: string }

// An asterisk only opens emphasis when no letter or digit touches its outer side and no space its
// inner side. Otherwise "5*3=15 and 4*2=8" or "x**2 + y**2" would lose its operators.
const INLINE = new RegExp([
  /`[^`\n]+`/,
  /(?<![\w*])\*\*\*(?!\s)[^*\n]*[^\s*]\*\*\*(?!\*)/,
  /(?<![\w*])\*\*(?!\s)[^*\n]*[^\s*]\*\*(?!\*)/,
  /(?<![\w*])\*(?!\s)[^*\n]*[^\s*]\*(?![\w*])/,
  /~~[^~\n]+~~/,
  /\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/,
].map(pattern => pattern.source).join('|'), 'g')

function matched(text: string): InlinePart {
  if (text.startsWith('`')) return { kind: 'code', text: text.slice(1, -1) }
  if (text.startsWith('***')) return { kind: 'strongEm', text: text.slice(3, -3) }
  if (text.startsWith('**')) return { kind: 'strong', text: text.slice(2, -2) }
  if (text.startsWith('*')) return { kind: 'em', text: text.slice(1, -1) }
  if (text.startsWith('~~')) return { kind: 'del', text: text.slice(2, -2) }
  const split = text.indexOf('](')
  return { kind: 'link', text: text.slice(1, split), href: text.slice(split + 2, -1) }
}

/** Splits a line into its inline pieces, in order. */
export function parseInline(line: string): InlinePart[] {
  const parts: InlinePart[] = []
  let end = 0
  for (const match of line.matchAll(INLINE)) {
    if (match.index > end) parts.push({ kind: 'text', text: line.slice(end, match.index) })
    parts.push(matched(match[0]))
    end = match.index + match[0].length
  }
  if (end < line.length) parts.push({ kind: 'text', text: line.slice(end) })
  return parts
}

export interface ListItem { indent: number; marker: string; text: string }

export function parseListItem(line: string): ListItem | null {
  const match = line.match(/^(\s*)([-*]|\d+\.)\s+(.+)/)
  return match && { indent: match[1].replace(/\t/g, '    ').length, marker: match[2], text: match[3] }
}

/**
 * Nesting level (0 = outermost) of a list item. `indents` holds the indentation of the levels that
 * are open and is updated, so 2, 3 and 4 space indentation all nest one level at a time.
 */
export function listLevel(indents: number[], indent: number): number {
  while (indents.length > 1 && indent < indents[indents.length - 1]) indents.pop()
  if (indents.length === 1 && indent < indents[0]) indents[0] = indent
  if (indents.length === 0 || indent > indents[indents.length - 1] + 1) indents.push(indent)
  return indents.length - 1
}
