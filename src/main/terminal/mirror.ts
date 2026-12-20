import * as headless from '@xterm/headless'
import type { IMarker, Terminal as HeadlessTerminal } from '@xterm/headless'
import { liveScreen, trackActivity, type ActivityState, type ActivityTracker } from '../../shared/terminalActivity.ts'
import { screenWaitingFor, type WaitingFor } from '../../shared/agentScreenRules.ts'
import type { TerminalCommandRecord, TerminalLiveInfo, TerminalProgram, TerminalReadMode, TerminalReadResult } from '../../shared/terminalBrain'
import { lastContentLine, logicalLines } from './bufferText.ts'
import { screenTail } from '../../shared/agentBoard.ts'

// The package is CommonJS (it marks itself __esModule): bundled CJS sees `Terminal` on the namespace, Node ESM
// may only expose it on `default`.
const namespace = headless as unknown as { Terminal?: typeof HeadlessTerminal; default?: { Terminal?: typeof HeadlessTerminal } }
const Terminal = (namespace.Terminal ?? namespace.default?.Terminal)!
if (!Terminal) throw new Error('@xterm/headless did not load')

export interface MirrorOptions {
  cols: number; rows: number
  /** Shell panes mark prompts (OSC 133 A / OSC 7); Work tabs run one agent directly. */
  shellPrompts: boolean
  /** Known for Work tabs; detected for shell panes. */
  program?: TerminalProgram
  scrollback?: number
  onChange?: (info: TerminalLiveInfo, previous: TerminalLiveInfo) => void
  /**
   * The copy's answers to the program's queries (cursor position, device attributes, modes): for terminals whose views
   * answer too late, the main process sends these to the program instead (see shared/terminalReplies.ts).
   */
  onReply?: (data: string) => void
  now?: () => number
}
export interface MirrorReadOptions { mode: TerminalReadMode; lines: number; maxChars: number; markerKey?: string }

const CLAUDE_TITLE = /claude/i
const CLAUDE_GLYPH = /^[◐◑◒◓✳]/
const SCAN_DELAY = 250

/**
 * A headless copy of one terminal. It renders the same output the user sees, tracks activity with the same rules as
 * the visible panes, recognises the program running there and serves plain-text reads to the terminal supervisor.
 * It never answers terminal queries; only the visible xterm talks back to the program.
 */
export class TerminalMirror {
  private readonly terminal: HeadlessTerminal
  private readonly tracker: ActivityTracker
  private readonly now: () => number
  private activity: ActivityState = 'idle'
  private activityAt: number
  private title = ''
  private program: TerminalProgram
  private codexSeen = false
  /** The title was set after the last prompt; an old agent title left by an exited program says nothing. */
  private titleFresh = false
  private blocked: WaitingFor | undefined
  private waitingFor: WaitingFor | undefined
  private atPrompt = false
  private promptPrefix: string | undefined
  private lastCommand: TerminalCommandRecord | undefined
  private pendingCommand: string | undefined
  private lastOutputAt = 0
  private lastUserInputAt = 0
  private written: Promise<void> = Promise.resolve()
  private scanTimer: ReturnType<typeof setTimeout> | undefined
  private markers = new Map<string, IMarker>()
  private last: TerminalLiveInfo
  private disposed = false
  private readonly options: MirrorOptions
  constructor(options: MirrorOptions) {
    this.options = options
    this.now = options.now || Date.now
    this.activityAt = this.now()
    this.program = options.program || 'shell'
    this.terminal = new Terminal({ cols: options.cols, rows: options.rows, scrollback: options.scrollback ?? 3000, allowProposedApi: true })
    this.tracker = trackActivity(this.terminal, { shellPrompts: options.shellPrompts, onChange: state => { this.activity = state; this.activityAt = this.now(); this.changed() } })
    const parser = this.terminal.parser
    parser.registerOscHandler(133, payload => { if (payload === 'A' || payload.startsWith('A;')) this.prompted(); return false })
    // Every shell prompt also emits OSC 133 A, which marks the prompt; OSC 7 is only a directory update.
    parser.registerOscHandler(7, () => { this.tracker.directory(); return false })
    parser.registerOscHandler(7501, payload => { this.agentReport(payload); return false })
    const reply = options.onReply
    if (reply) this.terminal.onData(data => { if (!this.disposed) reply(data) })
    this.terminal.onTitleChange(title => { this.title = title; this.titleFresh = true; this.detect(); this.changed() })
    this.terminal.buffer.onBufferChange(() => { this.detect(); this.changed() })
    this.last = this.info()
  }

