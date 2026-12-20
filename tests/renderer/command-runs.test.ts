import test from 'node:test'
import assert from 'node:assert/strict'
import { agentName, choiceProblem, COMMAND_PREFERENCES_KEY, COMMANDER_LEAD_KEY, defaultAgents, elapsed, groupEntries, modelsFor, parsePatch, readLeadPreference, readPreferences, runsActivity, saveLeadPreference, savePreferences, switchAccount, switchKind, usesGlobalModel } from '../../src/renderer/src/lib/commandRuns.ts'

const program = (kind: 'claude' | 'codex' | 'builtin', available = true) => ({ kind, available, path: '' })
const storage = (text = '') => { const data = new Map<string, string>(text ? [[COMMAND_PREFERENCES_KEY, text]] : []); return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value) } } }

test('the first setup uses what is installed and the last one is kept without its goal', () => {
  const full = defaultAgents([program('claude'), program('codex'), program('builtin')], ['local'], { builtin: 'Built-in' })
  assert.deepEqual([full.commander.kind, full.workers.map(worker => [worker.kind, worker.account, worker.model]), full.autoStart], ['claude', [['codex', 'own', ''], ['claude', 'own', ''], ['builtin', 'app', 'local']], false], 'Codex and Claude Code on their own accounts')
  const none = defaultAgents([program('claude', false), program('codex', false), program('builtin')], [], { builtin: 'Built-in' })
  assert.deepEqual([none.commander.kind, none.workers.length, choiceProblem(none.commander, [])], ['builtin', 1, 'model'])
  const store = storage()
  savePreferences(store, { ...full, goal: 'secret goal', workspaceIds: ['a'] })
  assert.ok(!store.getItem(COMMAND_PREFERENCES_KEY)!.includes('secret goal'))
  const saved = readPreferences(store)!
  assert.deepEqual(saved.workers.map(({ key: _key, ...worker }) => worker), full.workers.map(({ key: _key, ...worker }) => worker))
  for (const damaged of ['{', '{}', '{"commander":{"kind":"x"},"workers":[{}]}', '[1]']) assert.equal(readPreferences(storage(damaged)), null, damaged)
  assert.equal(choiceProblem({ kind: 'codex', account: 'own', model: '' }, [program('codex', false)]), 'missing')
  assert.deepEqual(switchKind({ kind: 'claude', account: 'own', model: 'opus' }, 'builtin', ['m1']), { kind: 'builtin', account: 'app', model: 'm1' })
})

test('the tab asks for attention only where it is needed', () => {
  const run = (status: string, id = 'a') => ({ id, title: '', status, createdAt: 0, updatedAt: 5, projects: [], done: 0, total: 0, running: 0 }) as never
  assert.equal(runsActivity([run('working'), run('approval', 'b')], new Set()), 'waiting'); assert.equal(runsActivity([run('planning')], new Set()), 'working')
  assert.equal(runsActivity([run('done')], new Set()), 'done'); assert.equal(runsActivity([run('done')], new Set(['a:5'])), 'idle'); assert.equal(runsActivity([run('stopped')], new Set()), 'idle')
  assert.equal(elapsed({ status: 'running', startedAt: 1000, finishedAt: 0 }, 66000), '1m 5s'); assert.equal(elapsed({ status: 'done', startedAt: 1000, finishedAt: 3000 }, 99000), '2s'); assert.equal(elapsed({ status: 'done', startedAt: 1, finishedAt: 7380001 }, 0), '2h 3m'); assert.equal(elapsed({ status: 'queued', startedAt: 0, finishedAt: 0 }, 5), '')
})

test('tool calls in a row form one group', () => {
  const entry = (id: string, kind: string) => ({ id, kind, at: 0, text: id }) as never
  assert.deepEqual(groupEntries([entry('1', 'user'), entry('2', 'tool'), entry('3', 'tool'), entry('4', 'text'), entry('5', 'tool')]).map(item => item.kind === 'tools' ? item.entries.length : item.kind), ['user', 2, 'text', 1])
})

test('a patch is split into files; only the hunks count', () => {
  const files = parsePatch(['diff --git a/src/a.ts b/src/a.ts', 'index 1..2 100644', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1,3 +1,3 @@ function x', ' keep', '--- removed comment', '+++ added', '\\ No newline at end of file',
    'diff --git "a/\\346\\226\\260.txt" "b/\\346\\226\\260.txt"', 'new file mode 100644', '--- /dev/null', '+++ "b/\\346\\226\\260.txt"', '@@ -0,0 +1 @@', '+x',
    'diff --git a/old name.txt b/new name.txt', 'similarity index 100%', 'rename from old name.txt', 'rename to new name.txt',
    'diff --git a/i.png b/i.png', 'deleted file mode 100644', 'Binary files a/i.png and /dev/null differ', ''].join('\n'))
  assert.deepEqual(files.map(file => [file.path, file.change, file.additions, file.deletions, file.binary]), [['src/a.ts', 'changed', 1, 1, false], ['新.txt', 'added', 1, 0, false], ['new name.txt', 'renamed', 0, 0, false], ['i.png', 'deleted', 0, 0, true]])
  assert.deepEqual(files[0].lines.map(line => [line.kind, line.text]), [['hunk', '@@ -1,3 +1,3 @@ function x'], ['context', 'keep'], ['remove', '-- removed comment'], ['add', '++ added']])
})

