import { memo, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Pencil, RotateCcw, Volume2 } from 'lucide-react'
import type { CompanionMessage } from '@shared/companion'
import { MessageMarkdown } from '@/components/chat/MessageMarkdown'
import { WorkspaceAgentStatus } from '@/components/chat/ChatWorkspaceAccess'
import { ErrorText } from '@/components/ui/error-text'
import { CopyTextButton } from '@/components/ui/copy-text-button'
import { showAttachedFiles } from '@/lib/attachedFiles'
import type { CompanionCopy } from './copy'

export interface CompanionMessageItemProps {
  message: CompanionMessage
  name: string
  copy: CompanionCopy
  locale: string
  /** Model of the answer this one retried, already resolved by the list. */
  retrySource?: string
  /** Shown instead of an empty body, e.g. the waiting text of the streaming answer. */
  placeholder?: string
  speakDisabled: boolean
  onSpeak(message: CompanionMessage, reading: 'summary' | 'full'): void
  onReply(id: string, allow: boolean): Promise<void>
  /** Only the message that offers a tool-model retry passes this. */
  footer?: ReactNode
  /** The last answer offers Regenerate and each question offers Edit, while no reply is running. */
  canRegenerate?: boolean
  canEdit?: boolean
  /** The chat is busy otherwise (recording, switching chats, …): Regenerate and Edit wait. */
  actionsDisabled?: boolean
  onRegenerate?(): void
  onEdit?(id: string): void
}

/**
 * Memoized so a streamed token re-renders and re-parses only the answer being written,
 * not every earlier message. All callbacks passed in must be stable.
 */
export const CompanionMessageItem = memo(function CompanionMessageItem({ message, name, copy, locale, retrySource, placeholder, speakDisabled, onSpeak, onReply, footer, canRegenerate, canEdit, actionsDisabled, onRegenerate, onEdit }: CompanionMessageItemProps) {
  const { t } = useTranslation()
  // Attached text files show (and copy) as their names; the model received their content.
  const shown = message.content ? showAttachedFiles(message.content) : ''
  const stopped = message.role === 'assistant' && message.status === 'stopped'
  return <article data-message-id={message.id} className={'companion-message ' + (message.role === 'user' ? 'is-user' : '')}>
    <div className="companion-message-label">{message.role === 'user' ? t('companion.message.you') : name}{message.role === 'assistant' && message.model && <span data-message-model className="break-all"> · {message.model}</span>}{message.retryOf && <span data-retry-source>{t('companion.message.retryFrom')}{retrySource}</span>}{message.role === 'assistant' && message.content && (['summary', 'full'] as const).map(reading => <button key={reading} className="companion-read-button" aria-label={copy[reading] + ' · ' + name + ' · ' + new Date(message.createdAt).toLocaleString(locale)} disabled={speakDisabled} onClick={() => onSpeak(message, reading)}><Volume2 size={12} />{copy[reading]}</button>)}</div>
    <div className="companion-message-body">{shown ? <MessageMarkdown text={shown} /> : !stopped && placeholder && <span className="text-[var(--text-muted)]">{placeholder}</span>}</div>
    {stopped && <p data-message-stopped className="companion-message-stopped">{t('companion.message.stopped')}</p>}
    {message.error && <div role="alert" className="mt-2 whitespace-pre-wrap break-words text-sm text-danger"><ErrorText error={message.error} /></div>}
    {(shown || canRegenerate || canEdit) && <div className="companion-message-copy companion-message-actions">
      {canEdit && <button type="button" className="companion-icon-button" data-message-edit aria-label={t('companion.message.edit')} title={t('companion.message.edit')} disabled={actionsDisabled} onClick={() => onEdit?.(message.id)}><Pencil size={14} aria-hidden="true" /></button>}
      {canRegenerate && <button type="button" className="companion-icon-button" data-message-regenerate aria-label={t('companion.message.regenerate')} title={t('companion.message.regenerate')} disabled={actionsDisabled} onClick={() => onRegenerate?.()}><RotateCcw size={14} aria-hidden="true" /></button>}
      {shown && <CopyTextButton text={shown} />}
    </div>}
    {footer}
    {!!message.tools?.length && <WorkspaceAgentStatus snapshot
={{ sessionId: '', running: false, text: '', error: '', tools: message.tools, permissions: [] }} onReply={onReply} />}
  </article>
})
