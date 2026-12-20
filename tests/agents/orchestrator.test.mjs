import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Orchestrator } from '../../src/main/agents/orchestrator.ts'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, what) => { for (const end = Date.now() + 15000; ;) { const value = await check(); if (value) return value; assert.ok(Date.now() < end, 'timed out: ' + what); await sleep(20) } }

/** `commander` and `worker` are functions of the turn; each returns the reply. */
async function setup(t, { commander, worker, projects = ['api', 'web'], writable = true, autoStart = true, concurrency = 3, git = false }) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'dwm-orchestrator-')))
  const workspaces = new Map()
  for (const name of projects) {
    const folder = path.join(home, 'projects', name)
    await mkdir(folder, { recursive: true }); await writeFile(path.join(folder, 'a.txt'), 'a\n')
    if (git) { const run = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { cwd: folder }); run('init', '-q'); run('config', 'core.autocrlf', 'false'); run('add', '-A'); run('commit', '-qm', 'x') }
    workspaces.set(name, { id: name, name, path: folder, writable })
  }
  const turns = []
  const runner = (kind, play) => ({ kind, program: async () => ({ kind, available: true, path: kind }), run: async turn => {
    turns.push({ kind, ...turn }); turn.onEvent({ type: 'session', id: turn.sessionId || kind + '-' + turns.length })
    const tool = (name, args = {}) => turn.tools.find(item => item.name === name).run(args, turn.signal)
    const text = await play({ ...turn, tool, number: turns.filter(item => item.kind === kind).length })
    turn.onEvent({ type: 'text', text })
    return { sessionId: turn.sessionId || kind + '-' + turns.length, text, error: '', usage: { input: 10, output: 5, cached: 0 } }
  } })
  const make = () => new Orchestrator({ home, onChange: () => {}, runners: { claude: runner('claude', commander), codex: runner('codex', worker), builtin: runner('builtin', worker) },
    workspace: async id => { const found = workspaces.get(id); if (!found) throw new Error('not authorized'); return { ...found } } })
  const orchestrator = make()
  t.after(async () => { await orchestrator.close(); await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) })
  const input = { goal: 'Add login', workspaceIds: projects, commander: { kind: 'claude', account: 'own', model: '' }, workers: [{ kind: 'codex', account: 'own', model: '', name: 'Codex', note: 'backend' }, { kind: 'builtin', account: 'app', model: 'local', name: 'Local model', note: '' }], concurrency, autoStart }
  return { home, orchestrator, workspaces, turns, input, make, run: () => orchestrator.create(input) }
}
const plan = tasks => ({ summary: 'The plan', tasks: tasks.map(task => ({ worker: 'codex', instructions: 'Do it', project: 'api', ...task })) })
const aborted = signal => new Promise((_, reject) => { signal.throwIfAborted(); signal.addEventListener('abort', () => reject(signal.reason), { once: true }) })

