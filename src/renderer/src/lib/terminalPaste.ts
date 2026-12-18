import type { Terminal } from '@xterm/xterm'

/** Lines that would run one after another: a program in bracketed paste mode receives them as plain text instead. */
export function runsWhenPasted(text: string, bracketed: boolean): boolean {
  return !bracketed && /[\r\n]/.test(text.replace(/[\r\n]+$/, '')) || !bracketed && /[\r\n]$/.test(text)
}
type PasteKey = Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>
/** Windows users paste with Ctrl+V, which xterm would send as the control character ^V. */
export const pastesOnWindows = (event: PasteKey, windows: boolean) => windows && event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey && (event.key.toLowerCase() === 'v' || event.code === 'KeyV')

/**
 * Handles every paste into the terminal. Several lines are confirmed first when they would run at once.
 * A clipboard without text (an image) still reaches programs such as Claude Code as ^V.
 */
export function guardPaste(terminal: Terminal, host: HTMLElement, options: { confirm: (text: string) => Promise<boolean>; enabled: () => boolean; onError: (error: unknown) => void }): () => void {
  const paste = (event: ClipboardEvent) => {
    const text = event.clipboardData?.getData('text/plain') || ''
    if (!text) { event.preventDefault(); event.stopPropagation(); if (event.clipboardData?.items.length) terminal.input('\x16', true); return }
    if (!options.enabled() || !runsWhenPasted(text, terminal.modes.bracketedPasteMode)) return
    event.preventDefault(); event.stopPropagation()
    void options.confirm(text).then(accepted => { if (accepted) terminal.paste(text); terminal.focus() }).catch(options.onError)
  }
  host.addEventListener('paste', paste, true)
  return () => host.removeEventListener('paste', paste, true)
}