  /** Feed program output; resolves once it has been parsed. */
  write(data: string): Promise<void> {
    if (this.disposed || !data) return this.written
    this.lastOutputAt = this.now()
    this.written = new Promise<void>(resolve => this.terminal.write(data, () => {
      if (!this.disposed) { this.tracker.output(); this.scheduleScan() }
      resolve()
    }))
    return this.written
  }
  /** Everything written so far has been parsed. */
  flushed(): Promise<void> { return this.written }

  /** Data sent to the program: keystrokes from the user or text the supervisor typed. */
  input(data: string, source: 'user' | 'brain', command?: string) {
    if (this.disposed) return
    if (source === 'user') this.lastUserInputAt = this.now()
    this.tracker.input(data)
    if (this.options.shellPrompts && this.atPrompt) {
      if (this.promptPrefix === undefined) this.promptPrefix = this.cursorLine().slice(0, this.terminal.buffer.active.cursorX)
      if (data.includes('\r')) {
        // Text that arrives together with Enter is not on the screen yet.
        const unseen = data.slice(0, data.indexOf('\r')).replace(/\x1b\[20[01]~/g, '')
        const typed = command ?? this.pendingCommand ?? this.cursorLine().slice(this.promptPrefix.length) + (/[\x00-\x1f\x7f]/.test(unseen) ? '' : unseen)
        const text = typed.trim().slice(0, 500)
        this.atPrompt = false; this.promptPrefix = undefined; this.pendingCommand = undefined
        if (text) this.lastCommand = { text, startedAt: this.now(), source }
        this.changed()
      } else if (command !== undefined) this.pendingCommand = command
    }
  }
  resize(cols: number, rows: number) { if (!this.disposed && (cols !== this.terminal.cols || rows !== this.terminal.rows)) this.terminal.resize(cols, rows) }
  /** The process exited. */
  ended() {
    if (this.disposed) return
    this.tracker.ended()
    this.atPrompt = false
    if (this.lastCommand && !this.lastCommand.endedAt) this.lastCommand = { ...this.lastCommand, endedAt: this.now() }
    this.changed()
  }

  info(): TerminalLiveInfo {
    const buffer = this.terminal.buffer.active
    const end = lastContentLine(buffer)
    // The whole screen: Codex leaves blank rows between its last reply and the input box at the bottom.
    const tail = end < 0 ? [] : screenTail(logicalLines(buffer, Math.max(0, end - Math.max(12, this.terminal.rows)), end), 3).map(line => line.trimEnd().slice(0, 240))
    const waiting = this.waitingFor && this.activity !== 'working' ? this.waitingFor : undefined
    return {
      activity: waiting ? 'waiting' : this.activity, activityAt: this.activityAt, program: this.program, title: this.title,
      altScreen: buffer.type === 'alternate', bracketedPaste: this.terminal.modes.bracketedPasteMode,
      applicationCursor: this.terminal.modes.applicationCursorKeysMode, atPrompt: this.atPrompt,
      ...(waiting ? { waitingFor: waiting } : {}), ...(this.lastCommand ? { lastCommand: { ...this.lastCommand } } : {}),
      lastOutputAt: this.lastOutputAt, lastUserInputAt: this.lastUserInputAt, tail,
    }
  }

  /** The visible rows, without trailing empty rows. */
  screen(): string { return liveScreen(this.terminal).replace(/\s+$/, '') }

  read(options: MirrorReadOptions): TerminalReadResult {
    const buffer = this.terminal.buffer.active
    const end = lastContentLine(buffer)
    let lines: string[]
    let dropped = false
    if (options.mode === 'screen' || buffer.type === 'alternate') lines = this.screen().split('\n')
    else if (end < 0) lines = []
    else {
      let start = Math.max(0, end - options.lines + 1)
      if (options.mode === 'new' && options.markerKey) {
        const marker = this.markers.get(options.markerKey)
        if (marker && !marker.isDisposed && marker.line >= 0) start = Math.max(start, Math.min(marker.line, end))
        else if (marker) dropped = true
      }
      lines = logicalLines(buffer, start, end)
    }
    if (options.markerKey && buffer.type === 'normal') this.mark(options.markerKey, end < 0 ? buffer.baseY + buffer.cursorY : end)
    lines = collapseBlank(lines).slice(-options.lines)
    let text = lines.join('\n')
    const truncated = text.length > options.maxChars
    if (truncated) text = text.slice(-options.maxChars)
    return { text, lines: lines.length, truncated, dropped }
  }
  /** Forget read positions of a grant (all keys starting with `prefix`). */
  dropMarkers(prefix: string) {
    for (const [key, marker] of this.markers) if (key.startsWith(prefix)) { marker.dispose(); this.markers.delete(key) }
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    clearTimeout(this.scanTimer)
    for (const marker of this.markers.values()) marker.dispose()
    this.markers.clear()
    this.tracker.dispose()
    this.terminal.dispose()
  }

  private mark(key: string, line: number) {
    const buffer = this.terminal.buffer.active
    this.markers.get(key)?.dispose()
    const marker = this.terminal.registerMarker(line - (buffer.baseY + buffer.cursorY))
    if (marker) this.markers.set(key, marker)
    else this.markers.delete(key)
  }
  private cursorLine(): string {
    const buffer = this.terminal.buffer.active
    return buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true) ?? ''
  }
  private prompted() {
    this.tracker.prompt()
    this.atPrompt = true; this.promptPrefix = undefined; this.pendingCommand = undefined
    this.codexSeen = false; this.titleFresh = false; this.blocked = undefined; this.waitingFor = undefined
    if (this.lastCommand && !this.lastCommand.endedAt) this.lastCommand = { ...this.lastCommand, endedAt: this.now() }
    this.detect(); this.changed()
  }
  private agentReport(payload: string) {
    const fields = new Map(payload.split(':').map(field => field.split('=') as [string, string]))
    if (fields.get('app') === 'codex') this.codexSeen = true
    const state = fields.get('state')
    this.blocked = state === 'blocked' && this.codexSeen ? (fields.get('kind') === 'question' ? 'question' : fields.get('kind') === 'auth' ? 'password' : 'approval') : undefined
    if (this.blocked) this.waitingFor = this.blocked
    else if (state) this.waitingFor = undefined
    this.detect(); this.changed()
  }
  /** Shell panes: which program runs there now. Work tabs keep their known program. */
  private detect() {
    if (this.options.program) return
    if (this.atPrompt) { this.program = 'shell'; return }
    const screen = this.screen()
    if (this.codexSeen || /^\s*›(?:\s|$)/m.test(screen)) this.program = 'codex'
    else if (this.titleFresh && (CLAUDE_TITLE.test(this.title) || CLAUDE_GLYPH.test(this.title.trimStart()))) this.program = 'claude'
    else if (this.titleFresh && /^OC \|/.test(this.title)) this.program = 'opencode'
    else if (this.terminal.buffer.active.type === 'alternate') this.program = 'interactive'
    else this.program = 'shell'
  }
  private scheduleScan() {
    if (this.scanTimer) return
    this.scanTimer = setTimeout(() => {
      this.scanTimer = undefined
      if (this.disposed) return
      this.detect()
      this.waitingFor = this.blocked ?? screenWaitingFor(this.screen(), this.program)
      this.changed()
    }, SCAN_DELAY)
  }
  private changed() {
    if (this.disposed || !this.options.onChange) return
    const next = this.info()
    const previous = this.last
    if (previous.activity === next.activity && previous.program === next.program && previous.waitingFor === next.waitingFor
      && previous.title === next.title && previous.atPrompt === next.atPrompt && previous.lastCommand?.text === next.lastCommand?.text
      && previous.lastCommand?.endedAt === next.lastCommand?.endedAt) return
    this.last = next
    this.options.onChange(next, previous)
  }
}

function collapseBlank(lines: string[]): string[] {
  const result: string[] = []
  let blank = 0
  for (const line of lines) {
    blank = line.trim() ? 0 : blank + 1
    if (blank <= 1) result.push(line.trimEnd())
  }
  while (result.length && !result[0].trim()) result.shift()
  while (result.length && !result[result.length - 1].trim()) result.pop()
  return result
}
