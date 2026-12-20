import type { TerminalState, TerminalSession } from '../../shared/terminal'
import { folderLabel } from '../../shared/folderLabel.ts'
import type { TerminalInfo, TerminalLiveInfo, TerminalReadResult } from '../../shared/terminalBrain'
import type { TerminalHostEvent, TerminalInspectOptions } from '../terminal/host'
import type { WorkTerminalMirrors } from '../terminal/workMirrors'

/** The shell terminal host as seen through its client. */
export interface ShellSource {
  connected: () => boolean
  supportsEvents: () => boolean
  state: () => Promise<TerminalState>
  inspect: (id: string, options: TerminalInspectOptions) => Promise<TerminalReadResult & { info?: TerminalLiveInfo }>
  write: (id: string, data: string, command?: string) => Promise<void>
  dropMarkers: (prefix: string) => Promise<void>
}
/** A Work tab service (OpenCode or Claude Code). */
export interface WorkSource {
  /** The default; each mirror names its own source (task terminals run Claude Code or Codex). */
  source: 'opencode' | 'claude' | 'codex'
  mirrors: WorkTerminalMirrors
  write: (id: string, data: string, source: 'user' | 'brain', command?: string) => void
}
export type RegistryEvent =
  | { type: 'terminals'; terminals: TerminalInfo[] }
  | { type: 'activity'; seq: number; at: number; terminal: TerminalInfo; previous: TerminalInfo['activity'] }
  | { type: 'input'; id: string; at: number }

const IDLE_INFO: TerminalLiveInfo = { activity: 'idle', activityAt: 0, program: 'shell', title: '', altScreen: false, bracketedPaste: false, applicationCursor: false, atPrompt: false, lastOutputAt: 0, lastUserInputAt: 0, tail: [] }
const DEFAULT_NAMES: Record<string, string> = { powershell: 'PowerShell', cmd: 'CMD', wsl: 'WSL', opencode: 'OpenCode', claude: 'Claude Code', codex: 'Codex' }

/**
 * Every terminal the supervisor can reach, under one list with short references (T1, T2, …) that stay stable while
 * the application runs. Shell tabs come from the terminal host, Work tabs from their in-process mirrors.
 */
export class TerminalRegistry {
  private refs = new Map<string, string>()
  private nextRef = 1
  private known = new Map<string, TerminalInfo>()
  private listeners = new Set<(event: RegistryEvent) => void>()
  private seq = 0
  private refreshTimer: ReturnType<typeof setTimeout> | undefined
  private pollTimer: ReturnType<typeof setInterval> | undefined
  constructor(private readonly shell: ShellSource | undefined, private readonly work: WorkSource[]) {
    for (const source of work) source.mirrors.onEvent(event => this.hostEvent(event))
  }

