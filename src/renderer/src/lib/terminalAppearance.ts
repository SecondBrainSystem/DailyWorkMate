import type { ITheme, Terminal } from '@xterm/xterm'

// Scheme values are from t8y2/motty (Apache-2.0): internal/workbench/scheme.go, which takes them from
// iTerm2-Color-Schemes (MIT, Mark Badolato) and the schemes' own projects. See NOTICE.

export interface TerminalScheme { id: string; name: string; light: boolean; theme: ITheme }
const ANSI = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'] as const
const channel = (color: string, at: number) => parseInt(color.slice(at, at + 2), 16)
function scheme(id: string, name: string, background: string, foreground: string, cursor: string, ansi: string): TerminalScheme {
  const light = (0.2126 * channel(background, 0) + 0.7152 * channel(background, 2) + 0.0722 * channel(background, 4)) / 255 > 0.5
  return { id, name, light, theme: { background: '#' + background, foreground: '#' + foreground, cursor: '#' + cursor, cursorAccent: '#' + background, selectionBackground: light ? '#8aa4d64d' : '#8f9bd14d',
    ...Object.fromEntries(ansi.split(' ').map((color, index) => [ANSI[index], '#' + color])) } }
}
/** The app's own look; its sixteen colours are xterm's. */
export const DEFAULT_THEME: ITheme = { background: '#16181d', foreground: '#e4e4e7', cursor: '#e4e4e7', selectionBackground: '#675174' }
export const TERMINAL_SCHEMES: readonly TerminalScheme[] = [
  { id: 'default', name: 'DailyWorkMate', light: false, theme: DEFAULT_THEME },
  scheme('windows-terminal', 'Windows Terminal', '0c0c0c', 'cccccc', 'ffffff', '0c0c0c c50f1f 13a10e c19c00 0037da 881798 3a96dd cccccc 767676 e74856 16c60c f9f1a5 3b78ff b4009e 61d6d6 f2f2f2'),
  scheme('dracula', 'Dracula', '282a36', 'f8f8f2', 'f8f8f2', '3b3d4d ff5555 50fa7b f1fa8c bd93f9 ff79c6 8be9fd f8f8f2 6272a4 ff6e6e 69ff94 ffffa5 d6acff ff92df a4ffff ffffff'),
  scheme('nord', 'Nord', '2e3440', 'd8dee9', 'd8dee9', '3b4252 bf616a a3be8c ebcb8b 81a1c1 b48ead 88c0d0 e5e9f0 4c566a d07a82 b1cc9a f0d8a0 92b0ce c29dbd 8fbcbb eceff4'),
  scheme('one-dark', 'One Dark', '282c34', 'abb2bf', '528bff', '3f4451 e06c75 98c379 e5c07b 61afef c678dd 56b6c2 abb2bf 5c6370 f07e87 a9d48a f0cf8d 74bdf5 d68aea 68c5d0 ffffff'),
  scheme('tokyo-night', 'Tokyo Night', '1a1b26', 'c0caf5', 'c0caf5', '32344a f7768e 9ece6a e0af68 7aa2f7 bb9af7 7dcfff a9b1d6 414868 ff899d b0e07c f0bd7a 8db3ff caabff 8fdbff c0caf5'),
  scheme('gruvbox-dark', 'Gruvbox Dark', '282828', 'ebdbb2', 'ebdbb2', '3c3836 cc241d 98971a d79921 458588 b16286 689d6a a89984 928374 fb4934 b8bb26 fabd2f 83a598 d3869b 8ec07c ebdbb2'),
  scheme('monokai', 'Monokai', '272822', 'f8f8f2', 'f8f8f0', '3e3d32 f92672 a6e22e f4bf75 66d9ef ae81ff a1efe4 f8f8f2 75715e ff4d8d b8ee4f ffd08c 80e3f5 c09dff b8f6ee ffffff'),
  scheme('solarized-dark', 'Solarized Dark', '002b36', '839496', '93a1a1', '073642 dc322f 859900 b58900 268bd2 d33682 2aa198 eee8d5 586e75 ec5f5c a3b600 d9a400 4aa3e8 e0509a 3cc0b5 fdf6e3'),
  scheme('solarized-light', 'Solarized Light', 'fdf6e3', '657b83', '586e75', '073642 dc322f 859900 b58900 268bd2 d33682 2aa198 eee8d5 586e75 cb4b16 6b8100 9a7300 1f77b8 b02a6e 1f8a82 93a1a1'),
  scheme('github-light', 'GitHub Light', 'ffffff', '24292f', '0969da', '24292f cf222e 116329 4d2d00 0969da 8250df 1b7c83 6e7781 57606a a40e26 1a7f37 633c01 218bff a475f9 3192aa 8c959f'),
  scheme('one-light', 'One Light', 'fafafa', '383a42', '526fff', '383a42 e45649 50a14f c18401 4078f2 a626a4 0184bc a0a1a7 696c77 e45649 50a14f 986801 4078f2 a626a4 0184bc 565861'),
]

