import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { createPortal } from 'react-dom'
import { Columns2, Eraser, FileDown, Folder, FolderOpen, History, LoaderCircle, Pin, PanelRight, Play, Plus, RefreshCcw, RotateCw, Rows2, Search, Server, SlidersHorizontal, SquareTerminal, Terminal as TerminalIcon, UsersRound, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirmation-provider'
import { observeTerminalLayout } from '@/lib/terminalLayout'
import { combineActivity, isUserInput, trackActivity, type ActivityState } from '@/lib/terminalActivity'
import { appearanceOptions, enableWheelZoom, followAppearance, onAppearance, readAppearance, schemeVariables } from '@/lib/terminalAppearance'
import { hostChoice, kindBadge, kindName, shellChoice, shellOf, type TerminalChoice } from '@/lib/terminalChoices'
import { enableHighlight } from '@/lib/terminalHighlight'
import { recordCommand, watchCommands } from '@/lib/terminalHistory'
import { guardPaste, pastesOnWindows } from '@/lib/terminalPaste'
import { readSnippets, typedText } from '@/lib/terminalSnippets'
import { ActivityMark } from './ActivityMark'
import { HeaderPopover } from './HeaderPopover'
import { ScrollableSessionTabs } from './ScrollableSessionTabs'
import { enableShiftWheelScroll, fittedSize, followPtySize, keepRestoredLines, followScrollback, readScrollback, saveScrollback, SCROLLBACK_CHOICES, terminalOptions, writeInChunks } from '@/lib/terminalDisplay'
import { forwardImeSpaces } from '@/lib/terminalInput'
import { enableTerminalCopy } from '@/lib/terminalClipboard'
import { markRevealed } from '@/lib/revealMark'
import { folderLabel } from '@/lib/folderLabel'
import { foldersOf, useSshStore } from '@/stores/sshStore'
import { useCliEnvironments } from '@/stores/cliEnvironmentStore'
import { useErrorText } from '@/lib/errors'
import { AGENT_NAMES } from '@/lib/commandRuns'
import { AccountsDialog } from './accounts/AccountsDialog'
import { AccountsMenu } from './accounts/AccountsMenu'
import { AppearanceFields, useTerminalAppearance } from './terminal/AppearanceFields'
import { QuickMenu, type QuickItem } from './terminal/QuickMenu'
import { SearchBar } from './terminal/SearchBar'
import { SidePanel, type SideSection } from './terminal/SidePanel'
import type { SshHostView } from '@shared/ssh'
import { takesAccount, type ClosedTerminal, type TerminalCreateInput, type TerminalSession, type TerminalState } from '@shared/terminal'
import { DEFAULT_ACCOUNTS, isDefaultAccount, type CliEnvironment } from '@shared/cliEnvironments'
import { MAX_PANES, MAX_RATIO, MIN_RATIO, clampRatio, moveBefore, neighborPane, paneGeometry, panesOf, setRatio, tabOf, type PaneDirection, type PaneRect, type SplitDirection, type TerminalTab } from '@shared/terminalTabs'
import type { WorkspaceGrant } from '@shared/companion'
import '@xterm/xterm/css/xterm.css'

const NARROW = '(max-width: 700px)'
/** A server's terminal is named after the server: many of them share folders such as ~ or /var/www. */
const label = (session: TerminalSession) => session.name || (session.kind === 'ssh' ? session.title : folderLabel(session.directory) || session.title)
const WINDOWS = navigator.userAgent.includes('Windows')
const SIDE_KEY = 'dailyworkmate.terminal.side'
const readSide = (): SideSection | undefined => { try { return (localStorage.getItem(SIDE_KEY) || undefined) as SideSection | undefined } catch { return undefined } }
/** What the panel's menus do with one live terminal. */
interface TerminalHandle { search: () => void; clear: () => void; text: () => string; insert: (text: string, run: boolean) => void; focus: () => void }
/** The whole buffer as text; lines the terminal wrapped are joined again. */
function bufferText(terminal: Terminal): string {
  const buffer = terminal.buffer.active, lines: string[] = []
  for (let row = 0; row < buffer.length; row++) {
    const line = buffer.getLine(row), next = buffer.getLine(row + 1)
    if (!line) continue
    const text = line.translateToString(!next?.isWrapped)
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text; else lines.push(text)
  }
  return lines.join('\n').trimEnd() + '\n'
}
// Panes are absolutely placed from the layout tree, so a split never re-parents (and remounts) a live xterm.
const GAP = 3
const placement = ({ x, y, w, h }: PaneRect): CSSProperties => {
  const inner = (start: number, size: number) => [start > 1e-6 ? GAP : 0, start + size < 1 - 1e-6 ? GAP : 0]
  const [left, right] = inner(x, w), [top, bottom] = inner(y, h)
  return { left: `calc(${x * 100}% + ${left}px)`, width: `calc(${w * 100}% - ${left + right}px)`, top: `calc(${y * 100}% + ${top}px)`, height: `calc(${h * 100}% - ${top + bottom}px)` }
}
// Each poll crosses two processes (renderer → main → terminal host). A shown pane polls fast while output
// flows and slows down after a second without any (QUIET_POLLS polls); typing restores the fast rate.
const QUIET_POLLS = 10
const shownDelay = (quiet: number) => quiet < QUIET_POLLS ? 100 : quiet < QUIET_POLLS * 3 ? 250 : 500
// Every open terminal stays mounted; switching tabs only hides the inactive ones. Destroying the
// focused xterm textarea on each switch could leave the Windows IME detached (English only, Enter lost).
function TerminalView({ session, account, tabActive, focused, visible, split, activity, style, screenReaderMode, fresh, focusOnActivate, revealed, revealing, rerun, broadcast, handles, confirmPaste, onInput, onFiles, onAttached, onSession, onActivity, onFocusPane, onClosePane, onRerun, onDismissRerun, onStopBroadcast }: {
  /** The name of its AI account, when it is not the usual one. */
  account: string
  session: TerminalSession; tabActive: boolean; focused: boolean; visible: boolean; split: boolean; activity: ActivityState; style: CSSProperties
  screenReaderMode: boolean; fresh: boolean; focusOnActivate: MutableRefObject<boolean>
  /** The agent board asked for this terminal; a new number asks again. `revealing` holds its ID until it is marked. */
  revealed?: number; revealing: MutableRefObject<string>
  /** Typing here also goes to the other panes of the tab. The footer says so, and a click on that mark stops it. */
  broadcast: boolean; onStopBroadcast: () => void; handles: MutableRefObject<Map<string, TerminalHandle>>
  confirmPaste: (text: string) => Promise<boolean>; onInput: (id: string, data: string) => void; onFiles: (session: TerminalSession) => void
  /** A command that was still running before this terminal was restored or reopened: offered, never run on its own. */
  rerun?: string
  onAttached: () => void; onSession: (session: TerminalSession) => void; onActivity: (id: string, state: ActivityState) => void
  onFocusPane: (id: string, focusTerminal: boolean) => void; onClosePane: (session: TerminalSession) => void
  onRerun: (session: TerminalSession) => void; onDismissRerun: (session: TerminalSession) => void
}) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const pane = useRef<HTMLDivElement>(null)
  const host = useRef<HTMLDivElement>(null)
  const display = useRef<Terminal | null>(null)
  const resize = useRef<() => void>(() => {})
  const redraw = useRef<() => void>(() => {})
  const pollNow = useRef<() => void>(() => {})
  const shown = tabActive && visible
  const latest = { session, onSession, onAttached, onActivity, onInput, confirmPaste, shown, visible, focused }
  const callbacks = useRef(latest); callbacks.current = latest
  const [error, setError] = useState('')
  const [searcher, setSearcher] = useState<SearchAddon | null>(null)
  useEffect(() => {
    if (!host.current) return
    const api = window.electronAPI.terminal
    // A plain click selects text or reaches the program, so links open with Ctrl (⌘ on a Mac).
    const openLink = (event: MouseEvent, url: string) => { if ((event.ctrlKey || event.metaKey) && /^https?:\/\//i.test(url)) void window.electronAPI.app.openExternal(url).catch(report) }
    const terminal = new Terminal(terminalOptions(screenReaderMode, { ...appearanceOptions(), allowProposedApi: true, linkHandler: { activate: openLink },
      // No ConPTY sits between xterm and a server.
      ...(session.kind === 'ssh' ? { windowsPty: {} } : {}) }))
    const fit = new FitAddon(), search = new SearchAddon({ highlightLimit: 2000 })
    for (const addon of [fit, search, new WebLinksAddon(openLink), new Unicode11Addon()]) terminal.loadAddon(addon)
    // Emoji and newer symbols take two cells in every current shell; xterm's built-in table is from 2010.
    terminal.unicode.activeVersion = '11'
    terminal.open(host.current)
    display.current = terminal
    const spaces = forwardImeSpaces(terminal)
    const stopShiftWheel = enableShiftWheelScroll(terminal, host.current), stopScrollback = followScrollback(terminal)
    let cancelled = false, cursor = 0, running = session.status === 'running', timer: ReturnType<typeof setTimeout> | undefined, polling = false
    // `again`: asked to poll while a poll was in flight, whose answer may already be stale. `quiet`: polls in a row without output.
    let again = false, quiet = 0
    let first = true, replaying = !fresh
    let writes: Promise<unknown> = Promise.resolve()
    // Working / done / idle per pane: shells mark every prompt with OSC 7, and agent TUIs (Claude Code, Codex,
    // OpenCode) announce their own turns; see terminalActivity. Replayed history is not new activity.
    const tracker = trackActivity(terminal, { shellPrompts: () => session.kind !== 'opencode' && callbacks.current.session.prompts !== false, ignore: () => replaying || cancelled,
      onChange: state => callbacks.current.onActivity(session.id, state) })
    const commands = watchCommands(terminal, command => recordCommand(command, session.kind === 'ssh' ? session.profile! : 'local'))
    const prompt = terminal.parser.registerOscHandler(7, () => { tracker.directory(); commands.prompt(); return false })
    const mark = terminal.parser.registerOscHandler(133, payload => { if (payload === 'A' || payload.startsWith('A;')) commands.prompt(); return false })
    // Lines from before end up in the scrollback, so ConPTY's absolute cursor positions match the screen.
    const restoredLines = keepRestoredLines(terminal)
    setError('')
    // A failed poll's banner clears on the next successful poll; other failures stay until replaced.
    let pollFailed = false
    const report = (reason: unknown) => { if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason)) }
    const stopCopy = enableTerminalCopy(terminal, host.current, report, {
      // PowerShell's own line editor pastes several lines as one edit when it receives ^V, so its prompt keeps the key.
      native: event => pastesOnWindows(event, WINDOWS) && (session.kind !== 'powershell' || terminal.modes.bracketedPasteMode),
      onSelect: () => readAppearance().copyOnSelect,
    })
    const stopPaste = guardPaste(terminal, host.current, { confirm: text => callbacks.current.confirmPaste(text), enabled: () => readAppearance().confirmPaste, onError: report })
    const stopZoom = enableWheelZoom(host.current), highlight = enableHighlight(terminal, () => readAppearance().highlight)
    // Optional: some graphics drivers and remote desktops have no WebGL; the standard renderer takes over then.
    let gpu: { dispose: () => void } | undefined, gpuWanted = false
    const updateGpu = async () => {
      const wanted = readAppearance().gpu
      if (wanted === gpuWanted) return
      gpuWanted = wanted; gpu?.dispose(); gpu = undefined
      if (!wanted) return
      try {
        const { WebglAddon } = await import('@xterm/addon-webgl')
        if (cancelled || !gpuWanted || gpu) return
        const addon = new WebglAddon()
        addon.onContextLoss(() => { addon.dispose(); if (gpu === addon) gpu = undefined })
        terminal.loadAddon(addon); gpu = addon
      } catch (reason) { console.warn('[Terminal] WebGL is unavailable:', reason) }
    }
    void updateGpu()
    const stopLook = followAppearance(terminal, () => { resize.current(); highlight.refresh() }), stopGpu = onAppearance(() => void updateGpu())
    const handle: TerminalHandle = {
      search: () => setSearcher(search), clear: () => { terminal.clear(); terminal.focus() }, text: () => bufferText(terminal), focus: () => terminal.focus(),
      insert: (text, run) => {
        const bracketed = text.includes('\n') && terminal.modes.bracketedPasteMode
        terminal.input(bracketed ? '\x1b[200~' + typedText(text, false) + '\x1b[201~' + (run ? '\r' : '') : typedText(text, run), true); terminal.focus()
      },
    }
    handles.current.set(session.id, handle)
    const ptySize = followPtySize(terminal, { conpty: WINDOWS && session.kind !== 'ssh', running: () => running && !cancelled, send: (cols, rows) => api.resize(session.id, cols, rows), onError: report })
    resize.current = () => {
      const size = cancelled ? undefined : fittedSize(host.current, fit)
      if (size) ptySize.resize(size)
    }
    redraw.current = () => {
      if (!running || cancelled) return
      void ptySize.redraw()
      terminal.focus()
    }
    const stopLayout = observeTerminalLayout(host.current, () => resize.current())
    const data = terminal.onData(value => {
      // Replaying saved output must not send old terminal-probe answers into today's shell prompt.
      if (!running || cancelled || replaying) return
      tracker.input(value); commands.input(value)
      if (isUserInput(value)) callbacks.current.onInput(session.id, value)
      // Typing after a quiet stretch must not wait out the slowed polling for its echo.
      writes = writes.then(() => writeInChunks(value, chunk => api.write(session.id, chunk), () => cancelled))
        .then(() => { const slowed = quiet >= QUIET_POLLS; quiet = 0; if (slowed) pollNow.current() }).catch(report)
    })
    const poll = async () => {
      if (cancelled) return
      polling = true; again = false
      // Undefined: stop polling.
      let delay: number | undefined
      try {
        const next = await api.poll(session.id, cursor)
        if (cancelled) return
        if (pollFailed) { pollFailed = false; setError('') }
        if (next.reset) terminal.reset()
        if (next.data) await new Promise<void>(resolve => terminal.write(next.data, resolve))
        if (cancelled) return
        if (next.data) tracker.output()
        if (first) { first = false; replaying = false; tracker.synchronize(); callbacks.current.onAttached() }
        // A shell that finished starting after the last layout change never received the fitted size.
        const started = !running && next.session.status === 'running'
        cursor = next.cursor; running = next.session.status === 'running'; callbacks.current.onSession(next.session)
        if (started) resize.current()
        if (!running) tracker.ended()
        quiet = next.data ? 0 : quiet + 1
        // An ended shell has no more output: the host drops anything after exit. Reconnect remounts this view,
        // and a restored tab that resumes its shell under the same id polls again through pollNow.
        const ended = next.session.status === 'exited' || next.session.status === 'error'
        // Background tabs keep their activity indicator; a hidden Terminal view only needs to keep up slowly.
        delay = ended ? undefined : callbacks.current.shown ? shownDelay(quiet) : callbacks.current.visible ? 800 : 2500
      } catch (reason) { report(reason); pollFailed = !cancelled; delay = 1500 }
      finally { polling = false }
      if (cancelled) return
      if (again) delay = 0
      if (delay !== undefined) timer = setTimeout(() => void poll(), delay)
    }
    // Showing the view again must not wait out a long background delay.
    pollNow.current = () => {
      if (cancelled) return
      if (polling) { again = true; return }
      clearTimeout(timer); void poll()
    }
    resize.current(); if (callbacks.current.shown && callbacks.current.focused) terminal.focus(); void poll()
    return () => {
      cancelled = true; clearTimeout(timer); tracker.dispose(); callbacks.current.onActivity(session.id, 'idle')
      ptySize.cancel(); stopLayout(); stopShiftWheel(); stopScrollback(); stopCopy(); stopPaste(); stopZoom(); stopLook(); stopGpu(); highlight.dispose(); commands.dispose(); prompt.dispose(); restoredLines.dispose(); mark.dispose(); spaces.dispose(); data.dispose()
      if (handles.current.get(session.id) === handle) handles.current.delete(session.id)
      setSearcher(null)
      // Blur first so any open IME composition ends while its textarea is still in the document.
      if (terminal.textarea && terminal.textarea === document.activeElement) terminal.blur()
      if (display.current === terminal) display.current = null
      terminal.dispose()
    }
  }, [session.id, session.createdAt, screenReaderMode])
  // Selecting a restored tab starts its saved shell under the same id; polling ended with the old one.
  const status = useRef(session.status)
  useEffect(() => {
    const ended = status.current === 'exited' || status.current === 'error'
    status.current = session.status
    if (ended && (session.status === 'starting' || session.status === 'running')) pollNow.current()
  }, [session.status])
  useEffect(() => {
    const terminal = display.current
    if (!terminal) return
    // Only the focused pane of the active tab keeps the textarea (and the IME); release it everywhere else.
    if ((!focused || !tabActive) && terminal.textarea && terminal.textarea === document.activeElement) terminal.blur()
    if (!tabActive || !visible) return
    pollNow.current()
    const frame = requestAnimationFrame(() => {
      resize.current()
      if (!focused) return
      if (revealing.current === session.id) { revealing.current = ''; terminal.focus(); markRevealed(pane.current) }
      else if (!revealing.current && focusOnActivate.current) { focusOnActivate.current = false; terminal.focus() }
    })
    return () => cancelAnimationFrame(frame)
  }, [tabActive, focused, visible, revealed])
  const name = label(session)
  return <div ref={pane} className={'terminal-pane' + (split && focused ? ' is-focused' : '')} style={style} role="group" aria-label={t('terminal.pane.label', { name })} data-terminal-id={session.id}
    onFocusCapture={() => { if (!focused) onFocusPane(session.id, false) }}
    onMouseDown={event => {
      if ((event.target as Element).closest('button,input')) return
      if (focused) requestAnimationFrame(() => display.current?.focus()); else onFocusPane(session.id, true)
    }}>
    {split && <div className="terminal-pane-header">
      <span className="terminal-kind">{kindBadge(session)}</span><span className="terminal-pane-title" title={session.directory}>{name}</span>{account && <span className="terminal-account" title={t('accounts.badge', { name: account })}>{account}</span>}
      <ActivityMark state={activity} idle={<i className={'terminal-dot ' + session.status} aria-hidden="true" />} />
      <button type="button" className="terminal-pane-close" aria-label={t('terminal.pane.close', { name })} title={t('terminal.pane.closeTitle')} onClick={() => onClosePane(session)}><X size={12} /></button>
    </div>}
    {searcher && <SearchBar addon={searcher} onClose={() => { setSearcher(null); display.current?.focus() }} />}
    <div ref={host} className="unified-terminal-host" title={t('terminal.copyHint')} />
    {(error || session.error) && <p className="companion-terminal-error" role="alert">{errorText(error || session.error)}</p>}
    {rerun && <div className="terminal-rerun" role="status" data-terminal-rerun>
      <span className="terminal-rerun-label">{t('terminal.rerun.label')}</span><code title={rerun}>{rerun}</code>
      <button type="button" className="terminal-rerun-run" onClick={() => { onRerun(session); requestAnimationFrame(() => display.current?.focus()) }}><Play size={12} aria-hidden="true" />{t('terminal.rerun.run')}</button>
      <button type="button" className="terminal-rerun-dismiss" aria-label={t('terminal.rerun.dismiss')} title={t('terminal.rerun.dismiss')} onClick={() => onDismissRerun(session)}><X size={12} /></button>
    </div>}
    <div className="unified-terminal-footer"><span role="status">{session.status === 'running' ? t('terminal.status.running') : session.status === 'starting' ? t('terminal.status.starting') : t('terminal.status.ended')}</span>{broadcast && <button type="button" className="terminal-broadcast" title={t('terminal.broadcast.stop')} aria-label={t('terminal.broadcast.stop')} onClick={onStopBroadcast}>{t('terminal.broadcast.on')}<X size={11} aria-hidden="true" /></button>}
      {session.status === 'running' && <button type="button" className="terminal-redraw" title={t('terminal.redrawTitle')} aria-label={t('terminal.redrawLabel', { name })} onClick={() => redraw.current()}><RefreshCcw size={12} /><span>{t('terminal.redraw')}</span></button>}<button type="button" className="terminal-open-folder" title={session.directory} aria-label={t(session.kind === 'ssh' ? 'terminal.openRemoteFolder' : 'terminal.openFolder')} onClick={() => { if (session.kind === 'ssh') { onFiles(session); return } void window.electronAPI.companion.openTerminalDirectory(session.id).catch(reason => setError(reason instanceof Error ? reason.message : String(reason))) }}><FolderOpen size={14} /><span>{session.directory}</span></button></div>
  </div>
}

