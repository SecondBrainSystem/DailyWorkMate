import test from 'node:test'
import assert from 'node:assert/strict'
import { choiceProblem, COMMAND_PREFERENCES_KEY, defaultAgents, elapsed, groupEntries, parsePatch, readPreferences, runsActivity, savePreferences, switchKind } from '../../src/renderer/src/lib/commandRuns.ts'

const program = (kind: 'claude' | 'codex' | 'builtin', available = true) => ({ kind, available, path: '' })
const storage = (text = '') => { const data = new Map<string, string>(text ? [[COMMAND_PREFERENCES_KEY, text]] : []); return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value) } } }

test('the first setup uses what is installed and the last one is kept without its goal', () => {
  const full = defaultAgents([program('claude'), program('codex'), program('builtin')], ['local'], { builtin: 'Built-in' })
  assert.deepEqual([full.commander.kind, full.workers.map(worker => [worker.kind, worker.account, worker.model]), full.autoStart], ['claude', [['codex', 'own', ''], ['builtin', 'app', 'local']], false])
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
