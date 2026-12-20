import test from 'node:test'
import assert from 'node:assert/strict'
import { applyClaudeHook, applyClaudeRecord, applyCodexRecord, applyLines, EMPTY_TRANSCRIPT, questionText } from '../../src/shared/agentTranscript.ts'

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 19, 8, 0, seconds)).toISOString()
const claude = (records: unknown[]) => records.reduce((state, record) => applyClaudeRecord(state as typeof EMPTY_TRANSCRIPT, record, 0), EMPTY_TRANSCRIPT) as typeof EMPTY_TRANSCRIPT
const codex = (records: unknown[]) => records.reduce((state, record) => applyCodexRecord(state as typeof EMPTY_TRANSCRIPT, record, 0), EMPTY_TRANSCRIPT) as typeof EMPTY_TRANSCRIPT
const user = (text: unknown, seconds: number, extra: object = {}) => ({ type: 'user', uuid: 'u' + seconds, timestamp: at(seconds), entrypoint: 'cli', message: { role: 'user', content: text }, ...extra })
const assistant = (content: unknown[], seconds: number, stop: string | null = null) => ({ type: 'assistant', timestamp: at(seconds), message: { role: 'assistant', content, stop_reason: stop } })

test('Claude Code: a request runs, a question waits, the answer runs on, the end of the turn waits for review', () => {
  let state = claude([user('Fix the login', 1)])
  assert.equal(state.turn, 'running'); assert.equal(state.turnKey, 'u1'); assert.equal(state.lastAsk, 'Fix the login')
  state = applyClaudeRecord(state, assistant([{ type: 'tool_use', name: 'AskUserQuestion', input: { questions: [{ header: 'Scope', question: 'Which page?', options: [{ label: 'Login' }, { label: 'Signup' }] }] } }], 2, 'tool_use'), 0)
  assert.equal(state.turn, 'waiting'); assert.equal(state.question, '【Scope】Which page?（Login / Signup）')
  state = applyClaudeRecord(state, user([{ type: 'tool_result', tool_use_id: 'x', content: 'Login' }], 3), 0)
  assert.equal(state.turn, 'running'); assert.equal(state.question, ''); assert.equal(state.turnKey, 'u1', 'a tool result is not a new request')
  state = applyClaudeRecord(state, assistant([{ type: 'text', text: 'Fixed the login form.' }], 4, 'end_turn'), 0)
  assert.equal(state.turn, 'completed'); assert.equal(state.lastReply, 'Fixed the login form.')
})

test('Claude Code: interruptions, refused approvals, errors and the turn end record', () => {
  assert.equal(claude([user('go', 1), user([{ type: 'text', text: '[Request interrupted by user for tool use]' }], 2)]).turn, 'interrupted')
  const refused = claude([user('go', 1), user([{ type: 'tool_result', is_error: true, content: [{ type: 'text', text: 'This command requires approval' }] }], 2)])
  assert.equal(refused.turn, 'waiting'); assert.match(refused.question, /requires approval/)
  const failed = claude([user('go', 1), { type: 'assistant', isApiErrorMessage: true, timestamp: at(2), message: { content: [{ type: 'text', text: 'API Error: 529 overloaded' }] } }])
  assert.equal(failed.turn, 'error'); assert.match(failed.error, /overloaded/)
  // Some versions stream the reply without a stop reason and end the turn with a system record.
  const ended = claude([user('go', 1), assistant([{ type: 'text', text: 'All set.' }], 2), { type: 'system', subtype: 'turn_duration', timestamp: at(3) }])
  assert.equal(ended.turn, 'completed'); assert.equal(ended.lastReply, 'All set.')
})

test('Claude Code: meta records, slash commands, sub-agents and print runs never start a turn', () => {
  assert.equal(claude([user('<command-name>/model</command-name>', 1)]).turn, 'unknown')
  assert.equal(claude([user('Caveat: …', 1, { isMeta: true })]).turn, 'unknown')
  assert.equal(claude([user('side work', 1, { isSidechain: true })]).turn, 'unknown')
  assert.equal(claude([user('hi', 1, { entrypoint: 'sdk-cli' })]).hidden, true)
  assert.equal(claude([user('hi', 1)]).hidden, false)
})