/** Terminals closed during this run: reopen one (with its last lines) or all of them. Kept in memory only. */
function ClosedTerminals({ items, disabled, onReopen }: { items: ClosedTerminal[]; disabled: boolean; onReopen: (items: ClosedTerminal[]) => void }) {
  const { t, i18n } = useTranslation()
  const time = (at: number) => new Date(at).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' })
  return <div className="terminal-closed" data-terminal-closed-list>
    <ul aria-label={t('terminal.closed.label')}>{items.map(item => <li key={item.id}>
      <button type="button" disabled={disabled} title={item.directory} onClick={() => onReopen([item])}>
        <span className="terminal-kind">{kindBadge(item)}</span>
        <span className="terminal-closed-name">{item.name || folderLabel(item.directory) || kindName(item.kind)}</span>
        {item.command && <code title={t('terminal.closed.running', { command: item.command })}>{item.command}</code>}
        <time dateTime={new Date(item.closedAt).toISOString()}>{time(item.closedAt)}</time>
        <span className="terminal-closed-action">{t('terminal.closed.reopen')}</span>
      </button></li>)}</ul>
    {items.length > 1 && <Button size="sm" variant="outline" disabled={disabled} onClick={() => onReopen(items)}><History size={14} className="mr-1.5" />{t('terminal.closed.reopenAll', { count: items.length })}</Button>}
    <p>{t('terminal.closed.hint')}</p>
  </div>
}

