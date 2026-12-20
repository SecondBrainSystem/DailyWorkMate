/**
 * Prose cut wherever text follows a blank line. A table, list or paragraph never crosses such a cut, so every block
 * renders by itself exactly as it did inside the whole text (components/chat/MessageMarkdown), and while a reply
 * streams only the last block changes. Joining the blocks with a line break gives the text back.
 */
export function proseBlocks(part: string): string[] {
  const lines = part.split('\n'), blocks: string[] = []
  let start = 0
  for (let row = 1; row < lines.length; row++) {
    if (lines[row].trim() && !lines[row - 1].trim()) { blocks.push(lines.slice(start, row).join('\n')); start = row }
  }
  blocks.push(lines.slice(start).join('\n'))
  return blocks
}
