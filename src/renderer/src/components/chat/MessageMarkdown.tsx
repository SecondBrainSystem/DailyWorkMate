import { Fragment, createElement, memo, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { listLevel, parseInline, parseListItem } from '@/lib/markdown'

function inline(text: string): ReactNode[] {
  return parseInline(text).map((part, index) => {
    switch (part.kind) {
      case 'code': return <code key={index} className="rounded bg-foreground/10 px-1 font-mono">{part.text}</code>
      case 'strong': return <strong key={index}>{inline(part.text)}</strong>
      case 'strongEm': return <strong key={index}><em>{inline(part.text)}</em></strong>
      case 'em': return <em key={index}>{inline(part.text)}</em>
      case 'del': return <del key={index}>{inline(part.text)}</del>
      case 'link': return <a key={index} href={part.href} target="_blank" rel="noreferrer" className="underline">{part.text}</a>
      default: return <Fragment key={index}>{part.text}</Fragment>
    }
  })
}

function CopyCode({ code }: { code: string }) {
  const { t } = useTranslation()
  const [result, setResult] = useState<'copied' | 'error' | null>(null)
  const copy = async () => {
    try { await navigator.clipboard.writeText(code); setResult('copied') }
    catch { setResult('error') }
  }
  return <button type="button" className="-my-0.5 -mr-1.5 grid h-6 w-6 shrink-0 place-items-center rounded-md text-sm text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60" aria-label={t('common.copy')} title={result ? t(`common.${result}`) : t('common.copy')} onClick={() => void copy()}>{result === 'copied' ? '✓' : result === 'error' ? '!' : '⧉'}</button>
}

const cells = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim())
function prose(part: string): ReactNode[] {
  const lines = part.split('\n'), result: ReactNode[] = []
  let listIndents: number[] = []
  for (let row = 0; row < lines.length; row++) {
    const line = lines[row]
    const header = cells(line), separator = cells(lines[row + 1] || '')
    if (line.includes('|') && header.length > 1 && header.length === separator.length && separator.every(cell => /^:?-{3,}:?$/.test(cell))) {
      const body: string[][] = []
      let next = row + 2
      while (next < lines.length && lines[next].includes('|')) { body.push(cells(lines[next])); next++ }
      result.push(<div key={row} className="max-w-full overflow-x-auto rounded border"><table className="w-full border-collapse text-sm"><thead><tr>{header.map((cell, column) => <th key={column} scope="col" className="border-b bg-muted px-3 py-2 text-left">{inline(cell)}</th>)}</tr></thead><tbody>{body.map((values, index) => <tr key={index}>{header.map((_, column) => <td key={column} className="border-b px-3 py-2">{inline(values[column] || '')}</td>)}</tr>)}</tbody></table></div>)
      row = next - 1
      continue
    }
    const heading = line.match(/^(#{1,6})\s+(.+)/), list = parseListItem(line), quote = line.match(/^>\s?(.*)/)
    // A blank or indented line may continue a list; any other text ends it.
    if (!list && /^\S/.test(line)) listIndents = []
    if (heading) result.push(createElement(`h${heading[1].length}`, { key: row, className: 'mt-3 font-semibold' }, inline(heading[2])))
    else if (list) {
      const level = Math.min(listLevel(listIndents, list.indent), 6)
      result.push(<div key={row} style={{ paddingLeft: `${0.75 + level * 1.25}rem` }}>{/\d/.test(list.marker) ? list.marker : level % 2 ? '◦' : '•'} {inline(list.text)}</div>)
    }
    else if (quote) result.push(<blockquote key={row} className="border-l-2 pl-3 text-muted-foreground">{inline(quote[1])}</blockquote>)
    else result.push(<Fragment key={row}>{inline(line)}{row < lines.length - 1 ? '\n' : ''}</Fragment>)
  }
  return result
}

/** Text-only Markdown rendering: raw HTML is always escaped by React. Memoized: streaming re-renders only the changed message. */
export const MessageMarkdown = memo(function MessageMarkdown({ text }: { text: string }) {
  const parts = text.split(/(```[^\n]*\n[\s\S]*?(?:```|$))/g)
  return <div className="space-y-3 break-words text-base leading-relaxed">{parts.map((part, index) => {
    if (part.startsWith('```')) {
      const first = part.indexOf('\n'), language = part.slice(3, first).trim()
      const code = part.slice(first + 1).replace(/```$/, '')
      return <div key={index} className="overflow-hidden rounded-lg border"><div className="flex items-center justify-between bg-muted px-3 py-1 text-xs"><span>{language}</span><CopyCode code={code} /></div><pre className="overflow-x-auto p-3 text-sm"><code>{code}</code></pre></div>
    }
    return <div key={index} className="whitespace-pre-wrap">{prose(part)}</div>
  })}</div>
})
