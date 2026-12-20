import { randomUUID } from 'node:crypto'
import { redactSecrets } from '../../shared/redaction'
import { isTerminalKey, type TerminalKey } from '../../shared/terminalKeys'
import {
  READ_CHARS_MAX, READ_LINES_DEFAULT, READ_LINES_MAX, SEND_TEXT_MAX, WAIT_SECONDS_MAX,
  type BrainAccessMode, type BrainApprovalDecision, type BrainApprovalRequest, type BrainGrantInput, type BrainToolName, type SupervisorEvent, type TerminalInfo,
} from '../../shared/terminalBrain'
import { assessRisk } from './risk'
import { cleanTerminalText, pressKeys, submitText, type SubmitTarget } from './submit'
import { waitForTerminals } from './wait'
import { resolveTerminal, type TerminalRegistry } from './registry'
import type { BrainAudit, BrainAuditEntry } from './audit'

interface Grant { id: string; conversationId: string; scope: 'all' | Set<string>; mode: BrainAccessMode; always: Set<string> }
type Outcome = { approved: true; how: 'auto' | 'once' | 'always' | 'edited'; text?: string } | { approved: false; how: 'rejected' | 'timeout' | 'cancelled'; note?: string }
interface Pending { request: BrainApprovalRequest; settle: (outcome: Outcome) => void }
export interface SupervisorOptions {
  registry: TerminalRegistry
  audit?: BrainAudit
  platform?: NodeJS.Platform
  now?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  approvalTimeout?: number
}

const EXTRA_SECRETS: RegExp[] = [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g, /\bgh[pousr]_[A-Za-z0-9]{20,}/g, /\bgithub_pat_[A-Za-z0-9_]{20,}/g, /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, /\bAIza[0-9A-Za-z_-]{30,}/g, /\bglpat-[A-Za-z0-9_-]{20,}/g, /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g]
/** Terminal text leaves the computer when it reaches the model: hide credentials first. */
export function redactTerminalText(text: string): string {
  let result = String(redactSecrets(text))
  for (const pattern of EXTRA_SECRETS) result = result.replace(pattern, '[REDACTED]')
  return result
}
const sleeper = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) { reject(new DOMException('Cancelled', 'AbortError')); return }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve() }, ms)
  const abort = () => { clearTimeout(timer); reject(new DOMException('Cancelled', 'AbortError')) }
  signal?.addEventListener('abort', abort, { once: true })
})
const ID = /^[a-f0-9-]{32,36}$/
const integer = (value: unknown, min: number, max: number, fallback: number, label: string) => {
  if (value === undefined || value === null) return fallback
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) throw new Error(label + ' must be a whole number from ' + min + ' to ' + max)
  return value as number
}
const object = (value: unknown) => {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Tool arguments must be an object')
  return value as Record<string, unknown>
}
const ago = (now: number, at: number) => at ? Math.max(0, Math.round((now - at) / 1000)) : undefined

/**
 * The terminal tools behind the assistant chat. Every call names a grant (one conversation's choice of terminals and
 * permission); anything typed into a terminal is approved here, in the main process, by the user unless the grant
 * allows it, and risky input always asks. Reads are rendered by headless mirrors and redacted.
 */
