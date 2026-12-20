import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DirectAgents, directInstructions, historyEntries, type DirectScope } from '../../src/main/agents/directAgent.ts'
import type { ChatMessage } from '../../src/main/agents/builtinRunner.ts'
import type { AgentResult, AgentRunner, AgentTurn } from '../../src/main/agents/runner.ts'
import { readDirectAgentInput } from '../../src/shared/directAgent.ts'

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean, label: string) {
  for (let index = 0; index < 400; index++) { if (check()) return; await wait(5) }
  assert.fail('Timed out waiting for ' + label)
}
const SESSION = '11111111-2222-3333-4444-555555555555'

/** A built-in runner whose turns the test drives. */
function fakeRunner() {
  const turns: Array<{ turn: AgentTurn; finish: (result: Partial<AgentResult>) => void }> = []
  const runner: AgentRunner = {
    kind: 'builtin', program: async () => ({ kind: 'builtin', available: true, path: '' }),
    run: turn => new Promise<AgentResult>((resolve, reject) => {
      turn.signal.addEventListener('abort', () => reject(new Error('Stopped')), { once: true })
      turns.push({ turn, finish: result => resolve({ sessionId: result.sessionId ?? SESSION, text: result.text ?? '', error: result.error ?? '' }) })
    }),
  }
  return { runner, turns }
}
async function setup(commands = true, saved: ChatMessage[] = []) {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'dwm-direct-')))
  const scope: DirectScope = { folders: [{ label: 'project', writable: true }], projects: [{ key: 'project', path: folder, writable: true }], commands }
  const { runner, turns } = fakeRunner()
  const changes: string[] = [], reads: string[] = []
  const agents = new DirectAgents({ runner, resolve: async () => scope, read: async id => { reads.push(id); return saved }, onChange: session => changes.push(session), now: () => 1 })
  return { folder, agents, turns, changes, reads, cleanup: async () => { await agents.dispose(); await rm(folder, { recursive: true, force: true }) } }
}
const input = (message: string, extra: Record<string, unknown> = {}) => ({ session: 'tab-1', workspaceId: 'w1', groupId: '', accessScope: 'group', relativePath: '', account: 'app', model: 'opencode-free/big-pickle', sessionId: '', message, ...extra })

test('a direct turn runs the built-in agent on the tab\'s model with the folder tools and keeps its log and session', async () => {
  const { agents, turns, changes, cleanup } = await setup()
  try {
    const started = await agents.send(input('List the files'))
    assert.equal(started.status, 'running')
    assert.deepEqual(started.entries.map(entry => [entry.kind, entry.text]), [['user', 'List the files']])
    await until(() => turns.length === 1, 'the turn')
    const { turn } = turns[0]
    assert.equal(turn.model, 'opencode-free/big-pickle')
    assert.equal(turn.account, 'app')
    assert.equal(turn.native, 'none')
    assert.ok(turn.tools.some(tool => tool.name === 'run_command') && turn.tools.some(tool => tool.name === 'write_file'))
    assert.match(turn.instructions, /project = project \(read and write\)/)
    await assert.rejects(agents.send(input('Again')), /still working/)
    turn.onEvent({ type: 'partial', text: 'Two files' })
    turn.onEvent({ type: 'partial', text: '' })
    turn.onEvent({ type: 'text', text: 'Two files: a, b' })
    turns[0].finish({ sessionId: SESSION })
    await until(() => agents.state('tab-1').status === 'done', 'the end of the turn')
    const state = agents.state('tab-1')
    assert.equal(state.sessionId, SESSION)
    assert.deepEqual(state.entries.map(entry => entry.kind), ['user', 'text'])
    assert.ok(changes.includes('tab-1'))
  } finally { await cleanup() }
})

