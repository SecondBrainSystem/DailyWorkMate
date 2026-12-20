import type { IMarker, Terminal } from '@xterm/xterm'
import { isUserInput } from './terminalActivity.ts'

// What is recorded, and above all what is not, follows t8y2/motty (Apache-2.0): internal/cmdhistory.
// A line is kept only when the screen shows it was echoed at a shell prompt, so a password typed at a
// prompt that does not echo leaves nothing to record. When in doubt a command is dropped.

export interface HistoryEntry { command: string; /** `local`, or the saved server's ID. */ place: string; count: number; usedAt: number }
const KEY = 'dailyworkmate.terminal.history', OFF = 'dailyworkmate.terminal.historyOff', EVENT = 'dailyworkmate:terminal-history'
const MAX_ENTRIES = 1000, MAX_COMMAND = 2000
const promptWords = /password|passphrase|passcode|passwd|\bpass\b|\bpin\b|verification code|security code|auth(?:entication)? code|\botp\b|\bmfa\b|\b2fa\b|token|secret|credential|api key|\[sudo\]|密码|口令|验证码|动态码|安全码|令牌|密钥|密碼|驗證碼|動態碼|安全碼|權杖|金鑰|密鑰/i
const secretText = new RegExp([
  // `auth=` and `auth_x=`, but not `author=` or `authority=`.
  String.raw`(?:password|passwd|token|secret|api[_-]?key|access[_-]?key|private[_-]?key|authorization)\w*\s*=`, String.raw`auth(?:(?:[_-]|\d)\w*)?\s*=`,
  String.raw`--(?:password|passwd|pass|token|secret|api[_-]?key)(?:[= ]|$)`,
  String.raw`\bauthorization\s*:`, String.raw`\bbearer\s+\S`, 'aws_secret', '-----begin', String.raw`://[^\s/:@]+:[^\s/@]+@`, String.raw`\bsshpass\b`,
  // `mysql -pSecret`: the attached form is always a password.
  String.raw`\b(?:mysql|mysqldump|mariadb)\b.*\s-p\S`,
].join('|'), 'i')
/** `authKey=`: the capital letter is what tells it from `author=`. */
const camelSecret = /[Aa]uth[A-Z]\w*\s*=/

/** The command as it may be stored, or undefined when it must not be recorded. */
export function cleanCommand(line: string, prompt = ''): string | undefined {
  // A leading space asks for no trace, like HISTCONTROL=ignorespace.
  if (!line || /^\s/.test(line) || promptWords.test(prompt)) return undefined
  const command = line.trimEnd()
  if (!command || command.length > MAX_COMMAND || /[\u0000-\u001f\u007f\ufffd]/.test(command) || secretText.test(command) || camelSecret.test(command)) return undefined
  return command
}
export function readHistory(): HistoryEntry[] {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || '[]') as HistoryEntry[]
    return Array.isArray(saved) ? saved.filter(item => item && typeof item.command === 'string' && typeof item.place === 'string' && Number.isFinite(item.count) && Number.isFinite(item.usedAt)) : []
  } catch { return [] }
}
function writeHistory(entries: HistoryEntry[]) {
  try { localStorage.setItem(KEY, JSON.stringify(entries)) } catch (error) { console.warn('[Terminal] Command history was not saved:', error) }
  window.dispatchEvent(new CustomEvent(EVENT))
}
export function addToHistory(entries: readonly HistoryEntry[], command: string, place: string, now: number): HistoryEntry[] {
  const previous = entries.find(item => item.command === command && item.place === place)
  return [{ command, place, count: (previous?.count || 0) + 1, usedAt: now }, ...entries.filter(item => item !== previous)].slice(0, MAX_ENTRIES)
}
export const historyEnabled = () => { try { return localStorage.getItem(OFF) !== '1' } catch { return false } }
export function setHistoryEnabled(enabled: boolean) { try { if (enabled) localStorage.removeItem(OFF); else localStorage.setItem(OFF, '1') } catch { /* stays as it was */ } window.dispatchEvent(new CustomEvent(EVENT)) }
export const recordCommand = (command: string, place: string) => { if (historyEnabled()) writeHistory(addToHistory(readHistory(), command, place, Date.now())) }
export const forgetCommand = (entry: HistoryEntry) => writeHistory(readHistory().filter(item => item.command !== entry.command || item.place !== entry.place))
export const clearHistory = (place?: string) => writeHistory(place === undefined ? [] : readHistory().filter(item => item.place !== place))
export function onHistory(apply: () => void): () => void {
  const storage = (event: StorageEvent) => { if (event.key === KEY || event.key === OFF) apply() }
  window.addEventListener(EVENT, apply); window.addEventListener('storage', storage)
  return () => { window.removeEventListener(EVENT, apply); window.removeEventListener('storage', storage) }
}
/** Best matches for what is typed so far: commands that start with it, then those that contain it, recent first. */
export function searchHistory(entries: readonly HistoryEntry[], query: string, place?: string): HistoryEntry[] {
  const text = query.trim().toLowerCase()
  const found = entries.filter(item => (place === undefined || item.place === place) && item.command.toLowerCase().includes(text))
  const rank = (item: HistoryEntry) => text && item.command.toLowerCase().startsWith(text) ? 0 : 1
  return [...found].sort((a, b) => rank(a) - rank(b) || b.usedAt - a.usedAt)
}