/** Drag with a pointer, or focus and use the arrow keys (Home/End for the limits). */
function PaneDivider({ path, split, ratio, area, container, onChange, onCommit }: {
  path: string; split: SplitDirection; ratio: number; area: PaneRect; container: () => HTMLDivElement | null | undefined
  onChange: (path: string, ratio: number) => void; onCommit: () => void
}) {
  const { t } = useTranslation()
  const [dragging, setDragging] = useState(false)
  const row = split === 'row'
  const at = row ? area.x + area.w * ratio : area.y + area.h * ratio
  const style: CSSProperties = row ? { left: `calc(${at * 100}% - ${GAP}px)`, width: GAP * 2, top: `${area.y * 100}%`, height: `${area.h * 100}%` }
    : { top: `calc(${at * 100}% - ${GAP}px)`, height: GAP * 2, left: `${area.x * 100}%`, width: `${area.w * 100}%` }
  const fromPointer = (clientX: number, clientY: number) => {
    const box = container()?.getBoundingClientRect()
    if (!box?.width || !box.height) return
    const position = row ? (clientX - box.left) / box.width : (clientY - box.top) / box.height
    onChange(path, clampRatio(row ? (position - area.x) / area.w : (position - area.y) / area.h))
  }
  const keys: Record<string, number> = row ? { ArrowLeft: -0.05, ArrowRight: 0.05 } : { ArrowUp: -0.05, ArrowDown: 0.05 }
  const onKeyDown = (event: ReactKeyboardEvent) => {
    const next = event.key === 'Home' ? MIN_RATIO : event.key === 'End' ? MAX_RATIO : keys[event.key] !== undefined ? clampRatio(ratio + keys[event.key]) : undefined
    if (next === undefined || event.altKey || event.ctrlKey || event.metaKey) return
    event.preventDefault(); event.stopPropagation()
    onChange(path, next); onCommit()
  }
  return <div className={'terminal-divider' + (dragging ? ' is-dragging' : '')} style={style} role="separator" tabIndex={0} aria-orientation={row ? 'vertical' : 'horizontal'}
    aria-label={row ? t('terminal.pane.resizeRow') : t('terminal.pane.resizeColumn')}
    aria-valuenow={Math.round(ratio * 100)} aria-valuemin={MIN_RATIO * 100} aria-valuemax={MAX_RATIO * 100} onKeyDown={onKeyDown}
    onPointerDown={event => { if (event.button !== 0) return; event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); setDragging(true) }}
    onPointerMove={event => { if (dragging) fromPointer(event.clientX, event.clientY) }}
    onPointerUp={event => { if (!dragging) return; event.currentTarget.releasePointerCapture(event.pointerId); setDragging(false); onCommit() }}
    onPointerCancel={() => { if (dragging) { setDragging(false); onCommit() } }} />
}

