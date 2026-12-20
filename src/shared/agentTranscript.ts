/**
 * Turn state from coding agents' own records: Claude Code's conversation log (`<config>/projects/<folder>/<id>.jsonl`)
 * and its hooks, and Codex's rollout (`<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-…-<id>.jsonl`). Each record moves the
 * turn; the reducers never throw on unknown or malformed records.
 *
 * Adapted from majiayu000/fibo (MIT): crates/fibo-host/src/agents/claude.rs, crates/fibo-host/src/agents/codex.rs,
 * crates/fibo-host/src/content/mod.rs (`hook_event`, the completed-while-waiting guard), content/result.rs,
 * content/hook_question.rs. Re-implemented in TypeScript; see ref/README.md.
 */
import type { AgentTurn } from './agentBoard'

export interface TranscriptState {
  turn: AgentTurn
  turnKey: string
  /** Time of the record that last moved the turn. */
  at: number
  /** A hook's question is cleared only by a later record, a tool result or another hook. */
  waitingFrom?: 'transcript' | 'hook'
  signal: 'transcript' | 'hook'
  question: string
  error: string
  /** The user's latest request. */
  lastAsk: string
  /** The agent's answer of the last finished turn. */
  lastReply: string
  /** The agent's latest text in the running turn, kept until the turn ends. */
  pending: string
  /** A run without a person at the keyboard (`claude -p`, SDK, `codex exec`, sub-agents): not on the board. */
  hidden: boolean
}
export const EMPTY_TRANSCRIPT: TranscriptState = { turn: 'unknown', turnKey: '', at: 0, signal: 'transcript', question: '', error: '', lastAsk: '', lastReply: '', pending: '', hidden: false }

const LIMITS = { question: 500, error: 600, ask: 500, reply: 1400 }
const clip = (text: string, limit: number) => { const value = text.trim(); return value.length > limit ? value.slice(0, limit - 1) + '…' : value }
const record = (value: unknown): Record<string, any> | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : undefined
const string = (value: unknown) => typeof value === 'string' ? value : ''
const time = (value: unknown, fallback: number) => { const parsed = typeof value === 'string' ? Date.parse(value) : NaN; return Number.isFinite(parsed) ? parsed : fallback }

/** Text of a message's content: a string, or the text parts of a block list. */
export function contentText(content: unknown, types: readonly string[] = ['text']): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(block => record(block)).filter(block => block && types.includes(block.type)).map(block => string(block!.text)).filter(Boolean).join('\n')
}

