import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, Eye, EyeOff, SquareTerminal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ActivityMark } from './ActivityMark'
import { byActivity } from '@/lib/terminalActivity'
import { HeaderPopover } from './HeaderPopover'
import { MAX_FOLLOW_BUDGET, type BrainApprovalDecision, type BrainApprovalRequest, type TerminalAccessSettings, type TerminalInfo } from '@shared/terminalBrain'

const programLabel = (program: TerminalInfo['program']) => ({ shell: 'Shell', codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode', interactive: 'TUI' })[program]

/**
 * "Terminal access" in the assistant chat's context row: what the model may see and do in the user's terminals.
 * Labelled while off; once on, the shared terminals' chips sit next to it and the chip shows only its icon.
 */
export function ChatTerminalAccess({ access, terminals, disabled, onChange }: {
  access: TerminalAccessSettings; terminals: TerminalInfo[]; disabled?: boolean; onChange: (access: TerminalAccessSettings) => void
}) {
  const { t } = useTranslation()
  const set = (change: Partial<TerminalAccessSettings>) => onChange({ ...access, ...change })
  const selected = (id: string) => access.scope === 'all' || access.scope.includes(id)
  const toggle = (id: string) => {
    const ids = access.scope === 'all' ? terminals.map(terminal => terminal.id) : access.scope
    set({ scope: ids.includes(id) ? ids.filter(item => item !== id) : [...ids, id] })
  }
  const toggleWatch = (id: string) => set({ watch: access.watch.includes(id) ? access.watch.filter(item => item !== id) : [...access.watch, id] })
  const count = access.scope === 'all' ? terminals.length : terminals.filter(terminal => access.scope.includes(terminal.id)).length
  return <HeaderPopover icon={<SquareTerminal size={15} />} chip text={access.enabled ? undefined : t('terminalBrain.access')} label={t('terminalBrain.access')} title={access.enabled ? t('terminalBrain.accessOn', { count }) : t('terminalBrain.access')}
    badge={access.enabled} rootProps={{ 'data-terminal-access': access.enabled ? 'on' : 'off' }} panelClassName="terminal-brain-panel" lazy>
    <fieldset disabled={disabled} className="space-y-3 text-xs">
      <label className="flex items-center gap-2 font-medium"><input type="checkbox" checked={access.enabled} onChange={event => set({ enabled: event.target.checked })} />{t('terminalBrain.enable')}</label>
      <p className="text-[var(--text-muted)]">{t('terminalBrain.privacy')}</p>
      {access.enabled && <>
        <div className="space-y-1">
          <label className="flex items-center gap-2"><input type="radio" name="terminal-scope" checked={access.scope === 'all'} onChange={() => set({ scope: 'all' })} />{t('terminalBrain.scopeAll')}</label>
          <label className="flex items-center gap-2"><input type="radio" name="terminal-scope" checked={access.scope !== 'all'} onChange={() => set({ scope: terminals.map(terminal => terminal.id) })} />{t('terminalBrain.scopeSelected')}</label>
        </div>
        <ul className="terminal-brain-list" aria-label={t('terminalBrain.terminals')}>
          {!terminals.length && <li className="text-[var(--text-muted)]">{t('terminalBrain.none')}</li>}
          {terminals.map(terminal => <li key={terminal.id}>
            <label className="flex min-w-0 flex-1 items-center gap-2">
              <input type="checkbox" checked={selected(terminal.id)} disabled={access.scope === 'all'} onChange={() => toggle(terminal.id)} />
              <ActivityMark state={terminal.activity} idle={<i className={'terminal-dot ' + terminal.status} aria-hidden="true" />} />
              <span className="font-mono">{terminal.ref}</span><span className="truncate">{terminal.name}</span>
              <span className="ml-auto shrink-0 text-[var(--text-muted)]">{programLabel(terminal.program)}</span>
            </label>
            <button type="button" className="companion-icon-button" aria-pressed={access.watch.includes(terminal.id)} title={t('terminalBrain.watch')} aria-label={t('terminalBrain.watchTerminal', { name: terminal.name })} onClick={() => toggleWatch(terminal.id)}>
              {access.watch.includes(terminal.id) ? <Eye size={14} /> : <EyeOff size={14} className="opacity-50" />}
            </button>
          </li>)}
        </ul>
        <label className="flex items-center justify-between gap-2">{t('terminalBrain.mode')}
          <select className="companion-select" value={access.mode} onChange={event => set({ mode: event.target.value as TerminalAccessSettings['mode'] })}>
            <option value="read">{t('terminalBrain.modes.read')}</option><option value="confirm">{t('terminalBrain.modes.confirm')}</option><option value="auto">{t('terminalBrain.modes.auto')}</option>
          </select>
        </label>
        {access.mode === 'auto' && <p className="text-amber-600 dark:text-amber-400">{t('terminalBrain.autoWarning')}</p>}
        <label className="flex items-center justify-between gap-2">{t('terminalBrain.follow')}
          <select className="companion-select" value={access.follow} onChange={event => set({ follow: event.target.value as TerminalAccessSettings['follow'] })}>
            <option value="off">{t('terminalBrain.follows.off')}</option><option value="notify">{t('terminalBrain.follows.notify')}</option><option value="auto">{t('terminalBrain.follows.auto')}</option>
          </select>
        </label>
        {access.follow === 'auto' && <label className="flex items-center justify-between gap-2">{t('terminalBrain.budget')}
          <input type="number" className="companion-select w-20" min={0} max={MAX_FOLLOW_BUDGET} value={access.budget}
            onChange={event => { const value = Math.round(Number(event.target.value)); if (Number.isFinite(value)) set({ budget: Math.min(MAX_FOLLOW_BUDGET, Math.max(0, value)) }) }} />
        </label>}
        {!access.watch.length && access.follow !== 'off' && <p className="text-[var(--text-muted)]">{t('terminalBrain.watchHint')}</p>}
      </>}
    </fieldset>
  </HeaderPopover>
}

/**
 * The shared terminals in the chat's context row, most in need of attention first (waiting for you, working, failed,
 * finished, idle; stopped last). Only chips that fit whole are shown; the others are counted on a "+N" button whose
 * list scrolls through every shared terminal. A chip or a list row inserts the reference; the eye toggles watching.
 * The activity shows as the dot; its words are visible only while a terminal waits for the user.
 */
export function TerminalStatusStrip({ terminals, watch, onMention, onWatch }: {
  terminals: TerminalInfo[]; watch: string[]; onMention: (terminal: TerminalInfo) => void; onWatch: (id: string) => void
}) {
  const { t } = useTranslation()
  const strip = useRef<HTMLDivElement>(null)
  const ordered = byActivity(terminals)
  const signature = ordered.map(terminal => terminal.id + terminal.name + terminal.activity + terminal.status + (terminal.waitingFor || '')).join('|')
  // The strip is one clipped line of wrapping chips: a chip that wrapped below it does not fit and is counted on "+N".
  const [hidden, setHidden] = useState<string[]>([])
  useLayoutEffect(() => {
    const element = strip.current
    if (!element) return
    const measure = () => {
      const chips = [...element.children].filter((chip): chip is HTMLElement => chip instanceof HTMLElement)
      const top = chips[0]?.offsetTop ?? 0
      const next = chips.filter(chip => chip.offsetTop > top + 2).map(chip => chip.dataset.terminal || '')
      setHidden(current => current.join(' ') === next.join(' ') ? current : next)
    }
    measure()
    const resize = new ResizeObserver(measure)
    resize.observe(element)
    return () => resize.disconnect()
  }, [signature])
  if (!terminals.length) return <div className="terminal-brain-strip is-empty text-[var(--text-muted)]">{t('terminalBrain.none')}</div>
  const stateOf = (terminal: TerminalInfo) => terminal.waitingFor ? t('terminalBrain.waitingFor.' + terminal.waitingFor) : t('terminalBrain.activity.' + terminal.activity)
  const titleOf = (terminal: TerminalInfo) => terminal.ref + ' · ' + terminal.name + ' · ' + stateOf(terminal) + '\n' + t('terminalBrain.mention', { ref: terminal.ref }) + (terminal.tail.length ? '\n' + terminal.tail.join('\n') : '')
  const mark = (terminal: TerminalInfo) => <ActivityMark state={terminal.activity} idle={<i className={'terminal-dot ' + terminal.status} aria-hidden="true" />} />
  const eye = (terminal: TerminalInfo) => <button type="button" className="terminal-brain-eye" aria-pressed={watch.includes(terminal.id)} aria-label={t('terminalBrain.watchTerminal', { name: terminal.name })} title={t('terminalBrain.watch')} onClick={() => onWatch(terminal.id)}>
    {watch.includes(terminal.id) ? <Eye size={12} /> : <EyeOff size={12} className="opacity-40" />}
  </button>
  return <>
    <div ref={strip} className="terminal-brain-strip" role="list" aria-label={t('terminalBrain.terminals')}>
      {ordered.map(terminal => {
        const waiting = terminal.activity === 'waiting' || !!terminal.waitingFor
        return <span key={terminal.id} role="listitem" data-terminal={terminal.id} data-overflow={hidden.includes(terminal.id) || undefined} className={'terminal-brain-chip' + (waiting ? ' attention' : '')}>
          <button type="button" title={titleOf(terminal)} onClick={() => onMention(terminal)}>
            {mark(terminal)}
            <span className="font-mono">{terminal.ref}</span><span className="terminal-brain-name truncate">{terminal.name}</span>
            <span className={waiting ? 'terminal-brain-state' : 'sr-only'}>{stateOf(terminal)}</span>
          </button>
          {eye(terminal)}
        </span>
      })}
    </div>
    {!!hidden.length && <HeaderPopover chip lazy icon={<><span>+{hidden.length}</span><ChevronDown size={13} aria-hidden="true" /></>}
      label={t('terminalBrain.showAll', { count: terminals.length })} rootProps={{ 'data-terminal-overflow': String(hidden.length) }} panelClassName="terminal-brain-all">
      {close => <>
        <p className="companion-hints-status">{t('terminalBrain.terminals')} · {terminals.length}</p>
        <ul className="terminal-brain-list" aria-label={t('terminalBrain.terminals')}>
          {ordered.map(terminal => <li key={terminal.id} data-terminal={terminal.id}>
            <button type="button" className="terminal-brain-pick" title={titleOf(terminal)} onClick={() => { onMention(terminal); close() }}>
              {mark(terminal)}
              <span className="font-mono">{terminal.ref}</span><span className="truncate">{terminal.name}</span>
              <span className={'ml-auto shrink-0 ' + (terminal.activity === 'waiting' || terminal.waitingFor ? 'terminal-brain-state' : 'text-[var(--text-muted)]')}>{stateOf(terminal)}</span>
            </button>
            {eye(terminal)}
          </li>)}
        </ul>
      </>}
    </HeaderPopover>}
  </>
}

const KEY_LABELS: Record<string, string> = { enter: '⏎', escape: 'Esc', tab: 'Tab', backspace: '⌫', space: 'Space', up: '↑', down: '↓', left: '←', right: '→', 'ctrl+c': 'Ctrl+C', 'ctrl+d': 'Ctrl+D' }

/** Input the model wants to type into a terminal, waiting for the user's decision. */
export function TerminalApprovalCard({ request, onDecide }: { request: BrainApprovalRequest; onDecide: (decision: BrainApprovalDecision) => Promise<void> }) {
  const { t } = useTranslation()
  const [text, setText] = useState(request.text)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => { setText(request.text) }, [request.id, request.text])
  const decide = async (decision: BrainApprovalDecision) => {
    setBusy(true); setError('')
    try { await onDecide(decision) }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); setBusy(false) }
  }
  const edited = request.kind === 'text' && text !== request.text
  const risky = request.risks.length > 0
  return <div role="alert" className={'terminal-brain-approval' + (risky ? ' risky' : '')} data-approval={request.id}>
    <p className="font-medium">{t('terminalBrain.approval.title', { ref: request.terminal.ref, name: request.terminal.name })}
      <span className="ml-2 font-normal text-[var(--text-muted)]">{programLabel(request.terminal.program)} · {t('terminalBrain.activity.' + request.terminal.activity)}
        {request.kind === 'text' && ' · ' + (request.submit ? t('terminalBrain.approval.submits') : t('terminalBrain.approval.typesOnly'))}</span></p>
    {risky && <ul className="mt-1 space-y-0.5">{request.risks.map(risk => <li key={risk} className="text-amber-700 dark:text-amber-300">⚠ {t('terminalBrain.risks.' + risk)}{risk === 'dangerous' && request.reasons.length ? ': ' + request.reasons.join(', ') : ''}</li>)}</ul>}
    {request.kind === 'keys'
      ? <p className="mt-2 flex flex-wrap gap-1">{(request.keys || []).map((key, index) => <kbd key={index} className="terminal-brain-key">{KEY_LABELS[key] || key}</kbd>)}</p>
      : <textarea className="terminal-brain-text" aria-label={t('terminalBrain.approval.text')} value={text} rows={Math.min(6, Math.max(1, text.split('\n').length))} onChange={event => setText(event.target.value)} disabled={busy} />}
    {error && <p className="text-destructive">{error}</p>}
    {/* Buttons and the optional rejection note share one row, so the card stays small above the composer. */}
    <div className="terminal-brain-actions">
      <Button size="sm" disabled={busy || (request.kind === 'text' && !text.trim())} onClick={() => void decide({ decision: 'once', ...(edited ? { text } : {}) })}>{edited ? t('terminalBrain.approval.sendEdited') : t('terminalBrain.approval.send')}</Button>
      {!risky && !edited && <Button size="sm" variant="outline" disabled={busy} onClick={() => void decide({ decision: 'always' })}>{t('terminalBrain.approval.always', { ref: request.terminal.ref })}</Button>}
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void decide({ decision: 'reject', ...(note.trim() ? { note: note.trim() } : {}) })}>{t('terminalBrain.approval.reject')}</Button>
      <input className="terminal-brain-note" aria-label={t('terminalBrain.approval.notePlaceholder')} placeholder={t('terminalBrain.approval.notePlaceholder')} value={note} onChange={event => setNote(event.target.value)} disabled={busy} />
    </div>
  </div>
}