test('a plan waits for approval, dependencies pass reports on, and the commander is woken to finish', async t => {
  const order = []
  const { orchestrator, run, turns } = await setup(t, { autoStart: false,
    commander: async ({ number, tool, prompt }) => {
      if (number === 1) { assert.match(prompt, /Add login/); assert.match(await tool('submit_plan', plan([{ key: 'api', title: 'API' }, { key: 'ui', title: 'UI', project: 'web', worker: 'local-model', depends_on: ['api'] }])), /approve/); return 'Planned' }
      assert.match(prompt, /t1 "API" — done[\s\S]*API finished[\s\S]*t2 "UI" — done/)
      await tool('finish_run', { report: 'All done' }); return 'Finished'
    },
    worker: async ({ prompt, kind }) => { order.push(prompt.match(/# Task: (\w+)/)[1]); if (prompt.includes('Task: UI')) assert.match(prompt, /Reports of the tasks before[\s\S]*API finished/); return prompt.match(/# Task: (\w+)/)[1] + ' finished' } })
  const { id } = await run()
  const waiting = await until(async () => { const value = await orchestrator.get(id); return value.status === 'approval' && value }, 'approval')
  assert.deepEqual(waiting.tasks.map(task => [task.id, task.status, task.worker, task.dependsOn]), [['t1', 'planned', 'codex', []], ['t2', 'planned', 'local-model', ['t1']]]); assert.deepEqual(order, [])
  await orchestrator.editTask(id, 't1', { worker: 'local-model' }); await assert.rejects(orchestrator.editTask(id, 't1', { worker: 'nobody' }), /Unknown worker/)
  await orchestrator.approve(id)
  const done = await until(async () => { const value = await orchestrator.get(id); return value.status === 'done' && value }, 'done')
  assert.deepEqual(order, ['API', 'UI']); assert.equal(done.report, 'All done'); assert.deepEqual(done.tasks.map(task => task.status), ['done', 'done']); assert.equal(done.usage.input, 20)
  const commanders = turns.filter(turn => turn.kind === 'claude')
  assert.equal(commanders.length, 2); assert.equal(commanders[1].sessionId, 'claude-1', 'the same session goes on'); assert.equal(commanders[0].native, 'read')
  assert.equal(turns.find(turn => turn.kind === 'builtin').native, 'none'); assert.ok(turns.find(turn => turn.kind === 'builtin').tools.some(tool => tool.name === 'write_file'))
  assert.equal((await orchestrator.list())[0].done, 2)
})

test('writers of one project take turns, other projects and readers run beside them, within the limit', async t => {
  let running = new Set(), most = 0, conflicts = 0
  const { orchestrator, run } = await setup(t, { concurrency: 3,
    commander: async ({ number, tool }) => { if (number === 1) await tool('submit_plan', plan([{ key: 'a', title: 'A1' }, { key: 'b', title: 'A2' }, { key: 'c', title: 'A3', access: 'read' }, { key: 'd', title: 'W1', project: 'web' }, { key: 'e', title: 'W2', project: 'web' }])); else await tool('finish_run', { report: 'ok' }); return 'ok' },
    worker: async ({ prompt }) => { const name = prompt.match(/# Task: (\w+)/)[1]; running.add(name); most = Math.max(most, running.size); if ((running.has('A1') && running.has('A2')) || (running.has('W1') && running.has('W2'))) conflicts++; await until(() => most >= 3, 'three tasks at once'); await sleep(30); running.delete(name); return name } })
  const { id } = await run()
  await until(async () => (await orchestrator.get(id)).status === 'done', 'done')
  assert.equal(conflicts, 0); assert.equal(most, 3)
})

test('a failure wakes the commander at once; it can continue that task and waiting ones follow', async t => {
  let tries = 0
  const { orchestrator, run, turns } = await setup(t, {
    commander: async ({ number, tool, prompt }) => {
      if (number === 1) await tool('submit_plan', plan([{ key: 'a', title: 'First' }, { key: 'b', title: 'Second', depends_on: ['a'] }]))
      else if (number === 2) { assert.match(prompt, /t1 "First" — failed[\s\S]*broken/); await assert.rejects(tool('finish_run', { report: 'x' }), /under way/); await tool('send_to_task', { task_id: 't1', message: 'Use the other way' }) }
      else await tool('finish_run', { report: 'ok' })
      return 'ok'
    },
    worker: async ({ prompt }) => { if (prompt.includes('# Task: First') && !tries++) throw new Error('broken'); return 'fine: ' + prompt.slice(0, 30) } })
  const { id } = await run()
  const done = await until(async () => { const value = await orchestrator.get(id); return value.status === 'done' && value }, 'done')
  assert.deepEqual(done.tasks.map(task => [task.status, task.attempts]), [['done', 2], ['done', 1]])
  const again = turns.filter(turn => turn.kind === 'codex')[1]
  assert.equal(again.prompt, 'Use the other way'); assert.ok(again.sessionId)
})

test('stopping ends every agent and starts nothing; the run goes on after approval', async t => {
  let release = false
  const { orchestrator, run } = await setup(t, {
    commander: async ({ number, tool }) => { if (number === 1) await tool('submit_plan', plan([{ key: 'a', title: 'First' }, { key: 'b', title: 'Second' }])); else await tool('finish_run', { report: 'ok' }); return 'ok' },
    worker: async ({ signal }) => { if (!release) await aborted(signal); return 'fine' } })
  const { id } = await run()
  await until(async () => (await orchestrator.get(id)).tasks[0]?.status === 'running', 'running')
  await orchestrator.stop(id)
  let state = await orchestrator.get(id)
  assert.equal(state.status, 'stopped'); assert.deepEqual(state.tasks.map(task => task.status), ['cancelled', 'planned']); await sleep(100); assert.ok(!orchestrator.busy())
  release = true; await orchestrator.approve(id)
  state = await until(async () => { const value = await orchestrator.get(id); return value.status === 'done' && value }, 'done')
  assert.deepEqual(state.tasks.map(task => task.status), ['cancelled', 'done'])
})

test('permissions are checked when a task starts, and projects keep read-only limits', async t => {
  const { orchestrator, run, workspaces } = await setup(t, { autoStart: false,
    commander: async ({ number, tool }) => {
      if (number === 1) { await assert.rejects(tool('submit_plan', plan([{ key: 'a', title: 'X', project: 'nowhere' }])), /Unknown project/); await assert.rejects(tool('submit_plan', plan([{ key: 'a', title: 'X', depends_on: ['b'] }, { key: 'b', title: 'Y' }])), /not a task before/); await tool('submit_plan', plan([{ key: 'a', title: 'First' }])) }
      return 'ok' }, worker: async () => 'never' })
  const { id } = await run()
  await until(async () => (await orchestrator.get(id)).status === 'approval', 'approval')
  workspaces.get('api').writable = false
  await orchestrator.approve(id)
  const state = await until(async () => { const value = await orchestrator.get(id); return value.tasks[0].status === 'failed' && value }, 'failed')
  assert.match(state.tasks[0].error, /read only/)
  await until(async () => (await orchestrator.get(id)).status === 'waiting', 'waiting')
})

test('worktree tasks change one project side by side and are applied on request', async t => {
  const { orchestrator, run, workspaces, home } = await setup(t, { git: true, projects: ['api'],
    commander: async ({ number, tool, prompt }) => {
      if (number === 1) await tool('submit_plan', plan([{ key: 'a', title: 'One', isolation: 'worktree' }, { key: 'b', title: 'Two', isolation: 'worktree' }]))
      else if (number === 2) { assert.match(prompt, /not applied to the project yet/); await tool('apply_task', { task_id: 't1' }); await tool('finish_run', { report: 'ok' }) }
      return 'ok' },
    worker: async ({ prompt, directory }) => { const name = prompt.match(/# Task: (\w+)/)[1]; await writeFile(path.join(directory, name + '.txt'), name + '\n'); return name } })
  // The built-in agent gets an empty folder; this worker writes where Codex would.
  const { id } = await run()
  const state = await until(async () => { const value = await orchestrator.get(id); return value.status === 'done' && value }, 'done')
  const project = workspaces.get('api').path
  assert.deepEqual(state.tasks.map(task => [task.changes, task.applied]), [[{ files: 1, additions: 1, deletions: 0 }, true], [{ files: 1, additions: 1, deletions: 0 }, false]])
  assert.equal(await readFile(path.join(project, 'One.txt'), 'utf8'), 'One\n'); assert.ok(!existsSync(path.join(project, 'Two.txt')))
  assert.match(await orchestrator.taskPatch(id, 't2'), /\+Two/)
  const copy = state.tasks[1].worktree; assert.ok(existsSync(copy))
  await orchestrator.discardTask(id, 't2'); assert.ok(!existsSync(copy)); await assert.rejects(orchestrator.applyTask(id, 't2'), /no separate copy/)
  await orchestrator.remove(id); assert.deepEqual(await orchestrator.list(), []); assert.ok(!existsSync(path.join(home, 'data', 'orchestration', 'runs', id + '.json')))
})

test('a copy is applied as it is now, and changes to one project are applied one after another', async t => {
  let applied
  const { orchestrator, run, workspaces } = await setup(t, { git: true, projects: ['api'],
    commander: async ({ number, tool }) => {
      if (number === 1) await tool('submit_plan', plan([{ key: 'a', title: 'One', isolation: 'worktree' }, { key: 'b', title: 'Two', isolation: 'worktree' }]))
      // Agents call several tools at once.
      else if (number === 3) applied = await Promise.allSettled([tool('apply_task', { task_id: 't1' }), tool('apply_task', { task_id: 't2' })])
      return 'ok' },
    worker: async ({ prompt, directory }) => { const name = prompt.match(/# Task: (\w+)/)[1]; await writeFile(path.join(directory, 'list.txt'), 'same\n'.repeat(9)); await writeFile(path.join(directory, name + '.txt'), name + '\n'); return name } })
  const { id } = await run()
  const state = await until(async () => { const value = await orchestrator.get(id); return value.status === 'waiting' && value.tasks.length === 2 && value }, 'waiting')
  const project = workspaces.get('api').path
  await writeFile(path.join(state.tasks[0].worktree, 'by-hand.txt'), 'mine\n')
  assert.match(await orchestrator.taskPatch(id, 't1'), /\+mine/); assert.equal((await orchestrator.get(id)).tasks[0].changes.files, 3)
  await rm(path.join(state.tasks[1].worktree, 'list.txt')); await writeFile(path.join(state.tasks[1].worktree, 'late.txt'), 'late\n')
  await orchestrator.send(id, 'apply both')
  await until(async () => applied && !(await orchestrator.get(id)).commanderBusy, 'applied')
  assert.deepEqual(applied.map(item => item.status), ['fulfilled', 'fulfilled'], JSON.stringify(applied.map(item => item.reason?.message)))
  for (const [file, text] of [['One.txt', 'One\n'], ['by-hand.txt', 'mine\n'], ['Two.txt', 'Two\n'], ['late.txt', 'late\n']]) assert.equal(await readFile(path.join(project, file), 'utf8'), text)
})

test('a message that reached nobody is sent again, and a session that is gone is replaced', async t => {
  const started = { claude: false }, lost = new Set()
  const { orchestrator, run, turns } = await setup(t, { projects: ['api'],
    commander: async ({ number, tool, prompt }) => {
      if (number === 1) await tool('submit_plan', plan([{ key: 'a', title: 'First' }]))
      return 'ok ' + prompt.length },
    worker: async () => 'done' })
  const { claude, codex } = orchestrator.options.runners
  for (const runner of [claude, codex]) { const real = runner.run; runner.run = async turn => {
    if (runner === claude && !started.claude) throw new Error('Not signed in')
    if (lost.delete(turn.sessionId)) throw new Error('No conversation found with session ID: ' + turn.sessionId)
    return real(turn)
  } }
  const { id } = await run()
  await until(async () => (await orchestrator.get(id)).error === 'Not signed in', 'failed start')
  assert.equal(turns.length, 0); started.claude = true
  await orchestrator.send(id, 'Try again')
  await until(async () => { const value = await orchestrator.get(id); return value.tasks[0]?.status === 'done' && value.status === 'waiting' }, 'first task')
  const [first, second] = turns.filter(turn => turn.kind === 'claude')
  assert.match(first.prompt, /^Add login\n\n---\n\nTry again$/, 'the goal was not lost'); assert.match(second.prompt, /t1 "First" — done[\s\S]*Decide what to do next/)

  // Claude Code deletes old conversations; the run goes on in a new one that knows what happened.
  lost.add(second.sessionId)
  await orchestrator.send(id, 'What is left?')
  const third = await until(async () => turns.filter(turn => turn.kind === 'claude')[2], 'new session')
  assert.equal(third.sessionId, ''); assert.match(third.prompt, /goal of the user\n\nAdd login[\s\S]*The plan[\s\S]*t1 "First" — done[\s\S]*What is left\?$/)
  await until(async () => !(await orchestrator.get(id)).commanderBusy, 'quiet')
  lost.add(turns.find(turn => turn.kind === 'codex').sessionId || 'codex-2')
  await orchestrator.messageTask(id, 't1', 'Also the tests')
  const again = await until(async () => turns.filter(turn => turn.kind === 'codex')[1], 'worker again')
  assert.equal(again.sessionId, ''); assert.match(again.prompt, /# Task: First[\s\S]*Also the tests$/)
  await until(async () => (await orchestrator.get(id)).status === 'waiting', 'end')
})

test('a message to a waiting task survives a restart', async t => {
  let hold = true
  const { orchestrator, run, make, turns } = await setup(t, { projects: ['api'], concurrency: 1,
    commander: async ({ number, tool }) => { if (number === 1) await tool('submit_plan', plan([{ key: 'a', title: 'First' }])); else if (number === 2) await tool('delegate_task', { title: 'Second', instructions: 'x', project: 'api', worker: 'codex' }); return 'ok' },
    worker: async ({ prompt, signal }) => { if (prompt.includes('Second') && hold) await aborted(signal); return 'ok' } })
  const { id } = await run()
  await until(async () => (await orchestrator.get(id)).tasks[1]?.status === 'running', 'second task')
  await orchestrator.messageTask(id, 't1', 'Use tabs'); assert.equal((await orchestrator.get(id)).tasks[0].status, 'queued')
  await orchestrator.close()
  hold = false
  const next = make(), before = turns.length
  t.after(() => next.close())
  assert.deepEqual((await next.get(id)).tasks.map(task => task.status), ['planned', 'failed'])
  await next.approve(id)
  assert.equal((await until(async () => turns.slice(before).find(turn => turn.kind === 'codex'), 'continued')).prompt, 'Use tabs')
  await until(async () => !next.busy(), 'quiet')
})

test('a restart reports interrupted work and waits for the user', async t => {
  const { orchestrator, run, make } = await setup(t, {
    commander: async ({ number, tool }) => { if (number === 1) await tool('submit_plan', plan([{ key: 'a', title: 'First' }, { key: 'b', title: 'Second', depends_on: ['a'] }])); return 'ok' },
    worker: async ({ signal }) => aborted(signal) })
  const { id } = await run()
  await until(async () => { const value = await orchestrator.get(id); return value.tasks[0]?.status === 'running' && !value.commanderBusy }, 'running')
  await orchestrator.close()
  const next = make()
  const state = await next.get(id)
  assert.deepEqual(state.tasks.map(task => task.status), ['failed', 'planned']); assert.match(state.tasks[0].error, /closed/); assert.equal(state.status, 'approval'); assert.ok(!next.busy())
  await next.close()
})
