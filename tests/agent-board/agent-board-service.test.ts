import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { AgentBoard } from '../../src/main/agentBoard/service.ts'
import type { AgentCard, BoardSnapshot } from '../../src/shared/agentBoard.ts'
import type { TerminalInfo } from '../../src/shared/terminalBrain.ts'

const line = (record: object) => JSON.stringify(record) + '\n'
const ask = (uuid: string, text: string) => line({ type: 'user', uuid, entrypoint: 'cli', timestamp: new Date().toISOString(), message: { role: 'user', content: text } })
const reply = (text: string) => line({ type: 'assistant', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } })

function terminal(id: string, extra: Partial<TerminalInfo> = {}): TerminalInfo {
  return {
    id, ref: 'T1', name: 'Claude', source: 'claude', kind: 'claude', directory: 'C:\\work\\api', status: 'running',
    activity: 'idle', activityAt: 0, program: 'claude', title: '', altScreen: false, bracketedPaste: false, applicationCursor: false, atPrompt: false,
    lastOutputAt: 0, lastUserInputAt: 0, tail: [], ...extra,
  }
}

async function setup(t: import('node:test').TestContext, terminals: TerminalInfo[], options: { focused?: boolean } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agent-board-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let listener: ((event: { type: string; terminal?: TerminalInfo; terminals?: TerminalInfo[] }) => void) | undefined
  let current = terminals
  const notices: Array<{ card: AgentCard; title: string; sound: boolean }> = []
  let snapshot: BoardSnapshot | undefined
  const board = new AgentBoard({
    registry: { list: async () => current, onEvent: next => { listener = next; return () => { listener = undefined } } },
    workspaces: async () => [{ id: 'api', path: 'C:\\work\\api', name: 'API' }],
    file: path.join(root, 'board.json'),
    emit: next => { snapshot = next },
    notify: (card, text, sound) => notices.push({ card, title: text.title, sound }),
    beep: () => notices.push({ card: undefined as never, title: 'beep', sound: true }),
    focused: () => options.focused ?? false,
    chinese: () => false,
    pollInterval: 20,
  })
  t.after(() => board.dispose())
  return {
    root, board, notices,
    snapshot: () => snapshot,
    push(next: TerminalInfo[]) { current = next; listener?.({ type: 'terminals', terminals: next }) },
    activity(next: TerminalInfo) { current = current.map(item => item.id === next.id ? next : item); listener?.({ type: 'activity', terminal: next }) },
  }
}
async function until<T>(read: () => T | undefined | Promise<T | undefined>, what: string): Promise<T> {
  const end = Date.now() + 3000
  for (;;) {
    const value = await read()
    if (value) return value
    if (Date.now() > end) throw new Error('Timed out waiting for ' + what)
    await new Promise(resolve => setTimeout(resolve, 15))
  }
}
const cardOf = (env: { snapshot: () => BoardSnapshot | undefined }, id: string) => env.snapshot()?.cards.find(card => card.id === id)