export class TerminalSupervisor {
  private grants = new Map<string, Grant>()
  private approvals = new Map<string, Pending>()
  private calls = new Map<string, { grantId: string; controller: AbortController }>()
  private locks = new Map<string, Promise<unknown>>()
  private listeners = new Set<(event: SupervisorEvent) => void>()
  private readonly registry: TerminalRegistry
  private readonly now: () => number
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly unsubscribe: () => void
  constructor(private readonly options: SupervisorOptions) {
    this.registry = options.registry
    this.now = options.now || Date.now
    this.sleep = options.sleep || sleeper
    this.unsubscribe = this.registry.onEvent(event => this.emit(event))
  }
  onEvent(listener: (event: SupervisorEvent) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private emit(event: SupervisorEvent) {
    for (const listener of this.listeners) {
      try { listener(event) } catch (error) { console.error('[Terminal supervisor] Listener failed:', error instanceof Error ? error.message : String(error)) }
    }
  }

  list() { return this.registry.list() }
  grant(input: BrainGrantInput): string {
    if (!input || typeof input !== 'object') throw new Error('Invalid terminal access')
    if (typeof input.conversationId !== 'string' || !input.conversationId || input.conversationId.length > 120) throw new Error('Invalid conversation')
    if (!['read', 'confirm', 'auto'].includes(input.mode)) throw new Error('Invalid terminal permission')
    let scope: Grant['scope']
    if (input.scope === 'all') scope = 'all'
    else if (Array.isArray(input.scope) && input.scope.length <= 32 && input.scope.every(id => typeof id === 'string' && ID.test(id))) scope = new Set(input.scope)
    else throw new Error('Invalid terminal selection')
    const id = randomUUID()
    this.grants.set(id, { id, conversationId: input.conversationId, scope, mode: input.mode, always: new Set() })
    return id
  }
  async revoke(grantId: string) {
    const grant = this.grants.get(grantId)
    if (!grant) return
    this.grants.delete(grantId)
    for (const call of this.calls.values()) if (call.grantId === grantId) call.controller.abort()
    for (const pending of [...this.approvals.values()]) if (pending.request.grantId === grantId) pending.settle({ approved: false, how: 'cancelled' })
    await this.registry.dropMarkers('b:' + grantId)
    await this.registry.dropMarkers('s:' + grantId)
  }
  hasGrant(grantId: string) { return typeof grantId === 'string' && this.grants.has(grantId) }
  pending(): BrainApprovalRequest[] { return [...this.approvals.values()].map(pending => ({ ...pending.request })) }
  async cancel(toolCallId: string) { this.calls.get(toolCallId)?.controller.abort() }
  async approve(approvalId: string, decision: BrainApprovalDecision) {
    const pending = this.approvals.get(approvalId)
    if (!pending) throw new Error('This request is no longer waiting for approval')
    if (!decision || !['once', 'always', 'reject'].includes(decision.decision)) throw new Error('Invalid decision')
    if (decision.decision === 'reject') { pending.settle({ approved: false, how: 'rejected', note: typeof decision.note === 'string' ? decision.note.slice(0, 1000) : undefined }); return }
    if (decision.text !== undefined) {
      if (pending.request.kind !== 'text' || typeof decision.text !== 'string' || !decision.text.trim() || decision.text.length > SEND_TEXT_MAX) throw new Error('Invalid edited text')
      if (decision.text !== pending.request.text) { pending.settle({ approved: true, how: 'edited', text: decision.text }); return }
    }
    pending.settle({ approved: true, how: decision.decision })
  }
  dispose() {
    this.unsubscribe()
    for (const call of this.calls.values()) call.controller.abort()
    for (const pending of [...this.approvals.values()]) pending.settle({ approved: false, how: 'cancelled' })
    this.grants.clear(); this.listeners.clear()
  }

  async call(grantId: string, name: BrainToolName, args: unknown, toolCallId: string): Promise<unknown> {
    const grant = this.grants.get(grantId)
    if (!grant) throw new Error('Terminal access for this conversation ended; turn it on again')
    if (typeof toolCallId !== 'string' || !toolCallId || toolCallId.length > 200) throw new Error('Invalid tool call')
    if (this.calls.has(toolCallId)) throw new Error('This tool call is already running')
    const controller = new AbortController()
    this.calls.set(toolCallId, { grantId, controller })
    try {
      const input = object(args)
      switch (name) {
        case 'list_terminals': return await this.listTool(grant)
        case 'read_terminal': return await this.readTool(grant, input)
        case 'send_to_terminal': return await this.sendTool(grant, input, toolCallId, controller.signal)
        case 'send_keys': return await this.keysTool(grant, input, toolCallId, controller.signal)
        case 'wait_for_terminal': return await this.waitTool(grant, input, controller.signal)
        default: throw new Error('Unknown terminal tool')
      }
    } finally { this.calls.delete(toolCallId) }
  }

  private async visible(grant: Grant) {
    const all = await this.registry.list()
    return grant.scope === 'all' ? all : all.filter(terminal => (grant.scope as Set<string>).has(terminal.id))
  }
  private async target(grant: Grant, value: unknown) { return resolveTerminal(await this.visible(grant), value) }
  private summary(terminal: TerminalInfo) {
    const now = this.now()
    return {
      ref: terminal.ref, name: terminal.name, program: terminal.program, kind: terminal.kind, folder: terminal.directory, status: terminal.status,
      activity: terminal.activity, activity_seconds: ago(now, terminal.activityAt),
      ...(terminal.waitingFor ? { waiting_for: terminal.waitingFor } : {}),
      ...(terminal.lastCommand ? { last_command: { text: redactTerminalText(terminal.lastCommand.text), by: terminal.lastCommand.source === 'brain' ? 'you' : 'user',
        running: !terminal.lastCommand.endedAt, seconds: Math.round(((terminal.lastCommand.endedAt || now) - terminal.lastCommand.startedAt) / 1000) } } : {}),
      last_lines: terminal.tail.map(redactTerminalText),
    }
  }
  private async listTool(grant: Grant) {
    const terminals = await this.visible(grant)
    return { terminals: terminals.map(terminal => this.summary(terminal)), permission: grant.mode,
      ...(terminals.length ? {} : { note: 'No shared terminal is open. Ask the user to open one in the Terminal or Work view.' }) }
  }
  private async readTool(grant: Grant, input: Record<string, unknown>) {
    const target = await this.target(grant, input.terminal)
    const mode = input.mode === undefined ? 'new' : input.mode
    if (mode !== 'new' && mode !== 'screen' && mode !== 'tail') throw new Error('mode must be new, screen or tail')
    const lines = integer(input.lines, 1, READ_LINES_MAX, READ_LINES_DEFAULT, 'lines')
    const read = await this.registry.inspect(target.id, { mode, lines, maxChars: READ_CHARS_MAX, markerKey: 'b:' + grant.id })
    return { ...this.summary({ ...target, ...(read.info ? { waitingFor: undefined, ...read.info } : {}) }), text: redactTerminalText(read.text), lines: read.lines, truncated: read.truncated,
      ...(read.dropped ? { earlier_output_dropped: true } : {}), last_lines: undefined }
  }

  /** One supervisor write at a time per terminal. */
  private async locked<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) || Promise.resolve()
    const next = previous.catch(() => undefined).then(work)
    this.locks.set(id, next)
    try { return await next } finally { if (this.locks.get(id) === next) this.locks.delete(id) }
  }
  private async approval(grant: Grant, target: TerminalInfo, toolCallId: string, kind: 'text' | 'keys', text: string, keys: TerminalKey[] | undefined, submit: boolean, signal: AbortSignal): Promise<Outcome> {
    const { risks, reasons } = assessRisk({ kind, text, target, now: this.now() })
    if (!risks.length && (grant.mode === 'auto' || grant.always.has(target.id))) return { approved: true, how: 'auto' }
    const request: BrainApprovalRequest = { id: randomUUID(), grantId: grant.id, conversationId: grant.conversationId, toolCallId, createdAt: this.now(),
      terminal: { id: target.id, ref: target.ref, name: target.name, program: target.program, activity: target.activity, ...(target.waitingFor ? { waitingFor: target.waitingFor } : {}) },
      kind, text, ...(keys ? { keys } : {}), submit, risks, reasons }
    const outcome = await new Promise<Outcome>(resolve => {
      const timer = setTimeout(() => settle({ approved: false, how: 'timeout' }), this.options.approvalTimeout ?? 10 * 60 * 1000)
      const abort = () => settle({ approved: false, how: 'cancelled' })
      const settle = (value: Outcome) => {
        if (!this.approvals.has(request.id)) return
        clearTimeout(timer); signal.removeEventListener('abort', abort)
        this.approvals.delete(request.id)
        this.emit({ type: 'approval-closed', id: request.id })
        resolve(value)
      }
      this.approvals.set(request.id, { request, settle })
      signal.addEventListener('abort', abort, { once: true })
      this.emit({ type: 'approval', request })
      if (signal.aborted) abort()
    })
    // "Always" covers ordinary input to this terminal; risky input keeps asking.
    if (outcome.approved && outcome.how === 'always' && !risks.length) grant.always.add(target.id)
    return outcome
  }
  private refusal(outcome: Outcome & { approved: false }) {
    if (outcome.how === 'rejected') return { sent: false, rejected: true, ...(outcome.note ? { user_note: outcome.note } : {}), message: 'The user declined this input. Do not retry it unchanged; ask the user if unsure.' }
    if (outcome.how === 'timeout') return { sent: false, rejected: true, message: 'Nobody approved this input within 10 minutes; it was not sent.' }
    return { sent: false, cancelled: true, message: 'Cancelled before it was sent.' }
  }
  private async writable(grant: Grant, target: TerminalInfo) {
    if (grant.mode === 'read') return { sent: false, error: 'The user shared terminals read-only in this conversation. Tell the user what to type instead.' }
    if (target.status !== 'running') return { sent: false, error: target.ref + ' is not running (' + target.status + '). The user must restart it first.' }
    return undefined
  }
  private submitTarget(id: string, signal: AbortSignal): SubmitTarget {
    return {
      info: async () => { const info = await this.registry.get(id); if (!info) throw new Error('The terminal was closed'); return info },
      screen: async () => (await this.registry.inspect(id, { mode: 'screen', lines: READ_LINES_MAX })).text,
      write: (data, command) => this.registry.write(id, data, command),
      sleep: ms => this.sleep(ms, signal), now: this.now, platform: this.options.platform || process.platform, signal,
    }
  }
  private audit(grant: Grant, target: TerminalInfo, action: BrainAuditEntry['action'], text: string, approval: BrainAuditEntry['approval'], result: string) {
    void this.options.audit?.record({ at: new Date(this.now()).toISOString(), conversationId: grant.conversationId, terminal: target.id, ref: target.ref, program: target.program,
      action, text: redactTerminalText(text).slice(0, 4000), approval, result })
  }
  /** Output since the send, collected for up to `seconds` (a shell command returns early at its prompt). */
  private async collect(grant: Grant, id: string, seconds: number, signal: AbortSignal) {
    const end = this.now() + seconds * 1000
    while (this.now() < end) {
      await this.sleep(Math.min(250, end - this.now()), signal)
      const info = await this.registry.get(id)
      if (!info || info.status !== 'running') break
      if (info.program === 'shell' && info.atPrompt && info.lastCommand?.endedAt) break
      if (info.waitingFor) break
    }
    const read = await this.registry.inspect(id, { mode: 'new', lines: 120, maxChars: READ_CHARS_MAX, markerKey: 's:' + grant.id })
    const info = read.info
    return { output: redactTerminalText(read.text), ...(read.truncated ? { output_truncated: true } : {}), activity: info?.activity, ...(info?.waitingFor ? { waiting_for: info.waitingFor } : {}) }
  }
  private async sendTool(grant: Grant, input: Record<string, unknown>, toolCallId: string, signal: AbortSignal) {
    const target = await this.target(grant, input.terminal)
    const blocked = await this.writable(grant, target)
    if (blocked) return blocked
    if (typeof input.text !== 'string' || !cleanTerminalText(input.text).trim() || input.text.length > SEND_TEXT_MAX) throw new Error('text must be 1 to ' + SEND_TEXT_MAX + ' characters')
    if (input.submit !== undefined && typeof input.submit !== 'boolean') throw new Error('submit must be true or false')
    const submit = input.submit !== false
    const seconds = integer(input.wait_seconds, 0, 120, 5, 'wait_seconds')
    return this.locked(target.id, async () => {
      const current = await this.registry.get(target.id) || target
      const outcome = await this.approval(grant, current, toolCallId, 'text', input.text as string, undefined, submit, signal)
      if (!outcome.approved) { this.audit(grant, current, 'send', input.text as string, outcome.how, 'not sent'); return this.refusal(outcome) }
      const text = outcome.text ?? input.text as string
      // Remember where output stood, so the reply shows only what this input produced.
      await this.registry.inspect(target.id, { mode: 'new', lines: 1, markerKey: 's:' + grant.id })
      try {
        const result = await submitText(this.submitTarget(target.id, signal), text, submit)
        const collected = await this.collect(grant, target.id, seconds, signal).catch(error => { if (signal.aborted) throw error; return { output: '', activity: undefined } })
        this.audit(grant, current, 'send', text, outcome.how, result.started ? 'started' : submit ? 'not confirmed' : 'typed')
        return { sent: true, started: result.started, ...(outcome.how === 'edited' ? { edited_by_user: true, sent_text: redactTerminalText(text) } : {}),
          ...(result.retries ? { enter_retries: result.retries } : {}), ...(result.flattened ? { note: 'Line breaks were replaced by spaces (Codex on Windows cannot take pasted line breaks).' } : {}),
          ...(submit && !result.started ? { warning: 'The program did not visibly start. Read the screen before sending again.' } : {}), ...collected }
      } catch (error) {
        this.audit(grant, current, 'send', text, signal.aborted ? 'cancelled' : outcome.how, 'failed: ' + (error instanceof Error ? error.message : String(error)))
        throw error
      }
    })
  }
  private async keysTool(grant: Grant, input: Record<string, unknown>, toolCallId: string, signal: AbortSignal) {
    const target = await this.target(grant, input.terminal)
    const blocked = await this.writable(grant, target)
    if (blocked) return blocked
    if (!Array.isArray(input.keys) || !input.keys.length || input.keys.length > 10 || !input.keys.every(isTerminalKey)) throw new Error('keys must list 1 to 10 supported key names')
    const keys = input.keys as TerminalKey[]
    return this.locked(target.id, async () => {
      const current = await this.registry.get(target.id) || target
      const outcome = await this.approval(grant, current, toolCallId, 'keys', keys.join(' '), keys, false, signal)
      if (!outcome.approved) { this.audit(grant, current, 'keys', keys.join(' '), outcome.how, 'not sent'); return this.refusal(outcome) }
      await this.registry.inspect(target.id, { mode: 'new', lines: 1, markerKey: 's:' + grant.id })
      await pressKeys(this.submitTarget(target.id, signal), keys)
      this.audit(grant, current, 'keys', keys.join(' '), outcome.how, 'sent')
      return { sent: true, ...await this.collect(grant, target.id, 2, signal) }
    })
  }
  private async waitTool(grant: Grant, input: Record<string, unknown>, signal: AbortSignal) {
    if (!Array.isArray(input.terminals) || !input.terminals.length || input.terminals.length > 8) throw new Error('terminals must list 1 to 8 terminals')
    const visible = await this.visible(grant)
    const targets = [...new Map(input.terminals.map(value => { const terminal = resolveTerminal(visible, value); return [terminal.id, terminal] as const })).values()]
    const until = input.until === undefined ? 'any' : input.until
    if (until !== 'any' && until !== 'all') throw new Error('until must be any or all')
    const timeout = integer(input.timeout_seconds, 5, WAIT_SECONDS_MAX, 120, 'timeout_seconds')
    const { results, timedOut } = await waitForTerminals(targets.map(terminal => terminal.id), until, timeout * 1000, {
      info: async id => (await this.visible(grant)).find(terminal => terminal.id === id), sleep: ms => this.sleep(ms, signal), now: this.now, signal,
    })
    return { timed_out: timedOut, results: results.map(result => {
      const terminal = result.info || targets.find(item => item.id === result.id)!
      return { ...this.summary(terminal), ready: result.ready, reason: result.reason }
    }) }
  }
}
