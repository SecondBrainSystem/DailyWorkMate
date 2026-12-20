import path from 'node:path'
import os from 'node:os'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, writeFile, rename, realpath, stat, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { DEFAULT_TERMINAL_PREFERENCES, MAX_CLOSED_TERMINALS, SCREEN_CHARS, SCREEN_LINES, validateTerminalCreate, validateTerminalPreferences, terminalId } from '../../shared/terminal'
import type { ClosedTerminal, TerminalCreateInput, TerminalSession, TerminalPreferences, TerminalOutput, TerminalState, ShellKind } from '../../shared/terminal'
import type { WorkspaceGrant, WorkspaceGroup } from '../../shared/companion'
import type { ProxyConnection } from '../companion/opencodeConfig'
import type { ModelConnection } from '../../shared/modelConnection'
import { closeAllTerminalProcesses, closeTerminalProcess, closeTerminalProcesses, terminalSpawner, type TerminalProcess } from '../companion/terminalProcess'
import { appendOutput, emptyOutput, readOutput, type OutputBuffer } from './outputBuffer'
import { findPowerShell } from './shells'
import { TerminalMirror } from './mirror'
import { READ_CHARS_MAX, READ_LINES_MAX, type TerminalReadMode, type TerminalReadResult, type TerminalLiveInfo } from '../../shared/terminalBrain'
import { MAX_PANES, normalizeTabs, panesOf, removePane, siblingPane, splitPane, tabOf, validateLayout, type TerminalTab } from '../../shared/terminalTabs'
import { SCREEN_TO_SCROLLBACK } from '../../shared/terminalRestore.ts'

export interface TerminalContext {
  workspaces: WorkspaceGrant[]; groups: WorkspaceGroup[]; persona: string; executable: string
  /** Accepted from older callers and ignored: OpenCode runs in Work tabs owned by the main process, never in this host. */
  proxy?: ProxyConnection
  modelConnections?: Record<string, ModelConnection>
  modelConnectionErrors?: Record<string, string>
}
/** The last lines of a terminal as plain text; `command` was still running when they were kept. */
interface Screen { text: string; savedAt: number; command?: string }
/**
 * `restored`: lines from before (the last exit, or a reopened closed terminal); `banner` is set until they are shown
 * at the top of the terminal's output when its shell starts.
 */
interface Live { session: TerminalSession; output: OutputBuffer; resume: boolean; pty?: TerminalProcess; cwdPending?: string; mirror?: TerminalMirror; restored?: Screen; banner?: boolean }
/** Pushed to attached clients over their lease (see entry.ts). */
export type TerminalHostEvent = { type: 'info'; id: string; info: TerminalLiveInfo } | { type: 'input'; id: string; at: number } | { type: 'sessions' }
export interface TerminalInspectOptions { mode: TerminalReadMode; lines: number; maxChars?: number; markerKey?: string }
// `tabs` is optional: files from before split panes load as one pane per tab.
interface Saved { version: 1; preferences: TerminalPreferences; activeId: string; sessions: Array<{ session: TerminalSession; output: string; resume: boolean }>; tabs?: TerminalTab[] }
const LIMIT = 1024 * 1024
interface SavedScreens { version: 1; screens: Array<Screen & { id: string }> }
/** Written once on exit, read and removed on the next start: 16 terminals of SCREEN_CHARS each, with room for JSON escaping. */
const SCREENS_LIMIT = 16 * SCREEN_CHARS * 6 + 4096
// Saved text is replayed into the terminal: control characters (escape sequences included) never survive.
const plainText = (value: string) => value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
const oneLine = (value: string) => plainText(value).replace(/\s+/g, ' ').trim().slice(0, 500)
/** The last SCREEN_LINES lines, within SCREEN_CHARS characters, starting at a line. */
function clip(text: string): string {
  let lines = text.replace(/\s+$/, '').split('\n').slice(-SCREEN_LINES)
  while (lines.length > 1 && lines.join('\n').length > SCREEN_CHARS) lines = lines.slice(1)
  return lines.join('\n').slice(-SCREEN_CHARS)
}
const pad = (value: number) => String(value).padStart(2, '0')
const stamp = (at: number) => { const date = new Date(at); return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) }
// The host does not know the interface language; the mark under restored lines carries both.
const separator = (at: number) => '── 恢复的内容 · restored · ' + stamp(at) + ' ──'
/**
 * Restored lines, dimmed, just above the new shell's first prompt: moved into the scrollback before the shell
 * starts, because ConPTY positions the cursor as if its screen started empty (see terminalRestore.ts).
 */
