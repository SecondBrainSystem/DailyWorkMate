import { useEffect, useRef } from 'react'
import { create } from 'zustand'

export const IS_MAC = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent)

/**
 * A key combination: `Mod` is Ctrl (⌘ on macOS); letters, digits, `/` and `,` are matched by physical key, so input
 * methods and keyboard layouts do not change them.
 */
export type ShortcutKeys = 'Mod+N' | 'Mod+H' | 'Mod+/' | 'Mod+,' | 'Alt+1' | 'Alt+2' | 'Alt+3' | 'Escape'
const CODES: Record<string, string> = { N: 'KeyN', H: 'KeyH', '/': 'Slash', ',': 'Comma', 1: 'Digit1', 2: 'Digit2', 3: 'Digit3' }

export function matchesShortcut(event: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>, keys: ShortcutKeys, mac = IS_MAC): boolean {
  if (keys === 'Escape') return event.key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
  const [modifier, key] = keys.split('+') as ['Mod' | 'Alt', string]
  const ctrl = modifier === 'Mod' && !mac, meta = modifier === 'Mod' && mac, alt = modifier === 'Alt'
  return event.code === CODES[key] && event.ctrlKey === ctrl && event.metaKey === meta && event.altKey === alt && !event.shiftKey
}

/** How a shortcut is written in tooltips and the shortcut list. */
export function shortcutLabel(keys: ShortcutKeys | string, mac = IS_MAC): string {
  return keys.replace('Mod+', mac ? '⌘' : 'Ctrl+').replace('Alt+', mac ? '⌥' : 'Alt+').replace('Escape', 'Esc')
}

export interface ShortcutBinding {
  keys: ShortcutKeys
  run: () => void
  /** Also inside a terminal. Off for keys shells use (Ctrl+N, Ctrl+H); Alt+1–3 leave the terminal on purpose. */
  inTerminal?: boolean
  /** Extra condition, checked before the key is taken (e.g. Esc stops a reply only from the message box). */
  when?: (event: KeyboardEvent) => boolean
  /** Also while a dialog is open (the shortcut list closes with the key that opened it). */
  inDialog?: boolean
}

const inTerminal = (target: EventTarget | null) => target instanceof Element && !!target.closest('.xterm')
/** Esc first closes an open menu or popover; only then may it stop a reply. */
export const popoverOpen = () => !!document.querySelector('.header-popover-panel:not([hidden]), .model-search-panel, [data-radix-popper-content-wrapper]')
export const dialogOpen = () => !!document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')
/**
 * The key was typed in a field other than `own`. Such a field has its own use for the key (Esc cancels an inline
 * editor), which a page shortcut taken in the capture phase would otherwise swallow.
 */
export const inOtherField = (target: EventTarget | null, own?: Element | null) =>
  typeof Element !== 'undefined' && target instanceof Element && target !== own && !!target.closest('input, textarea, select, [contenteditable="true"]')

/**
 * Page shortcuts, active only while the page is shown. Keys are taken before the focused element sees them (so a
 * terminal does not swallow Alt+1), but never while an input method is composing or a dialog is open.
 */
export function useShortcuts(active: boolean, bindings: ShortcutBinding[]) {
  const latest = useRef(bindings)
  latest.current = bindings
  useEffect(() => {
    if (!active) return
    const handle = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      // The key is matched first: the document is searched only for a key that is a shortcut, not for every key typed.
      const candidates = latest.current.filter(item => matchesShortcut(event, item.keys))
      if (!candidates.length) return
      const dialog = dialogOpen()
      const binding = candidates.find(item => (!dialog || item.inDialog) && (!item.when || item.when(event)))
      if (!binding || (!binding.inTerminal && inTerminal(event.target))) return
      event.preventDefault(); event.stopPropagation()
      binding.run()
    }
    window.addEventListener('keydown', handle, true)
    return () => window.removeEventListener('keydown', handle, true)
  }, [active])
}

/** The shortcut list dialog, opened with Ctrl+/ or from the top bar. */
export const useShortcutHelp = create<{ open: boolean; setOpen: (open: boolean) => void }>(set => ({
  open: false,
  setOpen: open => set({ open }),
}))