/** Prompts of the second and later lines of one command; only complete single lines are recorded. */
const CONTINUATION = /^(?:>{1,2}|\.{3}|[\w -]*>)\s*$/
/**
 * Watches one terminal. Call `prompt` when its shell shows a prompt and `input` with everything the user types.
 * The screen can lag behind the keyboard, so a command is read once its line was left, not when Enter is pressed.
 */
export function watchCommands(terminal: Terminal, record: (command: string) => void) {
  const buffer = () => terminal.buffer.normal
  let atPrompt = false
  let start: { marker: IMarker; column: number } | undefined
  /** What was visible before the cursor when Enter was pressed: the finished line must begin with it. */
  let submitted: string | undefined
  const forget = () => { start?.marker.dispose(); start = undefined; submitted = undefined }
  const line = (untilCursor: boolean): { command: string; before: string; last: number } | undefined => {
    if (!start || start.marker.isDisposed || start.marker.line < 0) return undefined
    const screen = buffer(), first = start.marker.line, cursor = screen.baseY + screen.cursorY
    if (untilCursor && cursor < first) return undefined
    let command = '', row = first
    for (; row - first < 40; row++) {
      const current = screen.getLine(row)
      if (!current || (row > first && !current.isWrapped) || (untilCursor && row > cursor)) break
      command += current.translateToString(false, row === first ? start.column : 0, untilCursor && row === cursor ? screen.cursorX : undefined)
    }
    return { command, before: screen.getLine(first)?.translateToString(true, 0, start.column) || '', last: row - 1 }
  }
  const finish = () => {
    if (submitted === undefined) return
    const read = line(false), next = read && buffer().getLine(read.last + 1)?.translateToString(true)
    // Not left yet: the shell has not handled Enter.
    if (read && buffer().baseY + buffer().cursorY <= read.last) return
    const visible = submitted.trimEnd()
    forget()
    if (!read || !read.command.startsWith(visible) || (next && CONTINUATION.test(next))) return
    // A prompt on the right (zsh, starship) stays on the line, far behind the command.
    const command = cleanCommand(read.command.replace(/\s{8,}\S.*$/, ''), read.before)
    if (command) record(command)
  }
  const parsed = terminal.onWriteParsed(finish)
  return {
    prompt: () => { finish(); forget(); atPrompt = true },
    input: (data: string) => {
      if (!atPrompt || !isUserInput(data)) return
      // Ctrl+C and Ctrl+D leave the line; the next prompt starts over.
      if (data === '\x03' || data === '\x04') { atPrompt = false; forget(); return }
      const enter = data.search(/[\r\n]/)
      if (!start && terminal.buffer.active.type === 'normal') { const marker = terminal.registerMarker(0); if (marker) start = { marker, column: buffer().cursorX } }
      if (enter < 0) return
      atPrompt = false
      // Several lines at once, e.g. a paste: no single command to keep.
      if (/[\r\n]./s.test(data)) { forget(); return }
      submitted = line(true)?.command ?? ''
    },
    dispose: () => { parsed.dispose(); forget() },
  }
}