const LAST_TERMINAL_KEY = 'dailyworkmate.terminal.lastCreate'
/** The shell or server (a choice value, see terminalChoices) and the folder of the terminal opened last. */
function readLastTerminal(): { choice: string; directory: string } {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(LAST_TERMINAL_KEY) || 'null')
    if (value && typeof value === 'object' && 'directory' in value && typeof value.directory === 'string') {
      // Older entries name only the kind of shell, which is that shell's choice value.
      const choice = 'choice' in value && typeof value.choice === 'string' ? value.choice : 'kind' in value && typeof value.kind === 'string' ? value.kind : ''
      return { choice: choice.slice(0, 4096), directory: value.directory.slice(0, 4096) }
    }
  } catch (error) { console.warn('[Terminal] Read last shell:', error) }
  return { choice: '', directory: '' }
}
function saveLastTerminal(choice: string, directory: string) {
  try { localStorage.setItem(LAST_TERMINAL_KEY, JSON.stringify({ choice, directory })) } catch (error) { console.warn('[Terminal] Save last shell:', error) }
}

export function TerminalPanel({ visible, workspaces, model, onOpenWork, createdTerminalId, reveal, agentStates, screenReaderMode = false, onActivity, optionsSlot }: {
  visible: boolean; workspaces: WorkspaceGrant[]; model: string
  onOpenWork?: () => void; createdTerminalId?: string; screenReaderMode?: boolean
  /** Show and focus this terminal (from the agent board); a new nonce asks again for the same terminal. */
  reveal?: { id: string; nonce: number }
  /** What the agent board knows: an approval or a failure a coding agent shows, which the screen alone may miss. */
  agentStates?: Record<string, ActivityState>
  /** All terminals together, for the Terminal tab above: working, an unseen finished result, or idle. */
  onActivity?: (state: ActivityState) => void
  /** Where the options button goes: the Assistant's control row. Without it the button sits in the tab bar. */
  optionsSlot?: HTMLElement | null
}) {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const api = window.electronAPI?.terminal
  const [state, setState] = useState<TerminalState | null>(null)
  // A new terminal starts with the shell (or server) and the folder used last time; a choice that is gone falls back to the default.
  const [choice, setChoice] = useState(() => readLastTerminal().choice)
  const [directory, setDirectory] = useState(() => readLastTerminal().directory), [remoteDirectory, setRemoteDirectory] = useState('')
  const hosts = useSshStore(state => state.hosts), startSsh = useSshStore(state => state.start), remoteFolders = useSshStore(state => state.folders)
  const appearance = useTerminalAppearance()
  const [side, setSideState] = useState(readSide), [filesFor, setFilesFor] = useState<{ hostId: string; at: number }>()
  const setSide = (section?: SideSection) => { setSideState(section); try { if (section) localStorage.setItem(SIDE_KEY, section); else localStorage.removeItem(SIDE_KEY) } catch { /* this session only */ } }
  const [menu, setMenu] = useState(false)
  /** The tab whose panes all receive what is typed in one of them. */
  const [broadcastTab, setBroadcastTab] = useState('')
  const handles = useRef(new Map<string, TerminalHandle>())
  const [workspaceId, setWorkspaceId] = useState('')
  // AI accounts: another sign-in of Claude Code, Codex and others, set for a whole terminal.
  const savedAccounts = useCliEnvironments(state => state.list)
  useEffect(() => { if (visible && !savedAccounts) void useCliEnvironments.getState().load() }, [visible, savedAccounts])
  const [managing, setManaging] = useState(false), [accountId, setAccountId] = useState('')
  const [creating, setCreating] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // Per-terminal remount counter: Reconnect rebuilds only that terminal's xterm.
  const [revisions, setRevisions] = useState<Record<string, number>>({})
  const [activity, setActivity] = useState<Record<string, ActivityState>>({})
  // Startup/exit options are rarely changed, so they stay folded away unless opened.
  const [scrollback, setScrollback] = useState(readScrollback)
  // Narrow windows stack side-by-side panes; the saved layout is unchanged.
  const [narrow, setNarrow] = useState(() => typeof matchMedia === 'function' && matchMedia(NARROW).matches)
  const mounted = useRef(true)
  const refreshing = useRef(false)
  const operation = useRef(false)
  const accepted = useRef<TerminalState | null>(null)
  const freshTerminal = useRef('')
  const focusOnActivate = useRef(false)
  const revealing = useRef('')
  const paneAreas = useRef<Record<string, HTMLDivElement | null>>({})
  // Bumped on every tab switch or divider move so a state refresh that started earlier cannot undo it.
  const selection = useRef(0)
  useEffect(() => {
    if (!createdTerminalId || !api) return
    freshTerminal.current = createdTerminalId
    setCreating(false)
    void api.get().then(accept).catch(report)
  }, [createdTerminalId, api])
  const accept = (next: TerminalState) => { if (mounted.current) { accepted.current = next; setState(next) } }
  // Tab renaming happens in place (Electron has no prompt dialog); the name is saved by the terminal host.
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null)
  const rename = async (id: string, value: string) => {
    setRenaming(null)
    try { if (api) accept(await api.rename(id, value)) } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
  }
  // Briefly mark tabs the assistant just typed into, so its input never goes unnoticed.
  const [brainInput, setBrainInput] = useState<Record<string, number>>({})
  useEffect(() => {
    const supervisor = window.electronAPI?.supervisor
    if (!supervisor) return
    const timers = new Set<ReturnType<typeof setTimeout>>()
    const stop = supervisor.onEvent(event => {
      if (event.type !== 'input' || !mounted.current) return
      setBrainInput(current => ({ ...current, [event.id]: event.at }))
      const timer = setTimeout(() => { timers.delete(timer); if (mounted.current) setBrainInput(current => { const { [event.id]: at, ...rest } = current; return at === event.at ? rest : current }) }, 8000)
      timers.add(timer)
    })
    return () => { stop(); for (const timer of timers) clearTimeout(timer) }
  }, [])
  const report = (reason: unknown) => { if (mounted.current) setError(reason instanceof Error ? reason.message : String(reason)) }
  useEffect(() => {
    mounted.current = true
    if (!api) { setError(t('terminal.bridgeUnavailable')); return }
    void api.get().then(accept).catch(report)
    return () => { mounted.current = false }
  }, [api])
  useEffect(() => {
    if (typeof matchMedia !== 'function') return
    const query = matchMedia(NARROW), update = () => setNarrow(query.matches)
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  useEffect(() => {
    if (!directory && (workspaces[0] || state?.defaultDirectory)) setDirectory(workspaces[0]?.path || state!.defaultDirectory)
    if (!workspaces.some(folder => folder.id === workspaceId)) setWorkspaceId(workspaces[0]?.id || '')
  }, [workspaces, workspaceId, directory, state?.defaultDirectory])
  useEffect(() => {
    if (!visible || !api) return
    const refresh = () => {
      if (refreshing.current || operation.current) return
      refreshing.current = true
      const epoch = selection.current
      void api.get().then(next => { if (epoch === selection.current) accept(next) }).catch(report).finally(() => { refreshing.current = false })
    }
    refresh(); const timer = setInterval(refresh, 3000)
    return () => clearInterval(timer)
  }, [visible, api])
  useEffect(startSsh, [startSsh])
  const perform = async (work: () => Promise<TerminalState>) => {
    if (operation.current) return
    operation.current = true; setBusy(true); setError('')
    try { accept(await work()) } catch (reason) { report(reason) }
    finally { operation.current = false; if (mounted.current) setBusy(false) }
  }
  const choices: TerminalChoice[] = [...(state?.shells.map(shellChoice) || []), ...hosts.map(hostChoice)]
  // PowerShell on Windows; elsewhere the login shell, which is listed before the others.
  const selected = choices.find(item => item.value === choice) || choices.find(item => item.available && item.kind !== 'opencode') || choices[0]
  const accountName = (session: Pick<TerminalSession, 'account'>) => !session.account || isDefaultAccount(session.account) ? '' : savedAccounts?.find(item => item.id === session.account)?.name ?? (savedAccounts ? t('accounts.deleted') : '')
  const accountTitle = (account: CliEnvironment) => (account.kind === 'other' ? '' : AGENT_NAMES[account.kind] + ' · ') + (isDefaultAccount(account.id) ? t('accounts.default') : account.name)
  const open = async (target: Pick<TerminalChoice, 'kind' | 'profile'>, folder: string, account?: { id: string; start: boolean }) => {
    if (target.kind === 'opencode') { onOpenWork?.(); setCreating(false); return }
    const input: TerminalCreateInput = { id: crypto.randomUUID(), kind: target.kind, ...(target.profile ? { profile: target.profile } : {}), directory: folder, cols: 100, rows: 30, ...(account ? { account: account.id, start: account.start } : {}) }
    await perform(async () => { const next = await api.create(input); freshTerminal.current = input.id; saveLastTerminal(target.profile ? target.kind + ':' + target.profile : target.kind, target.kind === 'ssh' ? directory.trim() : folder); focusOnActivate.current = true; if (mounted.current) setCreating(false); return next })
  }
  const openHost = (host: SshHostView, folder = '~') => open({ kind: 'ssh', profile: host.id }, folder)
  /** With an account: the shown terminal's shell and folder, else the ones offered for a new terminal. */
  const openAccount = (id: string, start: boolean) => {
    const usable = choices.filter(item => takesAccount(item.kind) && item.available)
    const shell = usable.find(item => item.kind === active?.kind && item.profile === active.profile) || usable.find(item => item.value === selected?.value) || usable[0]
    if (shell) void open(shell, accountFolder, { id, start }); else setError(t('accounts.noShell'))
  }
  const switchAccount = async (id: string) => {
    if (!active) return
    await perform(() => api.useAccount(active.id, id))
    handles.current.get(active.id)?.focus()
  }
  const sessions = new Map(state?.sessions.map(session => [session.id, session]))
  // Hosts without layouts (older saved files) show one pane per tab.
  const tabs: TerminalTab[] = state ? state.tabs ?? state.sessions.map(session => ({ id: session.id, layout: { pane: session.id }, focused: session.id })) : []
  const activeTab = state ? tabOf(tabs, state.activeId) ?? tabs[0] : undefined
  const active = state?.sessions.find(session => session.id === state.activeId)
  const accountFolder = active && takesAccount(active.kind) ? active.directory : directory.trim() || state?.defaultDirectory || ''
  const switchBlocked = !active ? t('terminal.split.none') : !takesAccount(active.kind) ? t('accounts.localOnly') : active.status !== 'running' || active.info?.atPrompt === false ? t('accounts.busy') : ''
  const paneSessions = (tab: TerminalTab) => panesOf(tab.layout).flatMap(id => sessions.get(id) ? [sessions.get(id)!] : [])
  const agentState = (id: string) => agentStates?.[id] === 'waiting' || agentStates?.[id] === 'error' ? agentStates[id] : undefined
  const paneActivity = (session: TerminalSession): ActivityState => session.status === 'starting' ? 'working' : session.status === 'running' ? agentState(session.id) ?? activity[session.id] ?? 'idle' : activity[session.id] === 'error' ? 'error' : activity[session.id] === 'done' ? 'done' : 'idle'
  const working = (session: TerminalSession) => paneActivity(session) === 'working'
  const updateSession = (session: TerminalSession) => {
    const current = accepted.current
    if (!current) return
    const previous = current.sessions.find(item => item.id === session.id)
    // Polls carry no live info; keep the last one rather than blanking it until the next refresh.
    if (previous && (previous.status !== session.status || previous.error !== session.error || previous.directory !== session.directory || previous.previous?.command !== session.previous?.command)) accept({ ...current, sessions: current.sessions.map(item => item.id === session.id ? { ...session, ...(item.info ? { info: item.info } : {}) } : item) })
  }
  // "Run again" offers that were dismissed here; the host withdraws an offer itself once any command runs there.
  const [dismissedRerun, setDismissedRerun] = useState<Set<string>>(() => new Set())
  const rerunKey = (session: TerminalSession) => session.id + ':' + (session.previous?.savedAt ?? 0)
  const rerunOf = (session: TerminalSession) => session.status === 'running' && session.previous?.command && !dismissedRerun.has(rerunKey(session)) ? session.previous.command : undefined
  const dismissRerun = (session: TerminalSession) => setDismissedRerun(current => new Set(current).add(rerunKey(session)))
  const runAgain = (session: TerminalSession) => {
    const command = session.previous?.command
    if (!api || !command || session.status !== 'running') return
    dismissRerun(session)
    void api.write(session.id, command + '\r').catch(report)
  }
  const closed = state?.closed ?? []
  /** Reopens closed terminals as new tabs, newest last so the latest ends up selected; stops at the terminal limit. */
  const reopen = (items: ClosedTerminal[]) => perform(async () => {
    let next = accepted.current!
    for (const item of [...items].reverse()) {
      const id = crypto.randomUUID()
      next = await api.create({ id, kind: item.kind, ...(item.profile ? { profile: item.profile } : {}), directory: item.directory, cols: active?.cols || 100, rows: active?.rows || 30, reopen: item.id })
      freshTerminal.current = id; accept(next)
    }
    focusOnActivate.current = true
    if (mounted.current) setCreating(false)
    return next
  })
  // Switch locally first and never disable the clicked tab: a focused button that becomes disabled
  // strands keyboard focus, and the IME, outside every terminal.
  const select = (id: string) => {
    revealing.current = ''
    const current = accepted.current
    if (!api || !current || current.activeId === id || !current.sessions.some(session => session.id === id)) return
    const epoch = ++selection.current
    accept({ ...current, activeId: id, tabs: current.tabs?.map(tab => tab.focused !== id && panesOf(tab.layout).includes(id) ? { ...tab, focused: id } : tab) })
    void api.select(id).then(next => { if (epoch === selection.current) accept(next) })
      .catch(reason => { report(reason); void api.get().then(accept).catch(report) })
  }
  const focusPane = (id: string, focusTerminal: boolean) => { if (focusTerminal) focusOnActivate.current = true; select(id) }
  useEffect(() => {
    if (!reveal || !api) return
    // The pane takes the caret and is marked once it is shown, also when it is the one in front already.
    // Before the first state arrives, ask the host to switch; the answer is the state to show.
    if (accepted.current?.sessions.some(session => session.id === reveal.id)) select(reveal.id)
    else { const epoch = ++selection.current; void api.select(reveal.id).then(next => { if (epoch === selection.current) accept(next) }).catch(reason => { revealing.current = ''; report(reason) }) }
    revealing.current = reveal.id
    // Only a new request moves the selection; select itself changes on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal?.nonce, api])
  const markActivity = useCallback((id: string, state: ActivityState) => setActivity(current => (current[id] ?? 'idle') === state ? current : { ...current, [id]: state }), [])
  const summary = combineActivity((state?.sessions ?? []).map(paneActivity))
  const reportActivity = useRef(onActivity); reportActivity.current = onActivity
  useEffect(() => { reportActivity.current?.(summary) }, [summary])
  const closeSessions = (targets: TerminalSession[]) => perform(async () => {
    let next = accepted.current!
    for (const session of targets) next = await api.close(session.id)
    return next
  })
  const confirm = useConfirm(visible)
  const closePane = async (session: TerminalSession) => {
    if (working(session) && !await confirm(t('terminal.pane.closeConfirm'))) return
    void closeSessions([session])
  }
  const moveDivider = (tab: TerminalTab, path: string, ratio: number) => {
    const current = accepted.current
    if (!current?.tabs) return
    ++selection.current
    accept({ ...current, tabs: current.tabs.map(item => item.id === tab.id ? { ...item, layout: setRatio(item.layout, path, ratio) } : item) })
  }
  const saveDividers = (tab: TerminalTab) => {
    const layout = accepted.current?.tabs?.find(item => item.id === tab.id)?.layout
    if (!layout || !api.saveLayout) return
    ++selection.current
    void api.saveLayout(tab.id, layout).catch(report)
  }
  /** Dragged on the tab bar: shown in the new order at once, saved by the terminal host. */
  const moveTab = (id: string, before?: string) => {
    const current = accepted.current
    if (!current?.tabs || !api.moveTab) return
    const epoch = ++selection.current
    accept({ ...current, tabs: moveBefore(current.tabs, id, before) })
    void api.moveTab(id, before).then(next => { if (epoch === selection.current) accept(next) })
      .catch(reason => { report(reason); void api.get().then(accept).catch(report) })
  }
  const activeShell = active && state && shellOf(active, state.shells)
  const splitBlocked = !state || !active || !activeTab ? t('terminal.split.none')
    : state.sessions.length >= 16 ? t('terminal.split.tooMany')
      : panesOf(activeTab.layout).length >= MAX_PANES ? t('terminal.split.maxPanes', { max: MAX_PANES })
        : active.kind === 'ssh' ? hosts.some(host => host.id === active.profile) ? '' : t('terminal.split.serverGone')
          : !activeShell?.available ? activeShell?.reason || t('terminal.split.shellUnavailable') : ''
  // A new pane runs the focused pane's shell in that pane's current folder.
  const split = async (direction: SplitDirection) => {
    if (splitBlocked || !active || busy) return
    const input: TerminalCreateInput = { id: crypto.randomUUID(), kind: active.kind, ...(active.profile ? { profile: active.profile } : {}), directory: active.directory, cols: active.cols, rows: active.rows, ...(active.account ? { account: active.account } : {}), split: { beside: active.id, direction } }
    await perform(async () => { const next = await api.create(input); freshTerminal.current = input.id; focusOnActivate.current = true; return next })
  }
  const arrows: Record<string, PaneDirection> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' }
  // Panel-wide shortcuts. Only these combinations are taken from the shell; everything else passes through.
  const shortcuts = (event: ReactKeyboardEvent) => {
    // Ctrl+Shift+T reopens the terminal closed last, as in browsers.
    if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && event.code === 'KeyT') {
      if (!closed.length || busy) return
      event.preventDefault(); event.stopPropagation()
      void reopen([closed[0]])
      return
    }
    // Ctrl+Shift+letter (⌘⇧ on a Mac) reaches no shell program, so these are free to use.
    if (event.shiftKey && !event.altKey && event.ctrlKey !== event.metaKey && (event.code === 'KeyP' || (event.code === 'KeyF' && active))) {
      event.preventDefault(); event.stopPropagation()
      if (event.code === 'KeyP') setMenu(true); else handles.current.get(active!.id)?.search()
      return
    }
    if (!event.altKey || event.ctrlKey || event.metaKey) return
    if (event.shiftKey && (event.code === 'Equal' || event.code === 'Minus')) {
      event.preventDefault(); event.stopPropagation()
      void split(event.code === 'Equal' ? 'row' : 'column')
      return
    }
    const direction = arrows[event.key]
    const target = !event.shiftKey && direction && activeTab && active ? neighborPane(activeTab.layout, active.id, direction, narrow) : undefined
    if (!target) return
    event.preventDefault(); event.stopPropagation()
    focusPane(target, true)
  }
  // Rarely needed (the same command on several servers at once), so it is a switch in the terminal options, not a
  // button on the tab bar. It belongs to one tab and is never saved.
  const canBroadcast = !!activeTab && panesOf(activeTab.layout).length > 1
  const broadcasting = canBroadcast && broadcastTab === activeTab.id
  const broadcast = (id: string, data: string) => {
    const tab = accepted.current?.tabs && tabOf(accepted.current.tabs, id)
    // Mouse reports carry positions of one pane's screen.
    if (!tab || tab.id !== broadcastTab || data.startsWith('\x1b[<') || data.startsWith('\x1b[M')) return
    for (const other of panesOf(tab.layout)) if (other !== id && accepted.current?.sessions.find(session => session.id === other)?.status === 'running') void writeInChunks(data, chunk => api.write(other, chunk)).catch(report)
  }
  const confirmPaste = (text: string) => {
    const lines = text.replace(/[\r\n]+$/, '').split(/\r\n|\r|\n/), shown = lines.slice(0, 6).map(line => line.length > 100 ? line.slice(0, 100) + '…' : line).join('\n')
    return confirm(t('terminal.paste.confirm', { count: lines.length }), shown + (lines.length > 6 ? '\n…' : ''))
  }
  const insert = async (text: string, run: boolean) => {
    const target = active && handles.current.get(active.id)
    // Text of several lines runs line by line even when it was only meant to be filled in.
    if (target && (run || !text.includes('\n') || await confirmPaste(text))) target.insert(text, run)
  }
  const saveOutput = () => {
    const text = active && handles.current.get(active.id)?.text()
    if (!active || !text) return
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' })), link = document.createElement('a')
    link.href = url; link.download = (label(active).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_') || 'terminal') + '-' + new Date().toISOString().slice(0, 19).replace(/:/g, '-') + '.txt'
    link.click(); setTimeout(() => URL.revokeObjectURL(url), 10000)
  }
  const showFiles = (session: TerminalSession) => { setFilesFor({ hostId: session.profile!, at: Date.now() }); setSide('files') }
  const openFolder = (session: TerminalSession) => { if (session.kind === 'ssh') showFiles(session); else void window.electronAPI.companion.openTerminalDirectory(session.id).catch(report) }
  const full = (state?.sessions.length || 0) >= 16 ? t('terminal.split.tooMany') : ''
  const quickItems = (): QuickItem[] => [
    ...(state?.shells || []).map(shellChoice).filter(item => item.kind !== 'opencode').map(item => ({ id: item.value, group: t('terminal.quick.shells'), name: item.name, icon: <TerminalIcon size={14} />, disabled: full || (item.available ? '' : item.reason || t('terminal.split.shellUnavailable')),
      run: () => void open(item, active && active.kind !== 'ssh' ? active.directory : directory.trim() || state!.defaultDirectory) })),
    ...[...hosts].sort((a, b) => b.lastUsedAt - a.lastUsedAt).map(host => ({ id: 'ssh:' + host.id, group: t('terminal.quick.servers'), name: host.name, detail: (host.user ? host.user + '@' : '') + host.host, icon: <Server size={14} />, disabled: full, run: () => void openHost(host) })),
    ...[...DEFAULT_ACCOUNTS, ...(savedAccounts ?? [])].map(account => ({ id: 'account:' + account.id, group: t('accounts.title'), name: accountTitle(account), detail: account.command || '', icon: <UsersRound size={14} />, disabled: full, run: () => openAccount(account.id, true) })),
    // Each server's most used folders lately, pinned first, as "recent folders" of VS Code Remote-SSH.
    ...[...hosts].sort((a, b) => b.lastUsedAt - a.lastUsedAt).flatMap(host => foldersOf(remoteFolders, host.id).slice(0, 5).map(folder => ({ id: 'ssh-folder:' + host.id + ':' + folder.path, group: t('remote.folders.quick'), name: folder.label, detail: host.name + (folder.label === folder.path ? '' : ' · ' + folder.path),
      icon: folder.pinned ? <Pin size={14} /> : <Folder size={14} />, disabled: full, run: () => void openHost(host, folder.path) }))).slice(0, 40),
    ...readSnippets().map(snippet => ({ id: snippet.id, group: t('terminal.quick.snippets'), name: snippet.name, detail: snippet.command.split('\n')[0], icon: <SquareTerminal size={14} />, disabled: active?.status === 'running' ? '' : t('terminal.quick.needsTerminal'), run: () => void insert(snippet.command, snippet.run) })),
    ...(active ? [
      { id: 'search', group: t('terminal.quick.actions'), name: t('terminal.tools.search'), detail: 'Ctrl+Shift+F', icon: <Search size={14} />, run: () => handles.current.get(active.id)?.search() },
      { id: 'save', group: t('terminal.quick.actions'), name: t('terminal.tools.save'), icon: <FileDown size={14} />, run: saveOutput },
      { id: 'clear', group: t('terminal.quick.actions'), name: t('terminal.tools.clear'), icon: <Eraser size={14} />, run: () => handles.current.get(active.id)?.clear() },
    ] : []),
  ]
  const showForm = creating || state?.sessions.length === 0
  const restoreOn = state?.preferences.restoreOnStartup ?? true
  const restoreScreen = state?.preferences.restoreScreen !== false
  const optionsButton = <HeaderPopover rootProps={{ 'data-terminal-options': '' }} icon={<SlidersHorizontal size={16} aria-hidden="true" />} label={t('terminal.options.title')}
    title={t('terminal.options.title') + ' · ' + t('terminal.options.restoreSummary') + ': ' + (restoreOn ? t('terminal.options.on') : t('terminal.options.off'))} panelClassName="unified-terminal-preferences">
    <label><input type="checkbox" role="switch" aria-label={t('terminal.options.restore')} checked={restoreOn} disabled={!state || busy} onChange={event => { void perform(() => api.savePreferences({ ...state!.preferences, restoreOnStartup: event.target.checked })) }} /><span>{t('terminal.options.restore')}<small>{t('terminal.options.restoreHint')}</small></span></label>
    <label><input type="checkbox" role="switch" aria-label={t('terminal.options.restoreScreen')} checked={restoreOn && restoreScreen} disabled={!state || busy || !restoreOn} onChange={event => { void perform(() => api.savePreferences({ ...state!.preferences, restoreScreen: event.target.checked })) }} /><span>{t('terminal.options.restoreScreen')}<small>{t('terminal.options.restoreScreenHint')}</small></span></label>
    <label className={restoreOn ? '' : 'is-unavailable'}><input type="checkbox" role="switch" aria-label={t('terminal.options.resume')} checked={restoreOn && !!state?.preferences.resumeTasks} disabled={!state || busy || !restoreOn} onChange={event => { void perform(() => api.savePreferences({ ...state!.preferences, resumeTasks: event.target.checked })) }} /><span>{t('terminal.options.resume')}<small>{t('terminal.options.resumeHint')}</small></span></label>
    <label className="terminal-scrollback-field">{t('terminal.options.scrollback')}
      <select aria-label={t('terminal.options.scrollback')} value={scrollback} onChange={event => { const value = Number(event.target.value); try { saveScrollback(value); setScrollback(value) } catch (reason) { report(reason) } }}>
        {SCROLLBACK_CHOICES.map(value => <option key={value} value={value}>{t('terminal.options.scrollbackLines', { count: value, value: value.toLocaleString(i18n.language) })}</option>)}
      </select>
      <small>{t('terminal.options.scrollbackHint')}</small></label>
    <AppearanceFields />
    <label className={canBroadcast ? '' : 'is-unavailable'}><input type="checkbox" role="switch" aria-label={t('terminal.broadcast.label')} checked={broadcasting} disabled={!canBroadcast} onChange={event => setBroadcastTab(event.target.checked ? activeTab!.id : '')} /><span>{t('terminal.broadcast.label')}<small>{t('terminal.broadcast.hint')}</small>{!canBroadcast && <small>{t('terminal.broadcast.needsPanes')}</small>}</span></label>
    <p>{t('terminal.options.quitHint')}</p>
  </HeaderPopover>
  const splitTitle = (direction: SplitDirection) => splitBlocked || (direction === 'row' ? t('terminal.split.rightTitle') : t('terminal.split.downTitle'))
  return <section className="unified-terminal" style={schemeVariables(appearance.scheme) as CSSProperties} aria-label={t('terminal.panel')} onKeyDownCapture={shortcuts}>
    {/* Terminal options open from a button in the Assistant's control row, never as a row of their own. */}
    {optionsSlot && createPortal(optionsButton, optionsSlot)}
    <div className="unified-terminal-tabs">
      {!optionsSlot && optionsButton}
      {active && <button type="button" className="companion-icon-button terminal-current-folder" aria-label={t(active.kind === 'ssh' ? 'terminal.openRemoteFolder' : 'terminal.openCurrentFolder')} title={active.directory} onClick={() => openFolder(active)}><FolderOpen size={16} /></button>}
      <ScrollableSessionTabs activeId={activeTab?.id} visible={visible} label={t('terminal.tabs.label')} onMove={moveTab}>{tabs.map((tab, index) => {
        const panes = paneSessions(tab)
        // The tab is named after its focused pane and shows activity while any of its panes is busy.
        const lead = sessions.get(tab.focused) || panes[0]
        if (!lead) return null
        const selected = tab.id === activeTab?.id, tabState = combineActivity(panes.map(paneActivity))
        return <div className={'unified-terminal-tab' + (selected ? ' is-active' : '')} key={tab.id} data-session-tab={tab.id}>
          <button type="button" role="tab" id={'terminal-tab-' + tab.id} aria-controls={'terminal-panel-' + tab.id} aria-selected={selected} tabIndex={selected ? 0 : -1} disabled={busy} onClick={() => { focusOnActivate.current = true; select(tab.focused) }} onKeyDown={event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) || event.altKey) return
            event.preventDefault()
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
            select(tabs[next].focused); document.getElementById('terminal-tab-' + tabs[next].id)?.focus({ preventScroll: true })
          }} onDoubleClick={() => setRenaming({ id: lead.id, value: lead.name || '' })} title={lead.title + ' · ' + lead.directory + (panes.length > 1 ? ' · ' + t('terminal.pane.count', { n: panes.length }) : '') + (tabState !== 'idle' ? ' · ' + t('terminal.activity.' + tabState) : '') + (tabs.length > 1 ? '\n' + t('terminal.tabs.moveHint') : '')}><TerminalIcon size={14} />{renaming?.id === lead.id ? <input className="terminal-task terminal-rename" autoFocus aria-label={t('terminalBrain.renamePrompt')} placeholder={label({ ...lead, name: undefined })} maxLength={40} value={renaming.value}
              onClick={event => event.stopPropagation()} onKeyDown={event => { event.stopPropagation(); if (event.key === 'Enter' && !event.nativeEvent.isComposing) void rename(lead.id, renaming.value); if (event.key === 'Escape') setRenaming(null) }}
              onChange={event => setRenaming({ id: lead.id, value: event.target.value })} onBlur={() => void rename(lead.id, renaming.value)} />
              : <span className="terminal-task">{label(lead)}</span>}<span className="terminal-kind">{kindBadge(lead)}</span>{accountName(lead) && <span className="terminal-account" title={t('accounts.badge', { name: accountName(lead) })}>{accountName(lead)}</span>}
            {panes.some(session => brainInput[session.id]) && <span className="terminal-tab-brain" title={t('terminalBrain.brainInput')}>AI</span>}
            {panes.length > 1 && <span className="terminal-pane-count" aria-hidden="true">{panes.length}</span>}
            <ActivityMark state={tabState} idle={<i className={'terminal-dot ' + lead.status} aria-hidden="true" />} /></button>
          <button type="button" className="terminal-close" aria-label={t('terminal.tabs.close', { title: lead.title })} title={panes.length > 1 ? t('terminal.tabs.closeTabTitle') : t('terminal.tabs.closeTitle')} disabled={busy} onClick={async () => { if (panes.some(session => session.status === 'running') && !await confirm(t('terminal.tabs.closeConfirm'))) return; void closeSessions(panes) }}><X size={13} /></button>
        </div>
      })}</ScrollableSessionTabs>
      <Button variant="ghost" size="sm" aria-label={t('terminal.tabs.newLabel')} disabled={busy || !state || state.sessions.length >= 16} onClick={() => setCreating(value => !value)}><Plus size={15} /><span className="terminal-tool-label">{t('terminal.tabs.new')}</span></Button>
      {!!closed.length && <HeaderPopover chip lazy rootProps={{ 'data-terminal-closed': '' }} icon={<History size={14} aria-hidden="true" />} text={String(closed.length)}
        label={t('terminal.closed.title')} title={t('terminal.closed.title') + ' · Ctrl+Shift+T'} panelClassName="terminal-closed-panel">
        {close => <ClosedTerminals items={closed} disabled={busy} onReopen={items => { close(); void reopen(items) }} />}
      </HeaderPopover>}
      <QuickMenu open={menu} onOpenChange={setMenu} items={quickItems} />
      {active && <>
        {/* Disabled buttons show no tooltip, so the reason sits on a wrapper. */}
        <span title={splitTitle('row')}><Button variant="ghost" size="sm" aria-label={t('terminal.split.right')} aria-keyshortcuts="Alt+Shift+=" disabled={busy || !!splitBlocked} onClick={() => { void split('row') }}><Columns2 size={15} /></Button></span>
        <span title={splitTitle('column')}><Button variant="ghost" size="sm" aria-label={t('terminal.split.down')} aria-keyshortcuts="Alt+Shift+-" disabled={busy || !!splitBlocked} onClick={() => { void split('column') }}><Rows2 size={15} /></Button></span>
        <Button variant="ghost" size="sm" aria-label={t('terminal.tools.search')} aria-keyshortcuts="Control+Shift+F" title={t('terminal.tools.search') + ' (Ctrl+Shift+F)'} onClick={() => handles.current.get(active.id)?.search()}><Search size={15} /></Button>
        <Button variant="ghost" size="sm" aria-label={t('terminal.tabs.reconnect')} title={t('terminal.tabs.reconnect')} disabled={busy || active.status === 'starting' || active.status === 'running'} onClick={() => { void perform(async () => { const id = active.id; const next = await api.restart(id); freshTerminal.current = id; focusOnActivate.current = true; if (mounted.current) setRevisions(current => ({ ...current, [id]: (current[id] || 0) + 1 })); return next }) }}><RotateCw size={15} />{(active.status === 'exited' || active.status === 'error') && <span className="terminal-tool-label">{t('terminal.tabs.reconnect')}</span>}</Button>
      </>}
      {state && <HeaderPopover chip lazy rootProps={{ 'data-ai-accounts-button': '' }} icon={<UsersRound size={14} aria-hidden="true" />} text={t('accounts.title')}
        label={t('accounts.title')} title={t('accounts.buttonTitle')} panelClassName="ai-accounts-panel">
        {close => <AccountsMenu folder={accountFolder} blocked={full} switchBlocked={switchBlocked} current={active?.account}
          onOpen={(id, start) => { close(); openAccount(id, start) }} onSwitch={id => { close(); void switchAccount(id) }} onManage={() => { close(); setManaging(true) }} />}
      </HeaderPopover>}
      {managing && <AccountsDialog onClose={() => setManaging(false)} />}
      <Button variant="ghost" size="sm" aria-label={t('remote.side.toggle')} aria-pressed={!!side} title={t('remote.side.toggle')} onClick={() => setSide(side ? undefined : 'servers')}><PanelRight size={15} /></Button>
    </div>
    <div className="terminal-body"><div className="terminal-main">
    {showForm && <div className="unified-terminal-create">
      <label>{t('terminal.create.shell')}<select aria-label={t('terminal.create.shell')} value={selected?.value || ''} disabled={busy} onChange={event => setChoice(event.target.value)}>
        {choices.filter(item => item.kind !== 'ssh').map(item => <option key={item.value} value={item.value} disabled={!item.available}>{item.name}</option>)}
        {!!hosts.length && <optgroup label={t('terminal.quick.servers')}>{choices.filter(item => item.kind === 'ssh').map(item => <option key={item.value} value={item.value}>{item.name}</option>)}</optgroup>}</select></label>
      {selected?.kind === 'opencode' ? <label className="terminal-directory-field">{t('terminal.create.authorizedFolder')}<select aria-label={t('terminal.create.authorizedFolderLabel')} value={workspaceId} disabled={busy} onChange={event => setWorkspaceId(event.target.value)}><option value="">{t('terminal.create.chooseAuthorizedFolder')}</option>{workspaces.map(folder => <option key={folder.id} value={folder.id}>{folder.name} · {folder.writable ? t('terminal.create.writable') : t('terminal.create.readOnly')}</option>)}</select></label>
        : selected?.kind === 'ssh' ? <label className="terminal-directory-field">{t('terminal.create.remoteDirectory')}<div><input aria-label={t('terminal.create.remoteDirectory')} value={remoteDirectory} disabled={busy} placeholder="~" spellCheck={false} list="terminal-remote-folders" onChange={event => setRemoteDirectory(event.target.value)} />
          <datalist id="terminal-remote-folders">{foldersOf(remoteFolders, selected.profile || '').map(folder => <option key={folder.path} value={folder.path}>{folder.label}</option>)}</datalist></div></label>
        : <label className="terminal-directory-field">{t('terminal.create.directory')}<div><input aria-label={t('terminal.create.directoryLabel')} value={directory} disabled={busy} placeholder={state?.defaultDirectory} onChange={event => setDirectory(event.target.value)} /><button type="button" aria-label={t('terminal.create.chooseDirectory')} disabled={busy} onClick={() => { void api.pickDirectory().then(selected => { if (selected && mounted.current) setDirectory(selected) }).catch(report) }}><FolderOpen size={17} /></button></div></label>}
      {selected && takesAccount(selected.kind) && !!savedAccounts?.length && <label>{t('accounts.title')}<select aria-label={t('accounts.title')} value={savedAccounts.some(item => item.id === accountId) ? accountId : ''} disabled={busy} onChange={event => setAccountId(event.target.value)}>
        <option value="">{t('accounts.none')}</option>{savedAccounts.map(item => <option key={item.id} value={item.id}>{accountTitle(item)}</option>)}</select></label>}
      <Button disabled={busy || !selected?.available || (selected.kind === 'opencode' ? !onOpenWork : selected.kind !== 'ssh' && !directory.trim())} onClick={() => { void open(selected!, selected!.kind === 'ssh' ? remoteDirectory.trim() || '~' : directory.trim(), takesAccount(selected!.kind) && savedAccounts?.some(item => item.id === accountId) ? { id: accountId, start: true } : undefined) }}>{busy ? <LoaderCircle size={15} className="animate-spin" /> : <Plus size={15} />}{t('terminal.create.open')}</Button>
      {creating && !!state?.sessions.length && <Button variant="ghost" disabled={busy} onClick={() => setCreating(false)}>{t('terminal.create.cancel')}</Button>}
      {selected?.kind === 'opencode' && !model && <p>{t('terminal.create.selectModel')}</p>}
      {selected && !selected.available && <p role="status">{/* Empty in English, where the shell's own reason is shown instead. */}{(selected.kind === 'wsl' ? t('terminal.create.wslMissing') : selected.kind === 'opencode' ? t('terminal.create.opencodeMissing') : '') || selected.reason}</p>}
    </div>}
    {error && <p className="companion-terminal-error" role="alert">{errorText(error)}</p>}
    {!state && !error && <div className="terminal-empty" role="status"><LoaderCircle size={22} className="animate-spin" />{t('terminal.restoring')}</div>}
    {active && activeTab ? <div className="unified-terminal-stack">{/* In an order of their own: moving a tab must not move its live xterm in the DOM. */
      [...tabs].sort((a, b) => a.id < b.id ? -1 : 1).map(tab => {
      const geometry = paneGeometry(tab.layout, narrow)
      const rects = new Map(geometry.panes.map(pane => [pane.id, pane.rect]))
      const tabActive = tab.id === activeTab.id, splitTab = geometry.panes.length > 1
      return <div key={tab.id} className={'unified-terminal-view' + (tabActive ? '' : ' is-inactive')} role="tabpanel" id={'terminal-panel-' + tab.id} aria-labelledby={'terminal-tab-' + tab.id}>
        <div className={'terminal-panes' + (splitTab ? ' is-split' : '')} ref={element => { paneAreas.current[tab.id] = element }}>
          {/* Creation order, not tree order: a new pane is appended, so existing xterms never move in the DOM. */}
          {state!.sessions.filter(session => rects.has(session.id)).map(session => <TerminalView key={session.id + ':' + (revisions[session.id] || 0)} session={session} account={accountName(session)} tabActive={tabActive} focused={session.id === tab.focused} visible={visible}
            split={splitTab} activity={paneActivity(session)} style={placement(rects.get(session.id)!)} screenReaderMode={screenReaderMode}
            fresh={freshTerminal.current === session.id} focusOnActivate={focusOnActivate} revealed={reveal?.id === session.id ? reveal.nonce : undefined} revealing={revealing} rerun={rerunOf(session)} broadcast={splitTab && broadcastTab === tab.id} onStopBroadcast={() => setBroadcastTab('')} handles={handles} confirmPaste={confirmPaste} onInput={broadcast} onFiles={showFiles} onAttached={() => { if (freshTerminal.current === session.id) freshTerminal.current = '' }} onSession={updateSession} onActivity={markActivity}
            onFocusPane={focusPane} onClosePane={closePane} onRerun={runAgain} onDismissRerun={dismissRerun} />)}
          {geometry.dividers.map(divider => <PaneDivider key={divider.path} path={divider.path} split={divider.split} ratio={divider.ratio} area={divider.area} container={() => paneAreas.current[tab.id]}
            onChange={(path, ratio) => moveDivider(tab, path, ratio)} onCommit={() => saveDividers(tab)} />)}
        </div>
      </div>
    })}</div>
      : state && <div className="terminal-empty"><TerminalIcon size={32} /><h2>{t('terminal.empty')}</h2>
        {/* After closing every terminal, they come back from here in one click. */}
        {!!closed.length && <ClosedTerminals items={closed} disabled={busy} onReopen={items => { void reopen(items) }} />}
</div>}
    </div>{side && <SidePanel section={side} onSection={setSide} visible={visible} active={active} request={filesFor} onOpenHost={(host, folder) => { if (full) setError(full); else void openHost(host, folder) }} onSnippet={snippet => void insert(snippet.command, snippet.run)} onCommand={command => void insert(command, false)} />}</div>
  </section>
}