const QUESTION_TOOLS = /^(?:AskUserQuestion|ExitPlanMode)$|request_user_input(?:_async)?$/
/** `【header】question（a / b）` for each question an agent asks through a tool. */
export function questionText(tool: string, input: unknown): string {
  const value = record(input)
  if (tool === 'ExitPlanMode') {
    const plan = string(value?.plan).split('\n').map(line => line.replace(/^#+\s*/, '').trim()).find(Boolean)
    return plan ? 'Plan: ' + plan : 'Plan ready for approval'
  }
  const questions = Array.isArray(value?.questions) ? value!.questions : value?.question ? [value] : []
  const lines = questions.map(item => record(item)).filter(Boolean).map(item => {
    const options = Array.isArray(item!.options) ? item!.options.map((option: unknown) => typeof option === 'string' ? option : string(record(option)?.label)).filter(Boolean) : []
    return (item!.header ? '【' + string(item!.header) + '】' : '') + string(item!.question) + (options.length ? '（' + options.join(' / ') + '）' : '')
  }).filter(line => line.trim())
  return lines.join('\n') || tool
}

/** A completed turn does not end a question the user has not answered yet. */
const complete = (state: TranscriptState, at: number, signal: TranscriptState['signal'], reply?: string): TranscriptState => {
  const lastReply = clip(reply || state.pending || '', LIMITS.reply) || state.lastReply
  if (state.turn === 'waiting' && state.question) return { ...state, lastReply, pending: '' }
  return { ...state, turn: 'completed', at, signal, question: '', waitingFrom: undefined, lastReply, pending: '' }
}
const waiting = (state: TranscriptState, at: number, signal: TranscriptState['signal'], question: string): TranscriptState =>
  ({ ...state, turn: 'waiting', at, signal, waitingFrom: signal, question: clip(question, LIMITS.question) })
const started = (state: TranscriptState, at: number, signal: TranscriptState['signal'], key: string, ask?: string): TranscriptState =>
  ({ ...state, turn: 'running', turnKey: key, at, signal, waitingFrom: undefined, question: '', error: '', pending: '', ...(ask !== undefined ? { lastAsk: clip(ask, LIMITS.ask) } : {}) })
/** A question raised by a hook stays until something newer answers it. */
const heldByHook = (state: TranscriptState, at: number) => state.turn === 'waiting' && state.waitingFrom === 'hook' && at <= state.at

const APPROVAL_TEXT = /requires approval|haven't granted|waiting for approval/i
const LOCAL_COMMAND = /^\s*<(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat)>/

/** One line of a Claude Code conversation log. */
export function applyClaudeRecord(state: TranscriptState, value: unknown, now: number): TranscriptState {
  const item = record(value)
  if (!item || item.isSidechain === true || (typeof item.agentId === 'string' && item.agentId)) return state
  const entry = string(item.entrypoint)
  const hidden = state.hidden || /sdk|print/i.test(entry) || entry === 'hook' || item.isNonInteractive === true || item.isInteractive === false
  const at = time(item.timestamp, now)
  const base = hidden === state.hidden ? state : { ...state, hidden }
  if (heldByHook(base, at)) return base
  const message = record(item.message)
  if (item.type === 'user') {
    if (item.isMeta === true || item.isCompactSummary === true) return base
    const content = message?.content
    const results = Array.isArray(content) ? content.map(block => record(block)).filter(block => block?.type === 'tool_result') : []
    if (results.length) {
      for (const result of results) {
        const output = contentText(result!.content)
        if (result!.is_error === true && APPROVAL_TEXT.test(output)) return waiting(base, at, 'transcript', clip(output, LIMITS.question))
      }
      return base.turn === 'waiting' ? { ...base, turn: 'running', at, signal: 'transcript', question: '', waitingFrom: undefined } : base
    }
    const text = contentText(content)
    if (!text.trim() || LOCAL_COMMAND.test(text)) return base
    if (text.startsWith('[Request interrupted by user')) return { ...base, turn: 'interrupted', at, signal: 'transcript', question: '', waitingFrom: undefined }
    return started(base, at, 'transcript', string(item.uuid) || 'u:' + at, text)
  }
  if (item.type === 'assistant') {
    if (item.isApiErrorMessage === true) return { ...base, turn: 'error', at, signal: 'transcript', error: clip(contentText(message?.content) || 'API error', LIMITS.error), question: '', waitingFrom: undefined }
    const blocks = Array.isArray(message?.content) ? message!.content.map((block: unknown) => record(block)).filter(Boolean) as Record<string, any>[] : []
    const said = contentText(message?.content)
    let next = said.trim() ? { ...base, pending: said } : base
    const ask = blocks.find(block => block.type === 'tool_use' && QUESTION_TOOLS.test(string(block.name)))
    if (ask) next = waiting(next, at, 'transcript', questionText(string(ask.name), ask.input))
    const stop = string(message?.stop_reason)
    if (stop === 'end_turn' || stop === 'stop_sequence') next = complete(next, at, 'transcript', said)
    return next
  }
  if (item.type === 'system' && (item.subtype === 'turn_duration' || item.subtype === 'stop')) {
    return base.turn === 'running' || base.turn === 'waiting' ? complete(base, at, 'transcript') : base
  }
  return base
}

const NOTIFY_WAITING = new Set(['permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog', 'agent_needs_input'])
/** One Claude Code hook call (its JSON input). Hooks from sub-agents do not move the parent's turn. */
export function applyClaudeHook(state: TranscriptState, value: unknown, now: number): TranscriptState {
  const hook = record(value)
  if (!hook || (typeof hook.agent_id === 'string' && hook.agent_id)) return state
  const event = string(hook.hook_event_name)
  if (event === 'PermissionRequest') {
    const tool = string(hook.tool_name)
    if (QUESTION_TOOLS.test(tool)) return waiting(state, now, 'hook', questionText(tool, hook.tool_input))
    const input = record(hook.tool_input)
    const detail = string(input?.command) || string(input?.file_path) || string(input?.url)
    return waiting(state, now, 'hook', (tool ? 'Approve ' + tool : 'Approval needed') + (detail ? ': ' + detail.split('\n')[0] : ''))
  }
  if (event === 'Notification') return NOTIFY_WAITING.has(string(hook.notification_type)) ? waiting(state, now, 'hook', string(hook.message) || 'Needs your input') : state
  if (event === 'UserPromptSubmit') return state.turn === 'running' || state.turn === 'waiting' ? state : started(state, now, 'hook', 'h:' + now, string(hook.prompt))
  if (event === 'PostToolUse' || event === 'PostToolUseFailure') return state.turn === 'waiting' && state.waitingFrom === 'hook' ? { ...state, turn: 'running', at: now, signal: 'hook', question: '', waitingFrom: undefined } : state
  if (event === 'Stop') return state.turn === 'running' || state.turn === 'waiting' ? complete(state, now, 'hook', string(hook.last_assistant_message)) : state
  if (event === 'StopFailure') return { ...state, turn: 'error', at: now, signal: 'hook', error: clip(string(hook.error) || string(hook.message) || 'The turn failed', LIMITS.error), question: '', waitingFrom: undefined }
  if (event === 'SessionEnd') return state.turn === 'running' || state.turn === 'waiting' ? { ...state, turn: 'interrupted', at: now, signal: 'hook', question: '', waitingFrom: undefined } : state
  return state
}

const CODEX_QUESTIONS = new Set(['approval_request', 'permission_request', 'request_user_input', 'request_user_input_async', 'exec_approval_request', 'apply_patch_approval_request'])
function codexQuestion(payload: Record<string, any>): string {
  const questions = Array.isArray(payload.questions) ? payload.questions : []
  const asked = questions.map((item: unknown) => string(record(item)?.question)).filter(Boolean).join('\n')
  const command = Array.isArray(payload.command) ? payload.command.filter((word: unknown) => typeof word === 'string').join(' ') : string(payload.command)
  return string(payload.question_summary) || asked || string(payload.question) || string(payload.reason) || (command ? 'Run: ' + command : payload.type === 'apply_patch_approval_request' ? 'Apply changes' : 'Needs your approval')
}
/** Text of a Codex response item (`output_text` / `input_text` parts). */
const codexText = (content: unknown) => contentText(content, ['output_text', 'input_text', 'text'])

/** One line of a Codex rollout. */
export function applyCodexRecord(state: TranscriptState, value: unknown, now: number): TranscriptState {
  const item = record(value)
  const payload = record(item?.payload)
  if (!item || !payload) return state
  const at = time(item.timestamp, now)
  if (item.type === 'session_meta') {
    const source = payload.source
    // Sub-agents, `codex exec` and the SDK write the same kind of file.
    const interactive = (source === 'cli' || source === 'vscode') && (payload.thread_source === undefined || payload.thread_source === 'user')
    return interactive === !state.hidden ? state : { ...state, hidden: !interactive }
  }
  if (item.type === 'event_msg') {
    const type = string(payload.type)
    if (type === 'task_started' || type === 'turn_started') return started(state, at, 'transcript', string(payload.turn_id) || 't:' + at)
    if (type === 'task_complete' || type === 'task_completed' || type === 'turn_completed') {
      const failure = typeof payload.error === 'string' ? payload.error : string(record(payload.error)?.message)
      if (failure.trim()) return { ...state, turn: 'error', at, signal: 'transcript', error: clip(failure, LIMITS.error), question: '', waitingFrom: undefined, pending: '' }
      return complete(state, at, 'transcript', string(payload.last_agent_message))
    }
    if (type === 'turn_aborted') return { ...state, turn: 'interrupted', at, signal: 'transcript', question: '', waitingFrom: undefined }
    if (type === 'user_message') return { ...state, lastAsk: clip(string(payload.message), LIMITS.ask) }
    if (type === 'agent_message') { const said = string(payload.message); return said.trim() ? { ...state, pending: said } : state }
    if (CODEX_QUESTIONS.has(type)) return waiting(state, at, 'transcript', codexQuestion(payload))
    if (type === 'error' || type === 'turn_failed') {
      const failure = string(payload.message) || string(record(payload.error)?.message) || string(payload.error)
      return { ...state, turn: 'error', at, signal: 'transcript', error: clip(failure || 'The turn failed', LIMITS.error), question: '', waitingFrom: undefined }
    }
    return state
  }
  if (item.type === 'response_item') {
    const type = string(payload.type)
    if (type === 'message' && payload.role === 'assistant' && (payload.phase === 'final_answer' || payload.channel === 'final')) {
      const said = codexText(payload.content)
      return said.trim() ? { ...state, pending: said } : state
    }
    if ((type === 'function_call_output' || type === 'custom_tool_call_output') && state.turn === 'waiting') return { ...state, turn: 'running', at, signal: 'transcript', question: '', waitingFrom: undefined }
  }
  return state
}

/** Apply each complete line of a log chunk; malformed lines (still being written, or damaged) are skipped. */
export function applyLines(state: TranscriptState, lines: string[], apply: (state: TranscriptState, value: unknown, now: number) => TranscriptState, now: number): TranscriptState {
  let next = state
  for (const line of lines) {
    if (!line.trim()) continue
    let value: unknown
    try { value = JSON.parse(line) } catch { continue }
    next = apply(next, value, now)
  }
  return next
}