const banner = (screen: Screen) => '\x1b[2m' + screen.text.split('\n').join('\r\n') + '\r\n' + separator(screen.savedAt) + '\x1b[0m\r\n' + SCREEN_TO_SCROLLBACK
function readScreen(value: unknown): Screen | undefined {
  if (!value || typeof value !== 'object') return undefined
  const item = value as Record<string, unknown>
  if (typeof item.text !== 'string' || item.text.length > SCREEN_CHARS || typeof item.savedAt !== 'number' || !Number.isFinite(item.savedAt)) return undefined
  const text = clip(plainText(item.text)), command = typeof item.command === 'string' ? oneLine(item.command) : ''
  return text.trim() ? { text, savedAt: item.savedAt, ...(command ? { command } : {}) } : undefined
}
const missingOk = (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error }
const label: Record<ShellKind, string> = { powershell: 'PowerShell', cmd: 'CMD', wsl: 'WSL', opencode: 'OpenCode' }
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

export class TerminalHost {
  private sessions = new Map<string, Live>()
  private tabs: TerminalTab[] = []
  private preferences = { ...DEFAULT_TERMINAL_PREFERENCES }
  /** Closed during this run, newest first, with their last lines: memory only, so reopening writes nothing to disk. */
  private closed: Array<ClosedTerminal & { screen?: Screen }> = []
  private activeId = ''
  private ready = false
  private stopping = false
  private starting = new Map<string, Promise<void>>()
  private saving: Promise<void> = Promise.resolve()
  private saveTimer?: ReturnType<typeof setTimeout>
  private shells: TerminalState['shells'] = []
  private listeners = new Set<(event: TerminalHostEvent) => void>()
  onEvent(listener: (event: TerminalHostEvent) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private emit(event: TerminalHostEvent) {
    for (const listener of this.listeners) { try { listener(event) } catch (error) { console.error('[Terminal host] Event listener failed:', message(error)) } }
  }
  constructor(readonly home: string, private readonly helper: string, private readonly ptyModule: string) {}
  private file() { return path.join(this.home, 'sessions.json') }
  private screensFile() { return path.join(this.home, 'screens.json') }
  async initialize() {
    await mkdir(this.home, { recursive: true })
    await this.restoreSaved()
    await this.restoreScreens()
    const system = process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows'
    const windows = process.platform === 'win32'
    const wsl = path.join(system, 'System32', 'wsl.exe')
    let wslAvailable = false
    if (windows && existsSync(wsl)) {
      wslAvailable = await new Promise<boolean>(resolve => execFile(wsl, ['--list', '--quiet'], { windowsHide: true, timeout: 8000, encoding: 'buffer' }, (error, output) => {
        const text = output?.toString('utf16le').replace(/\0/g, '').trim()
        resolve(!error && !!text)
      }))
    }
    this.shells = [
      { kind: 'powershell', available: windows && !!findPowerShell(), reason: windows ? 'PowerShell is unavailable' : 'PowerShell requires Windows' },
      { kind: 'cmd', available: windows, reason: 'CMD requires Windows' },
      { kind: 'wsl', available: wslAvailable, reason: 'Install WSL and a Linux distribution first' },
      // Listed so the Terminal panel can route OpenCode to a Work tab; the host itself never starts it.
      { kind: 'opencode', available: false, reason: 'Install OpenCode v2 and authorize a folder first' },
    ]
  }
  /** One damaged record or file must never keep the host (and every terminal) from starting. */
  private async restoreSaved() {
    let raw: string
    try { raw = await readFile(this.file(), 'utf8') }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
    let saved: Saved
    try {
      if (raw.length > 24 * LIMIT) throw new Error('Saved terminal data is too large')
      saved = JSON.parse(raw) as Saved
      if (!saved || saved.version !== 1 || !Array.isArray(saved.sessions)) throw new Error('Invalid saved terminal sessions')
      this.preferences = validateTerminalPreferences(saved.preferences)
    } catch (error) {
      // Keep the unreadable file for inspection instead of overwriting it on the next save.
      const backup = this.file() + '.' + new Date().toISOString().replace(/[:.]/g, '-') + '.bak'
      // A locked file (antivirus, indexer) must not stop the host either: fall back to a copy, then to nothing.
      try { await rename(this.file(), backup) }
      catch (renameError) {
        try { await copyFile(this.file(), backup) }
        catch (copyError) { console.error('[Terminal host] Could not back up unreadable saved terminals:', message(renameError), '/', message(copyError)); return }
      }
      console.error('[Terminal host] Saved terminals were unreadable and kept as ' + backup + ':', message(error))
      return
    }
    const sessions = new Map<string, Live>()
    for (const [index, item] of (this.preferences.restoreOnStartup ? saved.sessions : []).entries()) {
      try {
        if (sessions.size >= 16) throw new Error('At most 16 terminals can be restored')
        const { split: _split, ...input } = validateTerminalCreate(item?.session)
        if (typeof item.resume !== 'boolean' || !Number.isFinite(item.session.createdAt)) throw new Error('Invalid saved terminal session')
        if (sessions.has(input.id)) throw new Error('Duplicate saved terminal ID')
        if (input.kind === 'opencode') { console.info('[Terminal host] Dropped legacy OpenCode tab ' + input.id + '; OpenCode now opens in Work tabs.'); continue }
        // A new host cannot restore a dead PTY's cursor, modes or alternate screen.
        const name = terminalName(item.session.name)
        sessions.set(input.id, { session: { ...input, title: label[input.kind], ...(name ? { name } : {}), createdAt: item.session.createdAt, status: 'exited', error: '' }, output: emptyOutput(), resume: item.resume })
      } catch (error) { console.error('[Terminal host] Skipped saved terminal #' + index + ':', message(error)) }
    }
    const { tabs, problems } = normalizeTabs([...sessions.keys()], saved.tabs)
    for (const problem of problems) console.error('[Terminal host] Restored terminal layout without saved ' + problem)
    this.sessions = sessions
    this.activeId = sessions.has(saved.activeId) ? saved.activeId : tabs[0]?.focused || ''
    this.tabs = tabs.map(tab => panesOf(tab.layout).includes(this.activeId) ? { ...tab, focused: this.activeId } : tab)
  }
  /**
   * Lines kept at the last exit (see saveScreens) are shown once, when their terminal starts again. The file is removed
   * right away: a crash later must not bring them back, and the next exit writes a new one.
   */
  private async restoreScreens() {
    let raw: string
    try { raw = await readFile(this.screensFile(), 'utf8') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[Terminal host] Could not read saved terminal screens:', message(error)); return }
    try {
      if (raw.length > SCREENS_LIMIT) throw new Error('Saved terminal screens are too large')
      const saved = JSON.parse(raw) as SavedScreens
      if (!saved || saved.version !== 1 || !Array.isArray(saved.screens)) throw new Error('Invalid saved terminal screens')
      if (this.preferences.restoreOnStartup && this.preferences.restoreScreen !== false) for (const item of saved.screens) {
        const live = item && typeof item.id === 'string' ? this.sessions.get(item.id) : undefined
        const screen = readScreen(item)
        if (live && screen && live.resume) this.sessions.set(item.id, { ...live, restored: screen, banner: true })
      }
    } catch (error) { console.error('[Terminal host] Ignored saved terminal screens:', message(error)) }
    await unlink(this.screensFile()).catch(error => console.error('[Terminal host] Could not remove saved terminal screens:', message(error)))
  }
  async sync(context: TerminalContext) {
    if (!context || !Array.isArray(context.workspaces) || typeof context.executable !== 'string') throw new Error('Invalid terminal context')
    const openCode = !!context.executable && existsSync(context.executable) && context.workspaces.length > 0
    this.shells = this.shells.map(shell => shell.kind === 'opencode' ? { ...shell, available: openCode } : shell)
    if (!this.ready) {
      this.ready = true
      if (this.preferences.restoreOnStartup) await this.resumeTab(this.activeId)
    }
    return this.state()
  }
  state(): TerminalState {
    return { defaultDirectory: os.homedir(), preferences: { ...this.preferences }, sessions: [...this.sessions.values()].map(live => ({ ...this.shown(live), ...(live.mirror ? { info: live.mirror.info() } : {}) })), activeId: this.activeId, shells: this.shells.map(shell => ({ ...shell })), tabs: this.tabs,
      closed: this.closed.map(({ screen: _screen, ...item }) => ({ ...item })) }
  }
  /** The session as clients see it: with what it continues from before, which is never saved in sessions.json. */
  private shown(live: Live): TerminalSession {
    return { ...live.session, ...(live.restored ? { previous: { savedAt: live.restored.savedAt, ...(live.restored.command ? { command: live.restored.command } : {}) } } : {}) }
  }
  private live(id: string) {
    const live = this.sessions.get(terminalId(id))
    if (!live) throw new Error('Terminal was closed')
    return live
  }
  private fail(id: string, error: unknown) {
    const live = this.sessions.get(id)
    if (!live) return
    console.error('[Terminal host] Unable to start ' + id + ':', message(error))
    this.sessions.set(id, { ...live, resume: false, session: { ...live.session, status: 'error', error: error instanceof Error ? error.message : 'Unable to start terminal' } })
    this.scheduleSave()
  }
  async create(value: TerminalCreateInput) {
    if (this.stopping) throw new Error('Terminal host is stopping')
    const { split, reopen, ...requested } = validateTerminalCreate(value)
    // Reopening takes the closed terminal's shell, folder and name, and shows its last lines again.
    const closed = reopen ? this.closed.find(item => item.id === reopen) : undefined
    if (reopen && !closed) throw new Error('这个终端已无法重新打开。 / This closed terminal can no longer be reopened.')
    const input = closed ? { ...requested, kind: closed.kind, directory: closed.directory } : requested
    if (input.kind === 'opencode') throw new Error('OpenCode 请在“工作”标签中打开。 / OpenCode opens in a Work tab.')
    if (this.sessions.size >= 16) throw new Error('At most 16 terminals can be open')
    if (this.sessions.has(input.id)) throw new Error('Terminal already exists')
    const target = split && tabOf(this.tabs, split.beside)
    if (split && !target) throw new Error('The pane to split was closed')
    if (target && panesOf(target.layout).length >= MAX_PANES) throw new Error('At most ' + MAX_PANES + ' panes fit in one tab')
    const session: TerminalSession = { ...input, title: label[input.kind], ...(closed?.name ? { name: closed.name } : {}), status: 'starting', error: '', createdAt: Date.now() }
    this.sessions.set(input.id, { session, output: emptyOutput(), resume: true, ...(closed?.screen ? { restored: closed.screen, banner: true } : {}) })
    if (closed) this.closed = this.closed.filter(item => item !== closed)
    // A new tab is identified by its first session's ID.
    this.tabs = split && target ? this.tabs.map(tab => tab === target ? { ...tab, layout: splitPane(tab.layout, split.beside, input.id, split.direction), focused: input.id } : tab)
      : [...this.tabs, { id: input.id, layout: { pane: input.id }, focused: input.id }]
    this.activeId = input.id
    await this.start(input.id)
    await this.save()
    return this.state()
  }
  /** Restore only the visible tab's panes. Other tabs retain their directories and resume intent. */
  private async resumeTab(id: string) {
    const tab = tabOf(this.tabs, id)
    if (!tab) return
    await Promise.all(panesOf(tab.layout).filter(pane => this.sessions.get(pane)?.resume).map(pane => this.start(pane)))
  }
  private start(id: string): Promise<void> {
    const pending = this.starting.get(id)
    if (pending) return pending
    if (this.stopping || this.sessions.get(id)?.pty) return Promise.resolve()
    const current = () => !this.stopping && this.starting.get(id) === operation && this.sessions.has(id)
    // Install the promise before beginning async preparation so rapid selections share one startup.
    const operation: Promise<void> = Promise.resolve().then(() => this.startProcess(id, current))
      .catch(error => { if (current()) this.fail(id, error) })
      .finally(() => { if (this.starting.get(id) === operation) this.starting.delete(id) })
    this.starting.set(id, operation)
    return operation
  }
  private async startProcess(id: string, current: () => boolean) {
    if (!current()) return
    const initial = this.live(id)
    if (initial.pty) return
    if (!this.shells.find(shell => shell.kind === initial.session.kind)?.available) throw new Error(this.shells.find(shell => shell.kind === initial.session.kind)?.reason || 'Terminal is unavailable')
    if (initial.session.kind === 'opencode') throw new Error('OpenCode opens in a Work tab')
    const directory = await realpath(initial.session.directory)
    if (!(await stat(directory)).isDirectory()) throw new Error('Working directory is not a folder')
    if (!current()) return
    const preparing = this.live(id)
    this.sessions.set(id, { ...preparing, resume: true, session: { ...preparing.session, directory, status: 'starting', error: '' } })
    const spawn = terminalSpawner(this.helper, this.ptyModule)
    const system = process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows'
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && !key.startsWith('DAILYWORKMATE_TERMINAL_') && key !== 'ELECTRON_RUN_AS_NODE')), TERM: 'xterm-256color', COLORTERM: 'truecolor' } as Record<string, string>
    let file: string, args: string[]
    if (initial.session.kind === 'powershell') {
      const powershell = findPowerShell()
      if (!powershell) throw new Error('PowerShell is unavailable')
      file = powershell.file
      const prompt = "$global:DailyWorkMateOriginalPrompt=$function:prompt; function global:prompt { [Console]::Write([char]27+']133;A'+[char]7); $d=(Get-Location).Path; if($d -match '^[A-Za-z]:'){[Console]::Write([char]27+']7;'+([uri]$d).AbsoluteUri+[char]7)}; if($global:DailyWorkMateOriginalPrompt){& $global:DailyWorkMateOriginalPrompt}else{'PS '+$d+'> '} }"
      args = ['-NoLogo', '-NoExit', '-EncodedCommand', Buffer.from(prompt, 'utf16le').toString('base64')]
    } else if (initial.session.kind === 'cmd') {
      file = path.join(system, 'System32', 'cmd.exe'); args = ['/D', '/Q']
      env.PROMPT = '$E]133;A$E\\$E]7;file://localhost/$P$E\\$P$G'
    } else {
      file = path.join(system, 'System32', 'wsl.exe')
      const unc = directory.match(/^\\\\wsl(?:\.localhost|\$)\\([^\\]+)(.*)$/i)
      const distribution = unc ? ['--distribution', unc[1]] : []
      const startingDirectory = unc ? unc[2].replace(/\\/g, '/') || '/' : directory
      const rc = path.join(this.home, 'wsl-shell.bashrc')
      await writeFile(rc, 'if [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi\n_dailyworkmate_cwd() { local d="$PWD"; d=${d//%/%25}; d=${d//#/%23}; d=${d//\\?/%3F}; printf "\\033]133;A\\007\\033]7;file://%s%s\\007" "$WSL_DISTRO_NAME" "$d"; }\nPROMPT_COMMAND="_dailyworkmate_cwd${PROMPT_COMMAND:+; $PROMPT_COMMAND}"\n', { mode: 0o600 })
      const linuxRc = await new Promise<string>((resolve, reject) => execFile(file, [...distribution, '--exec', 'wslpath', '-a', rc], { windowsHide: true, timeout: 10000 }, (error, stdout) => error ? reject(new Error('Unable to prepare WSL shell: ' + error.message)) : resolve(stdout.trim())))
      args = [...distribution, '--cd', startingDirectory, '--exec', 'bash', '--rcfile', linuxRc, '-i']
    }
    if (!current()) return
    const live = this.live(id)
    const pty = spawn(file, args, { name: 'xterm-256color', cols: live.session.cols, rows: live.session.rows, cwd: directory, env, useConptyDll: process.platform === 'win32' })
    live.mirror?.dispose()
    const mirror = new TerminalMirror({ cols: live.session.cols, rows: live.session.rows, shellPrompts: true, onChange: info => this.emit({ type: 'info', id, info }) })
    // Restored lines go to the display only, never to the mirror: old prompts and agent screens there are not activity.
    const output = live.banner && live.restored ? appendOutput(live.output, banner(live.restored), LIMIT) : live.output
    this.sessions.set(id, { ...live, pty, mirror, output, banner: false, session: { ...live.session, status: 'running' } })
    this.emit({ type: 'sessions' })
    pty.onData(data => this.receive(id, pty, data))
    pty.onExit(({ exitCode }) => {
      const current = this.sessions.get(id)
      if (current?.pty !== pty) return
      this.sessions.set(id, { ...current, pty: undefined, resume: false, session: { ...current.session, status: exitCode ? 'error' : 'exited', error: exitCode ? 'Terminal exited (code ' + exitCode + ')' : '' } })
      current.mirror?.ended()
      this.emit({ type: 'sessions' })
      this.scheduleSave()
    })
    this.scheduleSave()
  }
  private receive(id: string, pty: TerminalProcess, data: string) {
    const live = this.sessions.get(id)
    if (live?.pty !== pty) return
    const pending = (live.cwdPending || '') + data
    let directory = live.session.directory
    for (const match of pending.matchAll(/\x1b\]7;([^\x07\x1b]+)(?:\x07|\x1b\\)/g)) {
      try {
        if (live.session.kind === 'cmd' && match[1].startsWith('file://localhost/')) {
          const candidate = match[1].slice('file://localhost/'.length)
          if (!/[\0-\x1f]/.test(candidate) && path.isAbsolute(candidate)) directory = path.normalize(candidate)
          continue
        }
        const url = new URL(match[1].replace(/\\/g, '/'))
        if (url.protocol === 'file:') {
          const decoded = decodeURIComponent(url.pathname)
          const distribution = match[1].match(/^file:\/\/([^/]+)/)?.[1]
          const candidate = live.session.kind === 'wsl' && distribution ? '\\\\wsl.localhost\\' + distribution + decoded.replace(/\//g, '\\') : decoded.replace(/^\/([A-Za-z]:)/, '$1')
          if (!/[\0-\x1f]/.test(candidate) && path.isAbsolute(candidate)) directory = path.normalize(candidate)
        }
      } catch (error) { console.error('[Terminal] Invalid shell directory report:', message(error)) }
    }
    const moved = directory !== live.session.directory
    void live.mirror?.write(data)
    this.sessions.set(id, { ...live, output: appendOutput(live.output, data, LIMIT), cwdPending: pending.slice(-4096), session: moved ? { ...live.session, directory } : live.session })
    // Output is never saved; only a directory change alters sessions.json. It also renames the tab (its folder), which
    // the terminal supervisor shows in the assistant chat.
    if (moved) { this.scheduleSave(); this.emit({ type: 'sessions' }) }
  }
  poll(id: string, cursor: number): TerminalOutput {
    const live = this.live(id)
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('Invalid terminal cursor')
    const { data, reset } = readOutput(live.output, cursor, LIMIT)
    return { data, cursor: live.output.cursor, reset, session: this.shown(live) }
  }
  /** `brain`: typed by the terminal supervisor; `command` is the exact command it entered, for the command record. */
  write(id: string, data: string, source: 'user' | 'brain' = 'user', command?: string) {
    const live = this.live(id)
    if (typeof data !== 'string' || data.length > 65536) throw new Error('Invalid terminal input')
    if (source !== 'user' && source !== 'brain') throw new Error('Invalid terminal input source')
    if (command !== undefined && (typeof command !== 'string' || command.length > 65536)) throw new Error('Invalid terminal command')
    if (live.session.status !== 'running') throw new Error('Reconnect this terminal before typing')
    live.mirror?.input(data, source, command)
    live.pty?.write(data)
    // Any command run here (the offered one included) withdraws the offer to run the old one again.
    if (live.restored?.command && data.includes('\r')) {
      const { command: _command, ...restored } = live.restored
      this.sessions.set(live.session.id, { ...live, restored })
    }
    if (source === 'brain') this.emit({ type: 'input', id: live.session.id, at: Date.now() })
  }
  /** Plain-text view of a terminal for the supervisor. Waits until output received so far is rendered. */
  async inspect(id: string, options: TerminalInspectOptions): Promise<TerminalReadResult & { info?: TerminalLiveInfo }> {
    const live = this.live(id)
    if (!options || !['new', 'screen', 'tail'].includes(options.mode) || !Number.isInteger(options.lines) || options.lines < 1 || options.lines > READ_LINES_MAX) throw new Error('Invalid terminal read')
    if (options.markerKey !== undefined && !validMarkerKey(options.markerKey)) throw new Error('Invalid terminal read position')
    const maxChars = Math.min(READ_CHARS_MAX, Number.isInteger(options.maxChars) && options.maxChars! > 0 ? options.maxChars! : READ_CHARS_MAX)
    if (!live.mirror) return { text: '', lines: 0, truncated: false, dropped: false }
    await live.mirror.flushed()
    return { ...live.mirror.read({ mode: options.mode, lines: options.lines, maxChars, markerKey: options.markerKey }), info: live.mirror.info() }
  }
  /** Forget a grant's read positions in every terminal. */
  dropMarkers(prefix: string) {
    if (!validMarkerKey(prefix)) throw new Error('Invalid terminal read position')
    for (const live of this.sessions.values()) live.mirror?.dropMarkers(prefix)
  }
  rename(id: string, value: unknown) {
    const live = this.live(id)
    const name = terminalName(value)
    const { name: _previous, ...session } = live.session
    this.sessions.set(live.session.id, { ...live, session: name ? { ...session, name } : session })
    this.emit({ type: 'sessions' })
    this.scheduleSave(); return this.state()
  }
  resize(id: string, cols: number, rows: number) {
    const live = this.live(id)
    validateTerminalCreate({ ...live.session, cols, rows })
    live.pty?.resize(cols, rows)
    live.mirror?.resize(cols, rows)
    this.sessions.set(id, { ...live, session: { ...live.session, cols, rows } }); this.scheduleSave()
  }
  async select(id: string) {
    this.live(id); this.activeId = id
    this.tabs = this.tabs.map(tab => tab.focused !== id && panesOf(tab.layout).includes(id) ? { ...tab, focused: id } : tab)
    await this.resumeTab(id)
    this.scheduleSave(); return this.state()
  }
  /** Divider positions only: the tab must still hold exactly the same panes. */
  saveLayout(tabId: string, value: unknown) {
    const tab = this.tabs.find(item => item.id === tabId)
    if (!tab) throw new Error('Terminal tab was closed')
    const layout = validateLayout(value)
    if ([...panesOf(layout)].sort().join() !== [...panesOf(tab.layout)].sort().join()) throw new Error('Terminal panes changed; try again')
    this.tabs = this.tabs.map(item => item === tab ? { ...item, layout } : item)
    this.scheduleSave(); return this.state()
  }
  private async stop(id: string) {
    this.starting.delete(id)
    const live = this.live(id)
    this.sessions.set(id, { ...live, pty: undefined, session: { ...live.session, status: 'exited' } })
    try { await closeTerminalProcess(live.pty) }
    catch (error) { this.sessions.set(id, live); throw error }
  }
  /** Stops every shell in parallel; `resume` stays set so the next start can restore these tabs. */
  private async stopAll() {
    this.stopping = true
    this.starting.clear()
    const running = [...this.sessions.values()].filter(live => live.pty)
    for (const live of running) this.sessions.set(live.session.id, { ...live, pty: undefined, session: { ...live.session, status: 'exited' } })
    await closeTerminalProcesses(running.map(live => live.pty))
  }
  async close(id: string) {
    const closing = this.live(id)
    // Closing cancels a pending startup at once, before anything is awaited.
    this.starting.delete(id)
    // Kept before the shell stops, so a command still running is known; memory only (see `closed`).
    const screen = await this.capture(closing).catch(error => { console.error('[Terminal host] Could not keep the lines of a closed terminal:', message(error)); return undefined })
    await this.stop(id)
    const { session } = closing
    this.closed = [{ id, kind: session.kind, directory: session.directory, ...(session.name ? { name: session.name } : {}), closedAt: Date.now(),
      ...(screen?.command ? { command: screen.command } : {}), ...(screen ? { screen } : {}) }, ...this.closed.filter(item => item.id !== id)].slice(0, MAX_CLOSED_TERMINALS)
    this.sessions.get(id)?.mirror?.dispose()
    this.sessions.delete(id)
    this.emit({ type: 'sessions' })
    // The sibling takes over the closed pane's area and focus; the last pane closes its tab.
    const owner = tabOf(this.tabs, id)
    const layout = owner && removePane(owner.layout, id)
    const replacement = owner && layout ? { ...owner, layout, focused: owner.focused === id ? siblingPane(owner.layout, id) || panesOf(layout)[0] : owner.focused } : undefined
    this.tabs = this.tabs.flatMap(tab => tab !== owner ? [tab] : replacement ? [replacement] : [])
    if (this.activeId === id) {
      this.activeId = replacement?.focused || this.tabs[0]?.focused || ''
      await this.resumeTab(this.activeId)
    }
    await this.save(); return this.state()
  }
  async restart(id: string) {
    await this.stop(id)
    const live = this.live(id)
    live.mirror?.dispose()
    this.sessions.set(id, { ...live, output: emptyOutput(), cwdPending: '', resume: true, mirror: undefined, restored: undefined, banner: false })
    await this.start(id)
    await this.save(); return this.state()
  }
  async setPreferences(value: TerminalPreferences) { this.preferences = validateTerminalPreferences(value); await this.save(); return this.state() }
  /** Terminals never outlive the application: the last client leaving ends every shell. */
  async detach() {
    try { await this.saveScreens(); await this.stopAll() } finally { await this.save() }
  }
  async shutdown() {
    const failures: unknown[] = []
    // Usually already done by detach(); after an abrupt client loss this is the only chance.
    await this.saveScreens()
    try { await this.stopAll() } catch (error) { failures.push(error) }
    // Also retries shells whose first stop failed, and processes from startups that did not finish.
    try { await closeAllTerminalProcesses() } catch (error) { failures.push(error) }
    await this.save()
    if (failures.length) throw new AggregateError(failures, 'Terminal processes did not stop')
  }
  /** The last lines of a terminal, after the lines it was restored with, and the command still running there. */
  private async capture(live: Live): Promise<Screen | undefined> {
    if (!live.mirror) return live.restored
    await live.mirror.flushed()
    const recent = plainText(live.mirror.read({ mode: 'tail', lines: SCREEN_LINES, maxChars: SCREEN_CHARS }).text).replace(/\s+$/, '')
    const info = live.mirror.info()
    // A command typed at a prompt that has not come back yet; an old one not run again stays offered.
    const running = live.pty && info.lastCommand && !info.lastCommand.endedAt && !info.atPrompt ? oneLine(info.lastCommand.text) : live.restored?.command || ''
    const earlier = live.restored ? live.restored.text + '\n' + separator(live.restored.savedAt) : ''
    const text = clip([earlier, recent].filter(Boolean).join('\n'))
    return text.trim() ? { text, savedAt: Date.now(), ...(running ? { command: running } : {}) } : undefined
  }
  /**
   * On exit, once and before the shells stop: the terminals restored next time, as plain text (TerminalPreferences
   * .restoreScreen). Nothing is written while terminals run, and nothing at all when restoring or the option is off.
   */
  private async saveScreens() {
    if (this.stopping) return
    const file = this.screensFile()
    try {
      const screens: SavedScreens['screens'] = []
      if (this.preferences.restoreOnStartup && this.preferences.restoreScreen !== false) {
        for (const live of this.sessions.values()) {
          if (!live.resume) continue
          const screen = await this.capture(live)
          if (screen) screens.push({ id: live.session.id, ...screen })
        }
      }
      if (!screens.length) { await unlink(file).catch(missingOk); return }
      const temporary = file + '.' + randomUUID() + '.tmp'
      await writeFile(temporary, JSON.stringify({ version: 1, screens } satisfies SavedScreens), { mode: 0o600 }); await rename(temporary, file)
    } catch (error) { console.error('[Terminal host] Could not keep terminal screens:', message(error)) }
  }
  private scheduleSave() { if (!this.saveTimer) this.saveTimer = setTimeout(() => { this.saveTimer = undefined; void this.save().catch(error => console.error('[Terminal] Save failed:', error.message)) }, 1500) }
  async save() {
    clearTimeout(this.saveTimer); this.saveTimer = undefined
    const saved: Saved = { version: 1, preferences: { ...this.preferences }, activeId: this.activeId,
      sessions: [...this.sessions.values()].map(live => ({ session: { ...live.session }, output: '', resume: live.resume })), tabs: this.tabs }
    const operation = this.saving.then(async () => {
      const temporary = this.file() + '.' + randomUUID() + '.tmp'
      await writeFile(temporary, JSON.stringify(saved), { mode: 0o600 }); await rename(temporary, this.file())
    })
    this.saving = operation.catch(error => console.error('[Terminal] Save failed:', error.message))
    return operation
  }
}

const validMarkerKey = (value: unknown) => typeof value === 'string' && /^[\w:.-]{1,120}$/.test(value)
/** A user-chosen tab name: one line, at most 40 characters. Empty: use the default label. */
export function terminalName(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error('Invalid terminal name')
  const name = value.replace(/\s+/g, ' ').trim()
  if (name.length > 40 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error('Terminal names are one line of at most 40 characters')
  return name
}