export interface TerminalAppearance {
  scheme: string; fontSize: number; fontFamily: string; lineHeight: number
  cursorStyle: 'bar' | 'block' | 'underline'; cursorBlink: boolean
  /** Ask before pasting several lines into a program that would run each of them at once. */
  confirmPaste: boolean
  copyOnSelect: boolean
  /** Draw with WebGL: faster for heavy output, unavailable on some graphics drivers. */
  gpu: boolean
  /** Mark errors, warnings and addresses in output that has no colours of its own. */
  highlight: boolean
}
export const DEFAULT_FONT = 'Consolas, "Cascadia Mono", Menlo, monospace'
export const FONT_SIZE = { min: 8, max: 32, default: 14 }
export const DEFAULT_APPEARANCE: TerminalAppearance = { scheme: 'default', fontSize: FONT_SIZE.default, fontFamily: '', lineHeight: 1.15, cursorStyle: 'bar', cursorBlink: true, confirmPaste: true, copyOnSelect: false, gpu: false, highlight: false }
const KEY = 'dailyworkmate.terminal.appearance', EVENT = 'dailyworkmate:terminal-appearance'

/** Saved settings may come from another version or be edited by hand: anything unusable falls back to the default. */
export function normalizeAppearance(value: unknown): TerminalAppearance {
  const saved = value && typeof value === 'object' ? value as Partial<TerminalAppearance> : {}
  const number = (input: unknown, min: number, max: number, fallback: number) => typeof input === 'number' && Number.isFinite(input) ? Math.min(max, Math.max(min, input)) : fallback
  const flag = (name: 'cursorBlink' | 'confirmPaste' | 'copyOnSelect' | 'gpu' | 'highlight') => typeof saved[name] === 'boolean' ? saved[name]! : DEFAULT_APPEARANCE[name]
  return {
    scheme: TERMINAL_SCHEMES.some(item => item.id === saved.scheme) ? saved.scheme! : 'default',
    fontSize: Math.round(number(saved.fontSize, FONT_SIZE.min, FONT_SIZE.max, FONT_SIZE.default)),
    fontFamily: typeof saved.fontFamily === 'string' ? saved.fontFamily.replace(/[;{}\n\r]/g, '').slice(0, 200) : '',
    lineHeight: number(saved.lineHeight, 1, 2, DEFAULT_APPEARANCE.lineHeight),
    cursorStyle: saved.cursorStyle === 'block' || saved.cursorStyle === 'underline' ? saved.cursorStyle : 'bar',
    cursorBlink: flag('cursorBlink'), confirmPaste: flag('confirmPaste'), copyOnSelect: flag('copyOnSelect'), gpu: flag('gpu'), highlight: flag('highlight'),
  }
}
export function readAppearance(): TerminalAppearance {
  try { return normalizeAppearance(JSON.parse(globalThis.localStorage?.getItem(KEY) || '{}')) } catch { return DEFAULT_APPEARANCE }
}
export function saveAppearance(change: Partial<TerminalAppearance>): TerminalAppearance {
  const next = normalizeAppearance({ ...readAppearance(), ...change })
  try { localStorage.setItem(KEY, JSON.stringify(next)) } catch (error) { console.warn('[Terminal] The appearance applies to this session only:', error) }
  window.dispatchEvent(new CustomEvent(EVENT, { detail: next }))
  return next
}
/** Calls `apply` after every change made in this window or another one. */
export function onAppearance(apply: (appearance: TerminalAppearance) => void): () => void {
  const local = (event: Event) => apply(normalizeAppearance((event as CustomEvent).detail))
  const storage = (event: StorageEvent) => { if (event.key === KEY) apply(readAppearance()) }
  window.addEventListener(EVENT, local); window.addEventListener('storage', storage)
  return () => { window.removeEventListener(EVENT, local); window.removeEventListener('storage', storage) }
}
/** The panel around the terminal follows a chosen scheme; the default one is the stylesheet's. */
export function schemeVariables(id: string): Record<string, string> {
  const scheme = TERMINAL_SCHEMES.find(item => item.id === id)
  if (!scheme || scheme.id === 'default') return {}
  const { background, foreground } = scheme.theme, mix = (part: number) => `color-mix(in srgb, ${foreground} ${part}%, ${background})`
  return { '--terminal-bg': background!, '--terminal-fg': foreground!, '--terminal-strong': foreground!, '--terminal-soft': mix(88), '--terminal-muted': mix(72), '--terminal-dim': mix(50),
    '--terminal-border': mix(16), '--terminal-hover': mix(12), '--terminal-raised': mix(7), '--terminal-scrollbar': mix(26),
    ...(scheme.light ? { '--terminal-accent': '#b0387a', '--terminal-ok': '#2f8f5b', '--terminal-ok-text': '#25734a', '--terminal-warn': '#a86a00', '--terminal-danger': '#c0303f', '--terminal-busy': '#c45a2b' } : {}) }
}
export const schemeTheme = (id: string): ITheme => ({ ...(TERMINAL_SCHEMES.find(item => item.id === id) || TERMINAL_SCHEMES[0]).theme })
/** A chosen font comes first; missing glyphs still come from the defaults. */
export const fontStack = (family: string) => family.trim() ? family.trim() + ', ' + DEFAULT_FONT : DEFAULT_FONT
export function appearanceOptions(appearance = readAppearance()) {
  return { theme: schemeTheme(appearance.scheme), fontSize: appearance.fontSize, fontFamily: fontStack(appearance.fontFamily), lineHeight: appearance.lineHeight,
    cursorBlink: appearance.cursorBlink, cursorStyle: appearance.cursorStyle, cursorInactiveStyle: appearance.cursorStyle, cursorWidth: 1 }
}
/** Keeps a live terminal in step with the settings. `resized` runs when the cell size may have changed. */
export function followAppearance(terminal: Terminal, resized: () => void, keep: { cursor?: boolean } = {}): () => void {
  return onAppearance(appearance => {
    const { cursorBlink, cursorStyle, cursorInactiveStyle, cursorWidth, ...look } = appearanceOptions(appearance)
    Object.assign(terminal.options, look, keep.cursor ? {} : { cursorBlink, cursorStyle, cursorInactiveStyle, cursorWidth })
    resized()
  })
}
/** Ctrl+wheel changes the font size of every terminal, like in browsers and editors. */
export function enableWheelZoom(host: HTMLElement): () => void {
  let rest = 0
  const wheel = (event: WheelEvent) => {
    if (!event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || !event.deltaY) return
    event.preventDefault(); event.stopPropagation()
    // Trackpads report many small steps; one wheel notch is about 100.
    rest += event.deltaMode === 0 ? event.deltaY : event.deltaY * 40
    if (Math.abs(rest) < 50) return
    const step = rest < 0 ? 1 : -1
    rest = 0
    const { fontSize } = readAppearance()
    if (fontSize + step >= FONT_SIZE.min && fontSize + step <= FONT_SIZE.max) saveAppearance({ fontSize: fontSize + step })
  }
  host.addEventListener('wheel', wheel, { capture: true, passive: false })
  return () => host.removeEventListener('wheel', wheel, { capture: true })
}