test('a command waits for the user: declined it is not run, allowed it runs, and stopping ends the wait', async () => {
  const { agents, turns, cleanup } = await setup()
  try {
    await agents.send(input('Run the tests'))
    await until(() => turns.length === 1, 'the turn')
    const command = turns[0].turn.tools.find(tool => tool.name === 'run_command')!
    const signal = new AbortController().signal
    const declined = command.run({ project: 'project', command: 'echo declined' }, signal)
    await until(() => !!agents.state('tab-1').approval, 'the approval')
    const asked = agents.state('tab-1').approval!
    assert.equal(asked.command, 'echo declined')
    assert.equal(asked.folder, 'project')
    await assert.rejects(agents.answer('tab-1', 'other', true), /no longer waiting/)
    await agents.answer('tab-1', asked.id, false)
    assert.match(await declined, /declined this command; it was not run/)
    assert.equal(agents.state('tab-1').approval, undefined)

    const allowed = command.run({ project: 'project', command: 'echo allowed-run' }, signal)
    await until(() => !!agents.state('tab-1').approval, 'the second approval')
    await agents.answer('tab-1', agents.state('tab-1').approval!.id, true)
    assert.match(await allowed, /allowed-run/)

    const stopping = new AbortController()
    const waiting = command.run({ project: 'project', command: 'echo never' }, stopping.signal)
    await until(() => !!agents.state('tab-1').approval, 'the third approval')
    stopping.abort(new Error('Stopped'))
    await assert.rejects(waiting, /Stopped/)
    await agents.stop('tab-1')
    await until(() => agents.state('tab-1').status === 'stopped', 'the stop')
    assert.equal(agents.state('tab-1').approval, undefined)
  } finally { await cleanup() }
})

test('without commands the agent gets no run_command; the global model sends no model name', async () => {
  const { agents, turns, cleanup } = await setup(false)
  try {
    await agents.send(input('Hi', { account: 'global', model: 'ignored' }))
    await until(() => turns.length === 1, 'the turn')
    assert.equal(turns[0].turn.account, 'global')
    assert.equal(turns[0].turn.model, '')
    assert.ok(!turns[0].turn.tools.some(tool => tool.name === 'run_command'))
    assert.match(directInstructions({ folders: [], projects: [], commands: false }), /Commands are not available/)
  } finally { await cleanup() }
})

test('a tab opened again continues its saved conversation and shows it first', async () => {
  const saved: ChatMessage[] = [{ role: 'user', content: 'Earlier question' },
    { role: 'assistant', content: 'Looking', tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'read_file', arguments: '{"project":"project","path":"a.txt"}' } }] },
    { role: 'tool', tool_call_id: 'call-1', content: 'Error: not found' }, { role: 'assistant', content: 'Earlier answer' }]
  const { agents, turns, reads, cleanup } = await setup(true, saved)
  try {
    assert.deepEqual((await agents.history(SESSION)).map(entry => [entry.kind, entry.text, entry.status]),
      [['user', 'Earlier question', undefined], ['text', 'Looking', undefined], ['tool', 'project: a.txt', 'error'], ['text', 'Earlier answer', undefined]])
    await assert.rejects(agents.history('../escape'), /Invalid agent session/)
    await agents.send(input('Go on', { sessionId: SESSION }))
    await until(() => turns.length === 1, 'the turn')
    assert.equal(turns[0].turn.sessionId, SESSION)
    assert.deepEqual(agents.state('tab-1').entries.map(entry => entry.text), ['Earlier question', 'Looking', 'project: a.txt', 'Earlier answer', 'Go on'])
    assert.deepEqual(reads, [SESSION, SESSION])
    await agents.close('tab-1')
    assert.equal(agents.state('tab-1').status, 'idle')
  } finally { await cleanup() }
})

test('direct requests are checked before anything runs', () => {
  assert.throws(() => readDirectAgentInput(input('Hi', { model: '' })), /Choose a model/)
  assert.throws(() => readDirectAgentInput(input('   ')), /empty/)
  assert.throws(() => readDirectAgentInput(input('Hi', { sessionId: 'not-a-uuid' })), /Invalid agent session/)
  assert.deepEqual(readDirectAgentInput(input('Hi', { account: 'own', accessScope: 'other' })), { ...input('Hi'), accessScope: 'group' })
  assert.equal(readDirectAgentInput(input('Hi', { account: 'global' })).model, '')
  assert.deepEqual(historyEntries([{ role: 'system', content: 'rules' }]), [])
})
