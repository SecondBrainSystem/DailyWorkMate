import { TerminalMirror } from './mirror.ts'
import type { TerminalHostEvent, TerminalInspectOptions } from './host'
import { READ_CHARS_MAX, type TerminalLiveInfo, type TerminalReadResult } from '../../shared/terminalBrain.ts'
import type { ConversationRef } from '../../shared/agentBoard'
import type { TerminalTaskLink } from '../../shared/terminalBrain'

export type WorkMirrorSource = 'opencode' | 'claude' | 'codex'

export interface WorkMirrorSummary {
  id: string; source: WorkMirrorSource; label: string; directory: string; running: boolean; createdAt: number; info: TerminalLiveInfo
  workSession?: string; conversation?: ConversationRef; task?: TerminalTaskLink
}
interface Entry { id: string; source: WorkMirrorSource; label: string; directory: string; running: boolean; createdAt: number; mirror: TerminalMirror
  workSession?: string; conversation?: ConversationRef; task?: TerminalTaskLink }

/** Headless mirrors of the Work tabs (OpenCode and Claude Code TUIs) that the main process runs itself. */
export class WorkTerminalMirrors {
  private entries = new Map<string, Entry>()
  private listeners = new Set<(event: TerminalHostEvent) => void>()
  onEvent(listener: (event: TerminalHostEvent) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private emit(event: TerminalHostEvent) {
    for (const listener of this.listeners) {
      try { listener(event) } catch (error) { console.error('[Work terminal] Event listener failed:', error instanceof Error ? error.message : String(error)) }
    }
  }
  /** A display client started; a reattached client draws a fresh screen, so the mirror starts over too. */
  open(id: string, input: { source: WorkMirrorSource; directory: string; label?: string; cols: number; rows: number; workSession?: string; conversation?: ConversationRef; task?: TerminalTaskLink
    /** Where the copy's answers to the program's queries go (its terminal), when the main process gives them. */
    reply?: (data: string) => void }) {
    const previous = this.entries.get(id)
    previous?.mirror.dispose()
    const mirror = new TerminalMirror({ cols: input.cols, rows: input.rows, shellPrompts: false, program: input.source, onChange: info => this.emit({ type: 'info', id, info }), onReply: input.reply })
    this.entries.set(id, { id, source: input.source, directory: input.directory, running: true, createdAt: previous?.createdAt ?? Date.now(),
      label: previous?.label || cleanLabel(input.label), mirror,
      ...(cleanWorkSession(input.workSession) ? { workSession: cleanWorkSession(input.workSession) } : {}), ...(input.conversation ? { conversation: { ...input.conversation } } : {}),
      ...(input.task ? { task: { run: input.task.run, task: input.task.task } } : {}) })
    this.emit({ type: 'sessions' })
  }
  /** The conversation became known after start (Codex names it once it has written it). */
  conversation(id: string, conversation: ConversationRef) {
    const entry = this.entries.get(id)
    if (!entry) return
    this.entries.set(id, { ...entry, conversation: { ...conversation } })
    this.emit({ type: 'sessions' })
  }
  has(id: string) { return this.entries.has(id) }
  data(id: string, chunk: string) { void this.entries.get(id)?.mirror.write(chunk) }
  input(id: string, data: string, source: 'user' | 'brain', command?: string) {
    const entry = this.entries.get(id)
    if (!entry) return
    entry.mirror.input(data, source, command)
    if (source === 'brain') this.emit({ type: 'input', id, at: Date.now() })
  }
  resize(id: string, cols: number, rows: number) { this.entries.get(id)?.mirror.resize(cols, rows) }
  ended(id: string) {
    const entry = this.entries.get(id)
    if (!entry || !entry.running) return
    entry.mirror.ended()
    this.entries.set(id, { ...entry, running: false })
    this.emit({ type: 'sessions' })
  }
  close(id: string) {
    const entry = this.entries.get(id)
    if (!entry) return
    entry.mirror.dispose()
    this.entries.delete(id)
    this.emit({ type: 'sessions' })
  }
  closeAll() { for (const id of [...this.entries.keys()]) this.close(id) }
  label(id: string, label: string) {
    const entry = this.entries.get(id)
    if (!entry) return
    this.entries.set(id, { ...entry, label: cleanLabel(label) })
    this.emit({ type: 'sessions' })
  }
  list(): WorkMirrorSummary[] {
    return [...this.entries.values()].map(({ mirror, ...entry }) => ({ ...entry, info: mirror.info() }))
  }
  async inspect(id: string, options: TerminalInspectOptions): Promise<TerminalReadResult & { info: TerminalLiveInfo }> {
    const entry = this.entries.get(id)
    if (!entry) throw new Error('This Work tab was closed')
    await entry.mirror.flushed()
    return { ...entry.mirror.read({ mode: options.mode, lines: options.lines, maxChars: Math.min(READ_CHARS_MAX, options.maxChars || READ_CHARS_MAX), markerKey: options.markerKey }), info: entry.mirror.info() }
  }
  async flushed(id: string) { await this.entries.get(id)?.mirror.flushed() }
  info(id: string) { return this.entries.get(id)?.mirror.info() }
  /** The visible screen of one terminal ('' when there is none). */
  screen(id: string) { return this.entries.get(id)?.mirror.screen() ?? '' }
  dropMarkers(prefix: string) { for (const entry of this.entries.values()) entry.mirror.dropMarkers(prefix) }
}

/** Work tab names come from the renderer: one line, at most 80 characters. */
export function cleanLabel(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)
}
/** Work session IDs come from the renderer as well. */
export function cleanWorkSession(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\w-]{1,80}$/.test(value) ? value : undefined
}
