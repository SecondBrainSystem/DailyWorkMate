import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { RefreshCcw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ErrorText } from '@/components/ui/error-text'
import { observeTerminalLayout } from '@/lib/terminalLayout'
import { enableShiftWheelScroll, fittedSize, followPtySize, followScrollback, terminalOptions, writeInChunks } from '@/lib/terminalDisplay'
import { forwardImeSpaces } from '@/lib/terminalInput'
import { enableTerminalCopy } from '@/lib/terminalClipboard'
import { pollWorkTerminal } from '@/lib/terminalPolling'
import type { TerminalSnapshot } from '@shared/companion'
import '@xterm/xterm/css/xterm.css'

/**
 * The terminal a task's Claude Code or Codex works in. It belongs to the run, not to this view: the view attaches to it,
 * shows its whole output, lets the user answer or step in, and leaves it running when it goes away.
 */
export function TaskTerminal({ id, hidden, screenReaderMode = false }: { id: string; hidden: boolean; screenReaderMode?: boolean }) {
  const { t } = useTranslation()
  const host = useRef<HTMLDivElement>(null), display = useRef<Terminal | null>(null), redraw = useRef<() => void>(() => {})
  const hiddenRef = useRef(hidden); hiddenRef.current = hidden
  const [state, setState] = useState<'attaching' | 'running' | 'ended'>('attaching'), [error, setError] = useState('')
  useEffect(() => {
    const terminal = display.current
    if (!terminal) return
    if (hidden) { if (terminal.textarea && terminal.textarea === document.activeElement) terminal.blur(); return }
    const frame = requestAnimationFrame(() => terminal.focus())
    return () => cancelAnimationFrame(frame)
  }, [hidden])
  useEffect(() => {
    if (!host.current) return
    const api = window.electronAPI.companion
    const terminal = new Terminal(terminalOptions(screenReaderMode, { convertEol: false }))
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(host.current)
    display.current = terminal
    const spaces = forwardImeSpaces(terminal)
    const stopCopy = enableTerminalCopy(terminal, host.current, reason => setError(String(reason)))
    const stopShiftWheel = enableShiftWheelScroll(terminal, host.current), stopScrollback = followScrollback(terminal)
    let cancelled = false, remote: TerminalSnapshot | undefined, stopPolling = () => {}, writing: Promise<void> = Promise.resolve()
    const report = (reason: unknown) => { if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason)) }
    const ptySize = followPtySize(terminal, { conpty: navigator.userAgent.includes('Windows'), running: () => !!remote?.running && !cancelled, send: (cols, rows) => api.resizeTerminal(id, cols, rows), onError: report })
    const resize = () => { const size = cancelled ? undefined : fittedSize(host.current, fit); if (size) ptySize.resize(size) }
    redraw.current = () => { if (remote?.running && !cancelled) { void ptySize.redraw(); terminal.focus() } }
    const stopLayout = observeTerminalLayout(host.current, resize)
    const accept = async (next: TerminalSnapshot) => {
      if (cancelled) return
      remote = next
      if (next.reset) terminal.reset()
      if (next.data) await new Promise<void>(resolve => terminal.write(next.data, resolve))
      if (cancelled) return
      setState(next.running ? 'running' : 'ended')
      if (next.error) setError(next.error)
    }
    const data = terminal.onData(value => {
      if (!remote?.running || cancelled) return
      writing = writing.then(() => writeInChunks(value, chunk => api.writeTerminal(id, chunk), () => cancelled)).catch(report)
    })
    void (async () => {
      // The whole output so far: another view may have shown it, this one starts empty.
      const first = await api.pollTerminal(id, 0)
      if (cancelled) return
      await accept(first)
      resize()
      if (!hiddenRef.current) terminal.focus()
      stopPolling = pollWorkTerminal({ initial: first, poll: api.pollTerminal, accept, onError: (reason, ended) => { if (ended) setState('ended'); else report(reason) }, interval: () => hiddenRef.current ? 600 : 80 })
    })().catch(reason => {
      if (cancelled) return
      if (/Terminal is no longer active/.test(reason instanceof Error ? reason.message : String(reason))) setState('ended')
      else report(reason)
    })
    return () => {
      cancelled = true; stopPolling(); ptySize.cancel(); stopLayout(); stopShiftWheel(); stopScrollback(); stopCopy(); spaces.dispose(); data.dispose()
      if (display.current === terminal) display.current = null
      if (terminal.textarea && terminal.textarea === document.activeElement) terminal.blur()
      terminal.dispose()
    }
  }, [id])
  useEffect(() => { if (display.current) display.current.options.screenReaderMode = screenReaderMode }, [screenReaderMode])
  return <section className="companion-terminal command-task-terminal" aria-label={t('command.task.terminal')}>
    <div className="companion-terminal-toolbar"><span className="command-note">{t('command.task.terminalHint')}</span>
      <span className="companion-terminal-state" role="status" data-phase={state === 'ended' ? 'closed' : state === 'running' ? 'running' : 'starting'}>{state === 'ended' ? t('command.task.terminalEnded') : state === 'running' ? t('terminal.work.phase.running') : t('terminal.work.phase.starting')}</span>
      {state === 'running' && <Button size="sm" variant="ghost" className="terminal-redraw" title={t('terminal.redrawTitle')} onClick={() => redraw.current()}><RefreshCcw size={13} className="mr-1" />{t('terminal.redraw')}</Button>}</div>
    <div ref={host} className="companion-terminal-host" title={t('terminal.copyHint')} />
    {error && <div className="companion-terminal-error" role="alert"><ErrorText error={error} /></div>}
  </section>
}