  onEvent(listener: (event: RegistryEvent) => void) {
    this.listeners.add(listener)
    this.updatePolling()
    return () => { this.listeners.delete(listener); this.updatePolling() }
  }
  private emit(event: RegistryEvent) {
    for (const listener of this.listeners) {
      try { listener(event) } catch (error) { console.error('[Terminal supervisor] Event listener failed:', error instanceof Error ? error.message : String(error)) }
    }
  }
  /** Events pushed by the terminal host (through its client) or by Work tab mirrors. */
  hostEvent(event: TerminalHostEvent) {
    if (event.type === 'input') { this.emit(event); return }
    if (event.type === 'sessions') { this.scheduleRefresh(); return }
    if (event.type === 'ssh' || event.type === 'directory') return
    const known = this.known.get(event.id)
    if (!known) { this.scheduleRefresh(); return }
    // The live information leaves `waitingFor` out when nothing is waiting: without clearing it first, a terminal
    // that had asked for approval was still reported as waiting after it went on working and finished.
    this.update({ ...known, waitingFor: undefined, ...event.info })
  }
  private update(next: TerminalInfo) {
    const previous = this.known.get(next.id)
    this.known.set(next.id, next)
    if (previous && previous.activity !== next.activity) this.emit({ type: 'activity', seq: ++this.seq, at: Date.now(), terminal: next, previous: previous.activity })
  }
  private scheduleRefresh() {
    if (this.refreshTimer) return
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined
      void this.list().then(terminals => this.emit({ type: 'terminals', terminals }), error => console.error('[Terminal supervisor] Refresh failed:', error instanceof Error ? error.message : String(error)))
    }, 150)
  }
  /** Hosts from older versions push no events: while anyone listens, poll them instead. */
  private updatePolling() {
    const needed = this.listeners.size > 0
    if (needed && !this.pollTimer) this.pollTimer = setInterval(() => {
      if (!this.shell?.connected() || this.shell.supportsEvents()) return
      void this.list().catch(error => console.error('[Terminal supervisor] Poll failed:', error instanceof Error ? error.message : String(error)))
    }, 2000)
    this.pollTimer?.unref?.()
    if (!needed && this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = undefined }
  }

  private ref(id: string) {
    let ref = this.refs.get(id)
    if (!ref) { ref = 'T' + this.nextRef++; this.refs.set(id, ref) }
    return ref
  }
  async list(): Promise<TerminalInfo[]> {
    const shells: TerminalSession[] = this.shell?.connected() ? (await this.shell.state()).sessions.filter(session => session.kind !== 'opencode') : []
    // Names are the ones on the tabs: shell tabs show the user's name or the current folder (as in TerminalPanel), Work
    // tabs their session's name. Tabs may share a name; the reference (T1, T2, …) tells them apart.
    const items: Array<Omit<TerminalInfo, 'ref'> & { createdAt: number }> = [
      ...shells.map(session => ({ ...IDLE_INFO, ...session.info, id: session.id, source: 'shell' as const, kind: session.kind, directory: session.directory,
        status: session.status, name: session.name || folderLabel(session.directory) || DEFAULT_NAMES[session.kind] || session.title, createdAt: session.createdAt,
        ...(session.conversation ? { conversation: session.conversation } : {}) })),
      ...this.work.flatMap(source => source.mirrors.list().map(entry => ({ ...entry.info, id: entry.id, source: entry.source || source.source, kind: entry.source || source.source, directory: entry.directory,
        status: entry.running ? 'running' as const : 'exited' as const, name: entry.label || DEFAULT_NAMES[entry.source || source.source], createdAt: entry.createdAt,
        ...(entry.workSession ? { workSession: entry.workSession } : {}), ...(entry.conversation ? { conversation: entry.conversation } : {}), ...(entry.task ? { task: entry.task } : {}) }))),
    ].sort((a, b) => a.createdAt - b.createdAt)
    for (const item of items) this.ref(item.id)
    const terminals = items.map(({ createdAt: _createdAt, ...item }) => ({ ...item, ref: this.ref(item.id) }))
    const live = new Set(terminals.map(terminal => terminal.id))
    for (const id of [...this.known.keys()]) if (!live.has(id)) this.known.delete(id)
    for (const terminal of terminals) this.update(terminal)
    return terminals
  }
  async get(id: string): Promise<TerminalInfo | undefined> { return (await this.list()).find(terminal => terminal.id === id) }
  private workFor(id: string) { return this.work.find(source => source.mirrors.has(id)) }
  async inspect(id: string, options: TerminalInspectOptions): Promise<TerminalReadResult & { info?: TerminalLiveInfo }> {
    const work = this.workFor(id)
    if (work) return work.mirrors.inspect(id, options)
    if (!this.shell?.connected()) throw new Error('The terminal host is not running')
    return this.shell.inspect(id, options)
  }
  async write(id: string, data: string, command?: string) {
    const work = this.workFor(id)
    if (work) { work.write(id, data, 'brain', command); await work.mirrors.flushed(id); return }
    if (!this.shell?.connected()) throw new Error('The terminal host is not running')
    await this.shell.write(id, data, command)
  }
  async dropMarkers(prefix: string) {
    for (const source of this.work) source.mirrors.dropMarkers(prefix)
    await this.shell?.dropMarkers(prefix).catch(error => console.error('[Terminal supervisor] Drop read positions:', error instanceof Error ? error.message : String(error)))
  }
  dispose() { clearTimeout(this.refreshTimer); if (this.pollTimer) clearInterval(this.pollTimer); this.listeners.clear() }
}

/** `T2`, `t2`, `@后端` or a name; ambiguous names are rejected. */
export function resolveTerminal(terminals: TerminalInfo[], value: unknown): TerminalInfo {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Name a terminal, e.g. "T1"')
  const wanted = value.trim().replace(/^@/, '').replace(/^\((.*)\)$/, '$1').toLowerCase()
  const byRef = terminals.find(terminal => terminal.ref.toLowerCase() === wanted || wanted.startsWith(terminal.ref.toLowerCase() + '(') || wanted.startsWith(terminal.ref.toLowerCase() + ' '))
  if (byRef) return byRef
  const byName = terminals.filter(terminal => terminal.name.toLowerCase() === wanted)
  if (byName.length === 1) return byName[0]
  if (byName.length > 1) throw new Error('Several terminals are named "' + value + '"; use its reference (' + byName.map(terminal => terminal.ref).join(', ') + ')')
  throw new Error('No shared terminal is called "' + value + '". Call list_terminals for the current list.')
}
