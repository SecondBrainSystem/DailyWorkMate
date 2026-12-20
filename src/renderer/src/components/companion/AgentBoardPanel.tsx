import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CheckCircle2, CircleAlert, CircleCheck, CirclePause, CircleStop, Moon, RotateCcw, Square, SquareKanban } from 'lucide-react'
import { agentName, boardColumn, canMarkDone, canStop, sortColumn, type AgentCard, type BoardColumn } from '@shared/agentBoard'
import type { WorkspaceGrant } from '@shared/companion'
import { Button } from '@/components/ui/button'
import { BOARD_SHORTCUT, type AgentBoardModel } from '@/lib/agentBoard'
import { HeaderPopover } from './HeaderPopover'

const COLUMNS: BoardColumn[] = ['needs', 'running', 'done', 'idle']
const folderName = (directory: string) => directory.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || directory

function StatusIcon({ card }: { card: AgentCard }) {
  if (card.status === 'running') return <i className="terminal-activity" aria-hidden="true" />
  const Icon = card.status === 'waiting' ? CirclePause : card.status === 'error' ? CircleAlert : card.status === 'review' ? CheckCircle2 : card.status === 'done' ? CircleCheck : card.status === 'paused' ? CircleStop : undefined
  return Icon ? <Icon size={14} strokeWidth={2.4} className={'agent-board-icon is-' + card.status} aria-hidden="true" /> : <i className="agent-board-idle" aria-hidden="true" />
}

/**
 * Every Claude Code, Codex and OpenCode session in Terminal and Work tabs, grouped by what it needs: an answer, a
 * review, nothing yet (working), or nothing at all. The button counts the sessions that need the user.
 *
 * Adapted from majiayu000/fibo (MIT): crates/fibo-app/src/workbench/board.rs and workbench/board/{column,card}.rs
 * (columns, "needs you" first, accept and reopen), workbench/sidebar_machines.rs (the next-waiting jump).
 * Re-implemented for this app; see ref/README.md.
 */
