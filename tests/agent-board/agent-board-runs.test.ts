import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { AgentBoard } from '../../src/main/agentBoard/service.ts'
import type { AgentCard, BoardSnapshot } from '../../src/shared/agentBoard.ts'
import type { CommandRun, CommandTask } from '../../src/shared/orchestration.ts'
import type { TerminalInfo } from '../../src/shared/terminalBrain.ts'

const task = (id: string, status: CommandTask['status']): CommandTask => ({
  id, title: 'Task ' + id, instructions: '', project: 'api', worker: 'w', access: 'write', isolation: 'shared', dependsOn: [], status,
  createdAt: 0, startedAt: 0, finishedAt: 0, attempts: 0, result: '', error: '', entries: [],
})
function run(extra: Partial<CommandRun>): CommandRun {
  return {
    id: 'r1', title: 'Ship the export', goal: 'Export CSV', createdAt: Date.now(), updatedAt: Date.now(), status: 'planning',
    projects: [{ key: 'api', workspaceId: 'api', name: 'API', path: 'C:\\work\\api', writable: true }],
    commander: { kind: 'claude', account: 'app', model: 'm' }, workers: [], concurrency: 2, autoStart: false, approved: false,
    plan: '', report: '', error: '', commanderBusy: true, pending: [], entries: [], tasks: [], ...extra,
  }
}
async function until<T>(read: () => T | undefined, what: string): Promise<T> {
  const end = Date.now() + 3000
  for (;;) {
    const value = read()
    if (value) return value
    if (Date.now() > end) throw new Error('Timed out waiting for ' + what)
    await new Promise(resolve => setTimeout(resolve, 15))
  }
}

test('a command run is its commander\'s card: a plan to approve waits for the user, a report is for review', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agent-board-runs-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let current: CommandRun = run({})
  const stale = run({ id: 'old', status: 'done', report: 'Old report', updatedAt: Date.now() - 5 * 86400000 })
  const runs = new Map([[current.id, current], [stale.id, stale]])
  let changed: ((id: string) => void) | undefined
  let snapshot: BoardSnapshot | undefined
  const notices: Array<{ card: AgentCard; title: string; body: string }> = []
  const terminals: TerminalInfo[] = []
  const board = new AgentBoard({
    registry: { list: async () => terminals, onEvent: () => () => undefined },
    runs: {
      list: async () => [...runs.values()].map(item => ({ id: item.id, title: item.title, status: item.status, createdAt: item.createdAt, updatedAt: item.updatedAt, projects: [], done: 0, total: 0, running: 0 })),
      get: async id => { const item = runs.get(id); if (!item) throw new Error('gone'); return structuredClone(item) },
      onChange: listener => { changed = listener; return () => { changed = undefined } },
    },
    workspaces: async () => [{ id: 'api', path: 'C:\\work\\api', name: 'API' }],
    file: path.join(root, 'board.json'),
    emit: next => { snapshot = next },
    notify: (card, text) => notices.push({ card, ...text }),
    beep: () => undefined, focused: () => false, chinese: () => false, pollInterval: 20,
  })
  t.after(() => board.dispose())
  await board.start()
  await board.setSettings({ notifications: true, sound: false, quiet: [] })
  const card = () => snapshot?.cards.find(item => item.id === 'run:r1')
  const update = (extra: Partial<CommandRun>) => { current = { ...current, ...extra, updatedAt: Date.now() }; runs.set(current.id, current); changed?.(current.id) }

  const planning = await until(() => card(), 'the run card')
  assert.equal(planning.status, 'running')
  assert.equal(planning.agent, 'commander')
  assert.equal(planning.source, 'command')
  assert.equal(planning.run, 'r1')
  assert.equal(planning.workspaceName, 'API')
  assert.equal(snapshot?.cards.some(item => item.id === 'run:old'), false, 'a report older than three days is not shown')

  update({ status: 'approval', commanderBusy: false, plan: '## Plan\nSplit the export into two tasks', tasks: [task('t1', 'planned'), task('t2', 'planned')] })
  const approval = await until(() => card()?.status === 'waiting' ? card() : undefined, 'the plan to approve')
  assert.equal(approval.headline, 'Split the export into two tasks')
  assert.equal(approval.ref, '0/2')
  assert.equal(notices.length, 1, 'a plan to approve is announced')
  assert.deepEqual([notices[0].title, notices[0].body], ['The commander needs you', 'API · Split the export into two tasks'])
  await assert.rejects(board.markDone('run:r1'), /waiting for your answer/)

  update({ status: 'working', approved: true, tasks: [task('t1', 'running'), task('t2', 'queued')] })
  await until(() => card()?.status === 'running' ? card() : undefined, 'the working run')

  update({ status: 'done', report: 'Both tasks finished; CSV export ships.', tasks: [task('t1', 'done'), task('t2', 'done')] })
  const review = await until(() => card()?.status === 'review' ? card() : undefined, 'the report')
  assert.equal(review.headline, 'Both tasks finished; CSV export ships.')
  assert.equal(review.ref, '2/2')
  assert.equal(notices.at(-1)?.title, 'The commander handed in its report')

  const done = (await board.markDone('run:r1')).cards.find(item => item.id === 'run:r1')
  assert.equal(done?.status, 'done')
  // A new report is a new turn: it reopens the card.
  update({ status: 'done', report: 'Follow-up: the export now streams.' })
  await until(() => card()?.status === 'review' ? card() : undefined, 'the reopened card')

  runs.delete('r1')
  changed?.('r1')
  await until(() => card() ? undefined : true, 'the removed run to leave')
})

test('Stop on a card hands the card to the one who can stop it, and only while it works', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agent-board-stop-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let current: CommandRun = run({ status: 'working', commanderBusy: true })
  let changed: ((id: string) => void) | undefined
  let snapshot: BoardSnapshot | undefined
  const stopped: string[] = []
  const board = new AgentBoard({
    registry: { list: async () => [], onEvent: () => () => undefined },
    runs: {
      list: async () => [{ id: current.id, title: current.title, status: current.status, createdAt: current.createdAt, updatedAt: current.updatedAt, projects: [], done: 0, total: 0, running: 0 }],
      get: async () => structuredClone(current),
      onChange: listener => { changed = listener; return () => { changed = undefined } },
    },
    workspaces: async () => [{ id: 'api', path: 'C:\\work\\api', name: 'API' }],
    file: path.join(root, 'board.json'),
    emit: next => { snapshot = next },
    stop: async card => { stopped.push(card.id) },
    notify: () => undefined, beep: () => undefined, focused: () => false, chinese: () => false, pollInterval: 20,
  })
  t.after(() => board.dispose())
  await board.start()
  await until(() => snapshot?.cards.find(item => item.id === 'run:r1' && item.status === 'running'), 'a working run')
  await board.stop('run:r1')
  assert.deepEqual(stopped, ['run:r1'])
  current = { ...current, status: 'done', commanderBusy: false, report: 'Done', updatedAt: Date.now() }
  changed?.(current.id)
  await until(() => snapshot?.cards.find(item => item.id === 'run:r1' && item.status === 'review'), 'a finished run')
  await assert.rejects(board.stop('run:r1'), /no longer working/)
  assert.deepEqual(stopped, ['run:r1'])
})