test('a Claude Code conversation: review, done, and a new turn reopens it; done is kept across restarts', async t => {
  const id = randomUUID(), conversation = randomUUID()
  const home = await mkdtemp(path.join(os.tmpdir(), 'agent-board-claude-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const log = path.join(home, 'projects', 'C--work-api', conversation + '.jsonl')
  await mkdir(path.dirname(log), { recursive: true })
  await writeFile(log, ask('u1', 'Fix the login') + reply('Fixed it.'))
  const env = await setup(t, [terminal(id, { conversation: { agent: 'claude', id: conversation, home } })])
  await env.board.start()
  await env.board.setSettings({ notifications: true, sound: true, quiet: [] })

  let card = await until(() => cardOf(env, id)?.status === 'review' ? cardOf(env, id) : undefined, 'review')
  assert.equal(card.headline, 'Fixed it.'); assert.equal(card.workspaceId, 'api'); assert.equal(card.signal, 'transcript')
  assert.equal(env.notices.length, 0, 'what was already finished at start is not news')

  await env.board.markDone(id)
  card = await until(() => cardOf(env, id)?.status === 'done' ? cardOf(env, id) : undefined, 'done')

  await appendFile(log, ask('u2', 'Now the signup page'))
  card = await until(() => cardOf(env, id)?.status === 'running' ? cardOf(env, id) : undefined, 'running')
  assert.equal(card.headline, 'Now the signup page')
  await assert.rejects(env.board.markDone(id), /still working/)
  await appendFile(log, reply('Signup fixed.'))
  card = await until(() => cardOf(env, id)?.status === 'review' ? cardOf(env, id) : undefined, 'review again')
  assert.equal(env.notices.length, 1); assert.equal(env.notices[0].title, 'Claude Code finished a turn for you to review')
  assert.equal(env.notices[0].sound, false, 'a finished turn does not ring; only questions and errors do')

  await env.board.markDone(id)
  env.board.dispose()
  const saved = await until(async () => {
    const text = await readFile(path.join(env.root, 'board.json'), 'utf8').catch(() => '')
    const value = text ? JSON.parse(text) : undefined
    return value?.outcomes?.['claude:' + conversation]?.turnKey === 'u2' ? value : undefined
  }, 'saved outcome')
  assert.equal(saved.settings.notifications, true)

  // After a restart the same turn is still done.
  const again = await setup(t, [terminal(id, { conversation: { agent: 'claude', id: conversation, home } })])
  await writeFile(path.join(again.root, 'board.json'), JSON.stringify(saved))
  await again.board.start()
  await until(() => cardOf(again, id)?.status === 'done' ? true : undefined, 'done after restart')
})

test('hooks: a permission prompt shows at once and is announced; a quiet workspace or a focused window stays silent', async t => {
  const id = randomUUID(), conversation = randomUUID()
  const env = await setup(t, [terminal(id, { conversation: { agent: 'claude', id: conversation, home: path.join(os.tmpdir(), 'no-such-claude-home') } })])
  await env.board.start()
  await env.board.setSettings({ notifications: true, sound: true, quiet: [] })
  await until(() => cardOf(env, id), 'card')
  env.board.hook(id, { hook_event_name: 'UserPromptSubmit', session_id: conversation, prompt: 'Deploy' })
  await until(() => cardOf(env, id)?.status === 'running' ? true : undefined, 'running')
  env.board.hook(undefined, { hook_event_name: 'PermissionRequest', session_id: conversation, tool_name: 'Bash', tool_input: { command: 'npm publish' } })
  const card = await until(() => cardOf(env, id)?.status === 'waiting' ? cardOf(env, id) : undefined, 'waiting')
  assert.equal(card.headline, 'Approve Bash: npm publish'); assert.equal(card.signal, 'hook')
  assert.deepEqual(env.notices.map(item => [item.title, item.sound]), [['Claude Code needs your answer', true]])
  await assert.rejects(env.board.markDone(id), /waiting for your answer/)

  env.board.hook(id, { hook_event_name: 'PostToolUse', session_id: conversation, tool_name: 'Bash' })
  await until(() => cardOf(env, id)?.status === 'running' ? true : undefined, 'running again')
  await env.board.setSettings({ notifications: true, sound: false, quiet: ['api'] })
  env.board.hook(id, { hook_event_name: 'Stop', session_id: conversation, last_assistant_message: 'Published.' })
  const quiet = await until(() => cardOf(env, id)?.status === 'review' ? cardOf(env, id) : undefined, 'review')
  assert.equal(quiet.quiet, true)
  assert.equal(env.notices.length, 1, 'quiet workspace: no notification')
})

test('a focused window gets no notification; a closed terminal leaves the board; an exited agent is stopped, not running', async t => {
  const id = randomUUID(), other = randomUUID()
  const env = await setup(t, [terminal(id, { source: 'shell', program: 'codex', name: 'pwsh' }), terminal(other, { source: 'shell', program: 'unknown' as never, name: 'pwsh' })], { focused: true })
  await env.board.start()
  await env.board.setSettings({ notifications: true, sound: false, quiet: [] })
  await until(() => cardOf(env, id), 'card')
  assert.equal(cardOf(env, other), undefined, 'a terminal without an agent has no card')

  env.activity(terminal(id, { source: 'shell', program: 'codex', activity: 'working', activityAt: Date.now(), tail: ['Working (3s)'] }))
  await until(() => cardOf(env, id)?.status === 'running' ? true : undefined, 'running from the screen')
  env.activity(terminal(id, { source: 'shell', program: 'codex', activity: 'waiting', waitingFor: 'approval', activityAt: Date.now() }))
  const waiting = await until(() => cardOf(env, id)?.status === 'waiting' ? cardOf(env, id) : undefined, 'waiting from the screen')
  assert.equal(waiting.headline, 'Waiting for your approval'); assert.equal(waiting.agent, 'codex')
  assert.equal(env.notices.length, 0, 'the user is looking at the window')

  env.push([terminal(id, { source: 'shell', program: 'codex', activity: 'waiting', status: 'exited', activityAt: Date.now() }), terminal(other, { source: 'shell', program: 'unknown' as never })])
  const stopped = await until(() => cardOf(env, id)?.status === 'paused' ? cardOf(env, id) : undefined, 'paused')
  assert.equal(stopped.running, false)
  env.push([terminal(other, { source: 'shell', program: 'unknown' as never })])
  await until(() => env.snapshot()?.cards.length === 0 ? true : undefined, 'empty board')
})
