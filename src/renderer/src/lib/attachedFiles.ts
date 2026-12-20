/**
 * The assistant chat sends text files inside the message, after the typed text:
 * `\n\n<attached-file name="notes.txt">\n…\n</attached-file>` (the name is JSON-quoted).
 * The chat shows and copies such a message with a "📎 name" line per file instead of its content.
 */
const ATTACHED_FILE = /(?:^|\n\n)<attached-file name=("(?:[^"\\\n]|\\.)*")>\n([\s\S]*?)\n<\/attached-file>/g

export interface AttachedFile { name: string; content: string }

export function attachedFileBlock(file: AttachedFile): string {
  return '\n\n<attached-file name=' + JSON.stringify(file.name) + '>\n' + file.content + '\n</attached-file>'
}

function fileName(quoted: string): string {
  try {
    const name: unknown = JSON.parse(quoted)
    return typeof name === 'string' ? name : quoted
  } catch { return quoted }
}

/** The message as shown and copied: each attached file becomes a "📎 name" line. */
export function showAttachedFiles(text: string): string {
  return text.replace(ATTACHED_FILE, (match: string, name: string) => (match.startsWith('\n') ? '\n' : '') + '📎 ' + fileName(name))
}

/** The typed text and the files of a sent message, e.g. to edit it again. */
export function splitAttachedFiles(text: string): { text: string; files: AttachedFile[] } {
  const files: AttachedFile[] = []
  const typed = text.replace(ATTACHED_FILE, (_match: string, name: string, content: string) => {
    files.push({ name: fileName(name), content })
    return ''
  })
  return { text: typed.trimEnd(), files }
}