test('the commander starts as Claude Code (else Codex) on its own account; the last choice is kept while it can run', () => {
  const lead = (text = '') => { const data = new Map<string, string>(text ? [[COMMANDER_LEAD_KEY, text]] : []); return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value) } } }
  const both = [program('claude'), program('codex'), program('builtin')]
  assert.deepEqual(readLeadPreference(lead(), both, ['m1']), { kind: 'claude', account: 'own', model: '' })
  assert.deepEqual(readLeadPreference(lead(), [program('claude', false), program('codex')], ['m1']), { kind: 'codex', account: 'own', model: '' })
  const store = lead()
  saveLeadPreference(store, { kind: 'codex', account: 'app', model: 'm2' })
  assert.deepEqual(readLeadPreference(store, both, ['m1', 'm2']), { kind: 'codex', account: 'app', model: 'm2' })
  assert.deepEqual(readLeadPreference(store, both, ['m1']), { kind: 'codex', account: 'app', model: 'm1' }, 'a model that is gone becomes the first one')
  assert.deepEqual(readLeadPreference(store, [program('claude'), program('codex', false)], ['m1']), { kind: 'claude', account: 'own', model: '' }, 'an uninstalled program is not kept')
  saveLeadPreference(store, { kind: 'claude', account: 'global', model: '' })
  assert.deepEqual(readLeadPreference(store, both, []), { kind: 'claude', account: 'global', model: '' })
  for (const damaged of ['{', '[1]', '{"kind":"builtin","account":"app","model":"m1"}']) assert.equal(readLeadPreference(lead(damaged), both, ['m1']).account, 'own', damaged)
  saveLeadPreference({ setItem: () => { throw new Error('quota') } }, { kind: 'claude', account: 'own', model: '' })
})

test('the built-in agent may use every model of this app and the global model; Claude Code and Codex not the OpenCode free pool', () => {
  const models = ['opencode-free/big-pickle', 'kilo-free/kilo-auto/free', 'deepseek-chat', 'group/coding']
  assert.deepEqual(modelsFor('builtin', models), models)
  assert.deepEqual(modelsFor('codex', models), ['kilo-free/kilo-auto/free', 'deepseek-chat', 'group/coding'])
  assert.deepEqual(switchKind({ kind: 'claude', account: 'own', model: '' }, 'builtin', models), { kind: 'builtin', account: 'app', model: 'opencode-free/big-pickle' })
  assert.deepEqual(switchKind({ kind: 'builtin', account: 'app', model: 'opencode-free/big-pickle' }, 'claude', models), { kind: 'claude', account: 'own', model: '' })
  assert.deepEqual(switchAccount({ kind: 'claude', account: 'own', model: '' }, 'app', models), { kind: 'claude', account: 'app', model: 'kilo-free/kilo-auto/free' })
  assert.deepEqual(switchAccount({ kind: 'builtin', account: 'app', model: 'deepseek-chat' }, 'global', models), { kind: 'builtin', account: 'global', model: '' })
  const builtin = { kind: 'builtin' as const, available: true, path: '' }
  assert.equal(choiceProblem({ kind: 'builtin', account: 'global', model: '' }, [builtin]), '')
  assert.equal(choiceProblem({ kind: 'builtin', account: 'app', model: ' ' }, [builtin]), 'model')
  assert.equal(usesGlobalModel([{ kind: 'builtin', account: 'global', model: '' }]), true)
})

test('a launch environment stays with a program on its own sign-in and names an unnamed agent', () => {
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e', own = { kind: 'codex' as const, account: 'own' as const, model: '', environment: id }
  assert.equal(switchAccount(own, 'own', ['m']).environment, id)
  assert.equal('environment' in switchAccount(own, 'app', ['m']), false, 'the app\'s models use the app\'s folders')
  assert.equal('environment' in switchKind(own, 'claude', ['m']), false, 'environments belong to one program')
  const saved = storage(JSON.stringify({ commander: { kind: 'claude', account: 'own', environment: id }, workers: [{ ...own, name: '', note: '' }, { kind: 'builtin', account: 'app', model: 'm', environment: id, name: '', note: '' }] }))
  const read = readPreferences(saved)!
  assert.deepEqual([read.commander.environment, read.workers.map(worker => worker.environment)], [id, [id, undefined]])
  const names = (value: string) => value === id ? 'team' : undefined
  assert.deepEqual([agentName({ ...own, name: '' }, names), agentName({ ...own, name: ' Mine ' }, names), agentName({ ...own, environment: undefined, name: '' }, names), agentName({ kind: 'builtin', account: 'app', model: 'm', name: '' }, names)],
    ['Codex (team)', 'Mine', 'Codex', 'm'])
})
