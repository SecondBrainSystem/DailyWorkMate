import { Fragment, createElement, memo, type ReactNode } from 'react'
import { CopyTextButton } from '@/components/ui/copy-text-button'
import { listLevel } from '@/lib/markdown'
import { proseBlocks } from '@/lib/proseBlocks'

// An asterisk opens emphasis only when no letter, digit or asterisk touches its outer side and no space its inner side,
// so "2 * 3 * 4", "5*3=15", "x**2 + y**2" and "*.txt and *.md" stay plain. Bare http(s) addresses become links; they
// stop at spaces, quotes, brackets and non-ASCII text. One group: split() puts the matched spans at the odd positions.
const INLINE = new RegExp('(' + [
  /`[^`\n]+`/,
  /(?<![\w*])\*\*\*(?!\s)[^*\n]*?[^\s*]\*\*\*(?!\*)/,
  /(?<![\w*])\*\*(?!\s)[^*\n]*?[^\s*]\*\*(?!\*)/,
  /(?<![\w*])\*(?!\s)[^*\n]*?[^\s*]\*(?![\w*])/,
  /~~(?=\S)[^~\n]*?\S~~/,
  /\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/,
  /https?:\/\/[\w\-.~:/?#@!$&+,;=%]+/,
].map(pattern => pattern.source).join('|') + ')', 'g')
const external = (href: string, label: ReactNode, key?: number) => <a key={key} href={href} target="_blank" rel="noreferrer" className="underline">{label}</a>

function inline(text: string): ReactNode[] {
  return text.split(INLINE).map((part, index) => {
    if (index % 2 === 0) return part ? <Fragment key={index}>{part}</Fragment> : null
    if (part.startsWith('`')) return <code key={index} className="rounded bg-foreground/10 px-1 font-mono">{part.slice(1, -1)}</code>
    if (part.startsWith('***')) return <strong key={index}><em>{inline(part.slice(3, -3))}</em></strong>
    if (part.startsWith('**')) return <strong key={index}>{inline(part.slice(2, -2))}</strong>
    if (part.startsWith('~~')) return <del key={index}>{inline(part.slice(2, -2))}</del>
    if (part.startsWith('*')) return <em key={index}>{inline(part.slice(1, -1))}</em>
    const link = part.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/)
    if (link) return external(link[2], link[1], index)
    // Sentence punctuation right after an address is not part of it.
    const [, address = part, trailing = ''] = part.match(/^(.*?)([.,;:!?]*)$/) || []
    return <Fragment key={index}>{external(address, address)}{trailing}</Fragment>
  })
}

const cells = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim())
const HEADING_SIZE = ['text-[1.2em]', 'text-[1.1em]', 'text-[1.05em]', '', '', '']
/** One block of prose. `continues`: more prose follows it, so its last line keeps its line break. */
function prose(part: string, continues = false): ReactNode[] {
  const lines = part.split('\n'), result: ReactNode[] = []
  // Indentation of the open list levels (see listLevel): 2, 3 and 4 space indentation nest one level at a time.
  const listIndents: number[] = []
  for (let row = 0; row < lines.length; row++) {
    const line = lines[row]
    // Only a line with a bar can start a table, so most lines skip the cell splitting.
    const header = line.includes('|') ? cells(line) : [], separator = header.length > 1 ? cells(lines[row + 1] || '') : []
    if (header.length > 1 && header.length === separator.length && separator.every(cell => /^:?-{3,}:?$/.test(cell))) {
      const body: string[][] = []
      let next = row + 2
      while (next < lines.length && lines[next].includes('|')) { body.push(cells(lines[next])); next++ }
      result.push(<div key={row} className="max-w-full overflow-x-auto rounded border"><table className="w-full border-collapse text-sm"><thead><tr>{header.map((cell, column) => <th key={column} scope="col" className="border-b bg-muted px-3 py-2 text-left">{inline(cell)}</th>)}</tr></thead><tbody>{body.map((values, index) => <tr key={index}>{header.map((_, column) => <td key={column} className="border-b px-3 py-2">{inline(values[column] || '')}</td>)}</tr>)}</tbody></table></div>)
      row = next - 1
      continue
    }
    const heading = line.match(/^(#{1,6})\s+(.+)/), list = line.match(/^(\s*)([-*+]|\d+\.)\s+(.+)/), quote = line.match(/^>\s?(.*)/)
    // A blank or indented line may continue a list; any other text ends it.
    if (!list && /^\S/.test(line)) listIndents.length = 0
    // "---", "***" or "___" alone is a rule; checked before lists so "* * *" is not a bullet.
    if (heading) result.push(createElement(`h${heading[1].length}`, { key: row, className: 'mt-3 font-semibold ' + HEADING_SIZE[heading[1].length - 1] }, inline(heading[2])))
    else if (/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line)) result.push(<hr key={row} className="my-2 border-border" />)
    else if (list) {
      // Nested items keep their level; "[ ]" and "[x]" items are tasks.
      const depth = Math.min(6, listLevel(listIndents, list[1].replace(/\t/g, '    ').length))
      const task = list[3].match(/^\[([ xX])\]\s+/)
      const marker = task ? (task[1] === ' ' ? '☐' : '☑') : /\d/.test(list[2]) ? list[2] : depth % 2 ? '◦' : '•'
      result.push(<div key={row} style={{ paddingLeft: 0.75 + depth * 1.25 + 'rem' }}>{marker} {inline(task ? list[3].slice(task[0].length) : list[3])}</div>)
    }
    else if (quote) result.push(<blockquote key={row} className="border-l-2 pl-3 text-muted-foreground">{inline(quote[1])}</blockquote>)
    else result.push(<Fragment key={row}>{inline(line)}{row < lines.length - 1 || continues ? '\n' : ''}</Fragment>)
  }
  return result
}

// Memoized per block: while a reply streams, only its last block (or the code being written) changes, so an update
// no longer parses and rebuilds the whole answer and its cost stops growing with the answer's length.
const ProseBlock = memo(function ProseBlock({ text, continues }: { text: string; continues: boolean }) {
  return <>{prose(text, continues)}</>
})
const CodeBlock = memo(function CodeBlock({ part }: { part: string }) {
  const first = part.indexOf('\n'), language = part.slice(3, first).trim()
  const code = part.slice(first + 1).replace(/\n?```$/, '')
  return <div className="overflow-hidden rounded-lg border"><div className="flex items-center justify-between bg-muted px-3 py-1 text-xs"><span>{language}</span><CopyTextButton text={code} className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40" /></div><pre className="overflow-x-auto p-3 text-sm"><code>{code}</code></pre></div>
})

/** Text-only Markdown rendering: raw HTML is always escaped by React. Memoized: streaming re-renders only the changed message. */
export const MessageMarkdown = memo(function MessageMarkdown({ text }: { text: string }) {
  const parts = text.split(/(```[^\n]*\n[\s\S]*?(?:```|$))/g)
  return <div className="space-y-3 break-words text-base leading-relaxed">{parts.map((part, index) => part.startsWith('```')
    ? <CodeBlock key={index} part={part} />
    : <div key={index} className="whitespace-pre-wrap">{proseBlocks(part).map((block, at, blocks) => <ProseBlock key={at} text={block} continues={at < blocks.length - 1} />)}</div>)}</div>
})