test('Claude Code hooks: a permission prompt waits until a tool runs; older log lines cannot clear it', () => {
  let state = claude([user('deploy', 1)])
  state = applyClaudeHook(state, { hook_event_name: 'PermissionRequest', session_id: 's', tool_name: 'Bash', tool_input: { command: 'npm publish\n--tag next' } }, Date.parse(at(5)))
  assert.equal(state.turn, 'waiting'); assert.equal(state.question, 'Approve Bash: npm publish'); assert.equal(state.signal, 'hook')
  state = applyClaudeRecord(state, assistant([{ type: 'tool_use', name: 'Bash', input: {} }], 4, 'tool_use'), 0)
  assert.equal(state.turn, 'waiting', 'a line written before the prompt does not answer it')
  state = applyClaudeHook(state, { hook_event_name: 'Stop' }, Date.parse(at(6)))
  assert.equal(state.turn, 'waiting', 'a question stays open when the turn reports its end')
  state = applyClaudeHook(state, { hook_event_name: 'PostToolUse', tool_name: 'Bash' }, Date.parse(at(7)))
  assert.equal(state.turn, 'running')
  state = applyClaudeHook(state, { hook_event_name: 'Stop', last_assistant_message: 'Published.' }, Date.parse(at(8)))
  assert.equal(state.turn, 'completed'); assert.equal(state.lastReply, 'Published.')
  state = applyClaudeHook(state, { hook_event_name: 'UserPromptSubmit', prompt: 'next' }, Date.parse(at(9)))
  assert.equal(state.turn, 'running'); assert.notEqual(state.turnKey, 'u1', 'a new turn has a new key at once')
  assert.equal(applyClaudeHook(state, { hook_event_name: 'Notification', notification_type: 'idle_prompt' }, 0), state, 'an idle reminder is not a question')
  assert.equal(applyClaudeHook(state, { hook_event_name: 'PermissionRequest', agent_id: 'sub', tool_name: 'Bash' }, 0), state, 'sub-agent hooks are ignored')
  assert.equal(applyClaudeHook(state, { hook_event_name: 'StopFailure', error: 'rate limited' }, 1).turn, 'error')
})

test('Codex rollouts: turns, approvals, final answers, failures; exec runs are hidden', () => {
  const meta = { type: 'session_meta', timestamp: at(0), payload: { id: 'x', cwd: 'C:\\w', source: 'cli' } }
  const event = (payload: object, seconds: number) => ({ type: 'event_msg', timestamp: at(seconds), payload })
  let state = codex([meta, event({ type: 'task_started', turn_id: 't1' }, 1), event({ type: 'user_message', message: 'Add tests' }, 1)])
  assert.equal(state.turn, 'running'); assert.equal(state.turnKey, 't1'); assert.equal(state.lastAsk, 'Add tests'); assert.equal(state.hidden, false)
  state = applyCodexRecord(state, event({ type: 'exec_approval_request', command: ['npm', 'test'] }, 2), 0)
  assert.equal(state.turn, 'waiting'); assert.equal(state.question, 'Run: npm test')
  state = applyCodexRecord(state, { type: 'response_item', timestamp: at(3), payload: { type: 'function_call_output', call_id: 'c', output: 'ok' } }, 0)
  assert.equal(state.turn, 'running')
  state = applyCodexRecord(state, { type: 'response_item', timestamp: at(4), payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Tests added.' }] } }, 0)
  state = applyCodexRecord(state, event({ type: 'task_complete' }, 5), 0)
  assert.equal(state.turn, 'completed'); assert.equal(state.lastReply, 'Tests added.')
  assert.equal(applyCodexRecord(state, event({ type: 'task_complete', error: { message: 'usage limit reached' } }, 6), 0).turn, 'error')
  assert.equal(applyCodexRecord(state, event({ type: 'turn_aborted' }, 6), 0).turn, 'interrupted')
  assert.equal(codex([{ ...meta, payload: { ...meta.payload, source: 'exec' } }]).hidden, true)
  assert.equal(codex([{ ...meta, payload: { ...meta.payload, source: { subagent: { thread_spawn: {} } } } }]).hidden, true)
})

test('log lines: damaged or half-written lines are skipped', () => {
  const state = applyLines(EMPTY_TRANSCRIPT, ['{"type":"user","uuid":"a","message":{"content":"hi"}}', '{"type":"assis', '', 'null'], applyClaudeRecord, 5)
  assert.equal(state.turn, 'running'); assert.equal(state.at, 5)
  assert.equal(questionText('ExitPlanMode', { plan: '# Rename the API\n\nSteps…' }), 'Plan: Rename the API')
})