export function AgentBoardPanel({ board, workspaces, canOpen, onOpen, chip = false }: {
  board: AgentBoardModel
  /** A labelled chip (the Chat view's context row) instead of an icon button (the Work and Terminal header). */
  chip?: boolean
  workspaces: WorkspaceGrant[]
  /** False while a chat reply or a recording keeps the view from switching. */
  canOpen: boolean
  onOpen: (card: AgentCard) => void
}) {
  const { t, i18n } = useTranslation()
  const chinese = i18n.language.toLowerCase().startsWith('zh')
  // Done cards leave the board after a day and times are relative; a minute is precise enough.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(timer) }, [])
  const columns = Object.fromEntries(COLUMNS.map(column => [column, sortColumn(column, board.cards.filter(card => boardColumn(card, now) === column))])) as Record<BoardColumn, AgentCard[]>
  const quiet = board.cards.filter(card => card.quiet).length
  const count = board.needs.length
  const settings = board.settings
  const since = (time: number) => {
    const minutes = Math.max(0, Math.round((now - time) / 60_000))
    return minutes < 1 ? t('agentBoard.justNow') : minutes < 60 ? t('agentBoard.minutes', { count: minutes }) : minutes < 1440 ? t('agentBoard.hours', { count: Math.round(minutes / 60) })
      : new Date(time).toLocaleDateString(i18n.language)
  }
  const label = count ? t('agentBoard.buttonNeeds', { count }) : t('agentBoard.title')
  const badge = count > 0 && <span className={'agent-board-count' + (chip ? ' is-inline' : '')} aria-hidden="true">{count > 9 ? '9+' : count}</span>
  return <HeaderPopover lazy chip={chip} rootProps={{ className: 'agent-board', 'data-agent-board': String(count) }} panelClassName="agent-board-panel" label={t('agentBoard.title')} title={label + ' (Ctrl+Shift+J)'}
    icon={<><SquareKanban size={chip ? 14 : 16} aria-hidden="true" />{!chip && badge}</>} text={chip ? <>{t('agentBoard.title')}{badge}</> : undefined}>
    {close => <>
      <div className="agent-board-head"><strong>{t('agentBoard.title')}</strong><span>{t('agentBoard.shortcut')} <kbd aria-keyshortcuts={BOARD_SHORTCUT}>Ctrl+Shift+J</kbd></span></div>
      {!board.cards.length && <p className="agent-board-empty">{t('agentBoard.empty')}</p>}
      {COLUMNS.map(column => columns[column].length > 0 && <section key={column} className="agent-board-column" aria-label={t('agentBoard.column.' + column)}>
        <h3>{t('agentBoard.column.' + column)} <span>{columns[column].length}</span></h3>
        <ul>{columns[column].map(card => <li key={card.id} className="agent-board-card" data-status={card.status} data-card={card.run ? card.id : card.ref || card.id}>
          <div className="agent-board-card-line">
            <StatusIcon card={card} />
            <span className="agent-board-status">{t('agentBoard.status.' + card.status)}</span>
            <span className="agent-board-where" title={card.directory}>{agentName(card.agent, chinese)} · {card.workspaceName || folderName(card.directory)}</span>
            <span className="agent-board-time">{since(card.since)}</span>
          </div>
          {card.headline && <p className="agent-board-headline" title={card.headline}>{card.headline}</p>}
          <div className="agent-board-actions">
            <span className="agent-board-ref">{[card.ref, card.name].filter(Boolean).join(' · ')}{card.running || card.run ? '' : ' · ' + t('agentBoard.closed')}</span>
            {canStop(card) && <Button size="sm" variant="ghost" data-board-stop title={t(card.run ? 'agentBoard.stopRunHint' : card.task ? 'agentBoard.stopTaskHint' : 'agentBoard.stopHint')} onClick={() => board.stop(card.id)}>
              <Square size={12} className="mr-1" />{t(card.status === 'waiting' ? 'agentBoard.cancel' : 'agentBoard.stop')}</Button>}
            {card.status === 'done'
              ? <Button size="sm" variant="ghost" onClick={() => board.reopen(card.id)}><RotateCcw size={13} className="mr-1" />{t('agentBoard.reopen')}</Button>
              : canMarkDone(card) && <Button size="sm" variant="ghost" title={t('agentBoard.markDoneHint')} onClick={() => board.markDone(card.id)}><CircleCheck size={13} className="mr-1" />{t('agentBoard.markDone')}</Button>}
            <Button size="sm" variant="outline" disabled={!canOpen || (!card.running && !card.run)} title={!canOpen ? t('agentBoard.openBusy') : undefined} onClick={() => { close(); onOpen(card) }}>{t('agentBoard.open')}</Button>
          </div>
        </li>)}</ul>
      </section>)}
      {quiet > 0 && <p className="agent-board-quiet"><Moon size={13} aria-hidden="true" />{t('agentBoard.quietHidden', { count: quiet })}</p>}
      {settings && <details className="agent-board-settings">
        <summary>{t('agentBoard.settings')}</summary>
        <label><input type="checkbox" checked={settings.notifications} onChange={event => board.setSettings({ ...settings, notifications: event.target.checked })} />{t('agentBoard.notifications')}</label>
        <label><input type="checkbox" checked={settings.sound} onChange={event => board.setSettings({ ...settings, sound: event.target.checked })} />{t('agentBoard.sound')}</label>
        <p>{t('agentBoard.notificationsHint')}</p>
        {workspaces.length > 0 && <fieldset><legend>{t('agentBoard.quiet')}</legend>
          {workspaces.map(workspace => <label key={workspace.id} title={workspace.path}><input type="checkbox" checked={settings.quiet.includes(workspace.id)}
            onChange={event => board.setSettings({ ...settings, quiet: event.target.checked ? [...settings.quiet, workspace.id] : settings.quiet.filter(id => id !== workspace.id) })} />{workspace.name}</label>)}
        </fieldset>}
      </details>}
    </>}
  </HeaderPopover>
}
