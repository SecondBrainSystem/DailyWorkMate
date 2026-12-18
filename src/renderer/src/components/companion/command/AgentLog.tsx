import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, ChevronRight, CircleAlert, FileText, LoaderCircle, Wrench } from 'lucide-react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { groupEntries } from '@/lib/commandRuns'
import { useErrorText } from '@/lib/errors'
import type { AgentEntry } from '@shared/orchestration'

// Agents repeat what they read, so nothing is loaded by itself: pictures become links.
const components: Components = {
  a: ({ href, children }) => href ? <a href={href} target="_blank" rel="noreferrer">{children}</a> : <span>{children}</span>,
  img: ({ src, alt }) => typeof src === 'string' && src ? <a href={src} target="_blank" rel="noreferrer">{alt || src}</a> : <span>{alt}</span>,
  table: ({ children }) => <div className="command-table"><table>{children}</table></div>,
}
export function AgentMarkdown({ text }: { text: string }) {
  return <div className="command-markdown"><Markdown remarkPlugins={[remarkGfm]} components={components} urlTransform={url => /^https?:\/\//i.test(url) ? url : ''}>{text}</Markdown></div>
}

function Tools({ entries }: { entries: AgentEntry[] }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const last = entries[entries.length - 1], running = entries.some(entry => entry.status === 'running'), failed = entries.filter(entry => entry.status === 'error').length
  const line = (entry: AgentEntry) => <><code>{entry.name}</code><span>{entry.text}</span></>
  const icon = (entry: AgentEntry) => entry.status === 'running' ? <LoaderCircle size={12} className="animate-spin" aria-hidden="true" /> : entry.status === 'error' ? <CircleAlert size={12} className="is-failed" aria-hidden="true" /> : <Check size={12} aria-hidden="true" />
  return <div className="command-tools">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}><ChevronRight size={13} className={open ? 'rotate-90' : ''} aria-hidden="true" />{running ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" /> : <Wrench size={13} aria-hidden="true" />}
      <b>{t('command.log.tools', { count: entries.length })}</b>{!!failed && <em>{t('command.log.failed', { count: failed })}</em>}{!open && <span className="command-tool-line">{line(last)}</span>}</button>
    {open && <ol>{entries.map(entry => <li key={entry.id}>{icon(entry)}<span className="command-tool-line" title={entry.text}>{line(entry)}</span></li>)}</ol>}
  </div>
}

/** What an agent was told, said and did. It follows the newest entry until the user scrolls up. */
export function AgentLog({ entries, busy, empty, agent }: { entries: AgentEntry[]; busy: boolean; empty: string; agent: string }) {
  const { t } = useTranslation()
  const localized = useErrorText()
  const list = useRef<HTMLDivElement>(null), follow = useRef(true)
  useEffect(() => { if (follow.current && list.current) list.current.scrollTop = list.current.scrollHeight }, [entries, busy])
  return <div ref={list} className="command-log" role="log" aria-busy={busy} tabIndex={0} aria-label={t('command.log.label', { name: agent })}
    onScroll={event => { const item = event.currentTarget; follow.current = item.scrollHeight - item.scrollTop - item.clientHeight < 60 }}>
    {!entries.length && !busy && <p className="command-note">{empty}</p>}
    {groupEntries(entries).map(entry => entry.kind === 'tools' ? <Tools key={entry.id} entries={entry.entries} />
      : entry.kind === 'report' ? <details key={entry.id} className="command-report"><summary><FileText size={13} aria-hidden="true" />{t('command.log.report')}</summary><pre>{entry.text}</pre></details>
      : entry.kind === 'error' ? <div key={entry.id} className="command-log-error"><CircleAlert size={14} aria-hidden="true" /><span>{localized(entry.text)}</span></div>
      : <div key={entry.id} className={'command-entry is-' + entry.kind}>{entry.kind === 'user' ? <p>{localized(entry.text)}</p> : <AgentMarkdown text={entry.text} />}</div>)}
    {busy && <p className="command-working"><LoaderCircle size={13} className="animate-spin" aria-hidden="true" />{t('command.log.working', { name: agent })}</p>}
  </div>
}
