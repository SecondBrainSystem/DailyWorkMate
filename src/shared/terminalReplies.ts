/**
 * Answers to the queries of programs in Work and task terminals. Codex and Claude Code ask the terminal for the cursor
 * position, its kind (device attributes), modes and colours, and wait only briefly. A view answers only after the
 * output reached it: a poll later, or, for a task terminal, when the user first switches to it and the whole output is
 * replayed, so every query in it is answered again. Those late answers were typed into the program's input as text
 * (`]10;rgb:e4e4/e4e4/e7e7\]11;…`), and their Esc interrupted Codex's turn. The main process answers at once instead
 * (its headless copy of the screen, see mirror.ts, and the colours here), and the views' answers are dropped.
 */
export interface TerminalColors { foreground: string; background: string }
/** The application's own terminal colours (see terminalAppearance.ts). */
export const DEFAULT_TERMINAL_COLORS: TerminalColors = { foreground: '#e4e4e7', background: '#16181d' }

const HEX = /^#[0-9a-f]{6}$/i
export function readTerminalColors(value: unknown): TerminalColors | undefined {
  const item = value as TerminalColors | null
  return item && typeof item === 'object' && HEX.test(String(item.foreground)) && HEX.test(String(item.background)) ? { foreground: item.foreground, background: item.background } : undefined
}
/** xterm's form: each channel as four hex digits. */
const rgb = (hex: string) => 'rgb:' + [1, 3, 5].map(at => hex.slice(at, at + 2).toLowerCase().repeat(2)).join('/')
const QUERY = /\x1b\](1[01]);\?(\x07|\x1b\\)/g
/** The longest query, so one split across two chunks is still found. */
const CARRY = 8

/** Answers the colour queries in a program's output, each once, also when a query is split across chunks. */
export class ColorQueryAnswerer {
  private tail = ''
  private readonly colors: TerminalColors
  constructor(colors: TerminalColors) { this.colors = colors }
  /** The replies to write to the program for this chunk of its output ('' for none). */
  replies(chunk: string): string {
    const text = this.tail + chunk
    let replies = ''
    for (const match of text.matchAll(QUERY)) {
      // A query that ended in the previous chunk was answered then.
      if (match.index! + match[0].length <= this.tail.length) continue
      replies += '\x1b]' + match[1] + ';' + rgb(match[1] === '10' ? this.colors.foreground : this.colors.background) + match[2]
    }
    this.tail = text.slice(-CARRY)
    return replies
  }
}
/**
 * What a terminal sends on its own in answer to a query: cursor position, device attributes, status, mode and window
 * reports, kitty keyboard flags, OSC and DCS replies. Keys never produce these, apart from a cursor position report,
 * which looks like Shift+F3 and is therefore dropped only when nothing else came with it. Focus in and out stay.
 */
const REPLIES = /\x1b\[\?[\d;]*c|\x1b\[>[\d;]*c|\x1b\[\d*n|\x1b\[\??[\d;]+\$y|\x1b\[\?\d*u|\x1b\[[\d;]*t|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\/g
const POSITIONS = /^(?:\x1b\[\d+;\d+R)+$/
/** Input from a view without its answers to queries, which the main process gave already. */
export function withoutTerminalReplies(data: string): string {
  const rest = data.replace(REPLIES, '')
  return POSITIONS.test(rest) ? '' : rest
}
