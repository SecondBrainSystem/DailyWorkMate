import test, { before } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

let TerminalHost, TerminalTasks, commandTask, readTask, resumeCommand
before(async () => {
  await mkdir('tmp/qa', { recursive: true })
  const output = path.resolve('tmp/qa/terminal-tasks-tests.mjs')
  await build({ stdin: { contents: "export * from './src/main/terminal/tasks'; export { TerminalHost } from './src/main/terminal/host'", resolveDir: process.cwd(), loader: 'ts' },
    outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external' })
  ;({ TerminalHost, TerminalTasks, commandTask, readTask, resumeCommand } = await import(pathToFileURL(output).href))
})

const windows = process.platform === 'win32'
const uuid = n => String(n).repeat(8) + '-1111-4111-8111-111111111111'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, label, timeout = 15000) => { const end = Date.now() + timeout; while (true) { const value = await check(); if (value) return value; if (Date.now() > end) throw new Error('Timed out: ' + label); await sleep(50) } }
/** Separate homes, so no test ever reads the user's own conversations. */
async function homes(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dailyworkmate-tasks-'))
  const claude = path.join(root, 'claude'), codex = path.join(root, 'codex'), work = path.join(root, 'work')
  for (const folder of [path.join(claude, 'sessions'), path.join(claude, 'projects', 'qa'), codex, work]) await mkdir(folder, { recursive: true })
  const previous = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME }
  Object.assign(process.env, { CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex })
  const cleanup = []
  t.after(async () => {
    for (const run of cleanup) await run()
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  })
  return { root, claude, codex, work, cleanup,
    transcript: id => writeFile(path.join(claude, 'projects', 'qa', id + '.jsonl'), '{}\n'),
    process: (pid, value) => writeFile(path.join(claude, 'sessions', pid + '.json'), JSON.stringify({ pid, ...value })) }
}

test('only agents and psmux are tasks, and only well-formed sessions are ever typed', () => {
  assert.deepEqual(commandTask('claude'), { program: 'claude' })
  assert.deepEqual(commandTask('  & "C:\\Program Files\\Claude\\claude.exe" --model opus "fix it"'), { program: 'claude' })
  assert.deepEqual(commandTask('claude --resume ' + uuid(1)), { program: 'claude', session: uuid(1) })
  assert.deepEqual(commandTask('codex.cmd resume ' + uuid(2)), { program: 'codex', session: uuid(2) })
  for (const other of ['', 'npm run deploy', 'echo claude', 'ssh host claude', 'claude-helper', 'constructor', 'rm -rf build']) assert.equal(commandTask(other), undefined, other)
  if (windows) {
    assert.deepEqual(commandTask('psmux attach -t base:1.2'), { program: 'psmux', session: 'base' })
    assert.deepEqual(commandTask('tmux new -s work'), { program: 'psmux', session: 'work' })
    assert.deepEqual(commandTask('psmux attach -t "a&calc"'), { program: 'psmux' }, 'a name that a shell would interpret is not kept')
    assert.equal(commandTask('psmux -L other attach'), undefined)
  }
  assert.deepEqual(readTask({ program: 'claude', session: uuid(1) + '; calc', pid: 'x' }), { program: 'claude' })
  for (const damaged of [null, 'claude', {}, { program: 'cmd' }, { program: '__proto__' }]) assert.equal(readTask(damaged), undefined)
})

test('a conversation is reopened by its ID, else the latest one of the folder, and never twice', async t => {
  const home = await homes(t)
  await home.transcript(uuid(1))
  assert.equal(await resumeCommand({ program: 'claude', session: uuid(1) }, true), 'claude --resume ' + uuid(1))
  assert.equal(await resumeCommand({ program: 'claude', session: uuid(2) }, false), 'claude --continue', 'no file under this ID')
  assert.equal(await resumeCommand({ program: 'claude' }, true), 'claude --resume', 'two tabs in one folder: let the user pick')
  await home.process(process.pid, { sessionId: uuid(1), cwd: home.work, startedAt: 1 })
  assert.equal(await resumeCommand({ program: 'claude', session: uuid(1) }, false), undefined, 'already open in another window')
  assert.equal(await resumeCommand({ program: 'claude', session: uuid(1), pid: process.pid }, false), 'claude --resume ' + uuid(1), 'its own old entry does not count')
  assert.equal(await resumeCommand({ program: 'codex', session: uuid(3) }, true), 'codex resume ' + uuid(3))
  assert.equal(await resumeCommand({ program: 'codex' }, false), 'codex resume --last')
  assert.equal(await resumeCommand({ program: 'codex' }, true), 'codex resume')
})

const info = (text, program, extra = {}) => ({ program, atPrompt: false, lastCommand: { text, startedAt: 1000, source: 'user' }, ...extra })
test('a task ends when the shell stays at its prompt, not when the computer stops everything at once', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let changes = 0
  const tasks = new TerminalTasks(() => { changes++ }, () => {})
  tasks.update('a', 'C:\\work', info('claude', 'shell'))
  assert.equal(tasks.saved('a'), undefined, 'its screen has not appeared yet')
  tasks.update('a', 'C:\\work', info('claude', 'claude'))
  assert.deepEqual([tasks.saved('a'), changes], [{ program: 'claude' }, 1])
  const ended = info('claude', 'shell', { atPrompt: true, lastCommand: { text: 'claude', startedAt: 1000, endedAt: 2000, source: 'user' } })
  tasks.update('a', 'C:\\work', ended)
  t.mock.timers.tick(9000)
  assert.deepEqual(tasks.saved('a'), { program: 'claude' })
  t.mock.timers.tick(1000)
  assert.deepEqual([tasks.saved('a'), changes], [undefined, 2])
  // Another command replaces it at once.
  tasks.update('a', 'C:\\work', info('claude', 'claude')); tasks.update('a', 'C:\\work', ended)
  tasks.update('a', 'C:\\work', info('npm test', 'shell', { lastCommand: { text: 'npm test', startedAt: 3000, source: 'user' } }))
  assert.equal(tasks.saved('a'), undefined)
  tasks.dispose()
})

test('a restored command waits for the prompt and gives way to the user', async t => {
  await homes(t)
  const typed = []
  const tasks = new TerminalTasks(() => {}, (id, command) => typed.push([id, command]))
  for (const [id, directory, task] of [['a', 'C:\\one', { program: 'codex' }], ['b', 'C:\\one', { program: 'codex' }], ['c', 'C:\\two', { program: 'codex' }], ['d', 'C:\\two', { program: 'cmd' }]]) tasks.load(id, directory, task)
  assert.deepEqual(tasks.waiting(), ['a', 'b', 'c'])
  for (const id of ['a', 'b', 'c']) await tasks.prepare(id, id !== 'c')
  assert.deepEqual([tasks.saved('a'), tasks.saved('c')], [{ program: 'codex' }, undefined], 'the option was turned off before this one opened')
  const prompt = { program: 'shell', atPrompt: true }
  tasks.update('a', 'C:\\one', { program: 'shell', atPrompt: false })
  await sleep(250)
  assert.deepEqual(typed, [])
  tasks.update('a', 'C:\\one', prompt); tasks.update('a', 'C:\\one', prompt)
  tasks.typed('b'); tasks.update('b', 'C:\\one', prompt)
  await sleep(300)
  assert.deepEqual(typed, [['a', 'codex resume --last']], 'typed once, and not into what the user is typing')
  tasks.update('a', 'C:\\one', info('codex resume --last', 'shell'))
  assert.deepEqual(tasks.saved('a'), { program: 'codex' }, 'quitting while it still loads keeps the task')
  tasks.dispose()
})

test('a Codex terminal is matched to its own conversation file', async t => {
  const home = await homes(t)
  const since = Date.now() - 5000, date = new Date(Date.now() - 2000), two = value => String(value).padStart(2, '0')
  const folder = path.join(home.codex, 'sessions', String(date.getFullYear()), two(date.getMonth() + 1), two(date.getDate()))
  await mkdir(folder, { recursive: true })
  const rollout = (n, at, payload) => writeFile(path.join(folder, 'rollout-' + at.getFullYear() + '-' + two(at.getMonth() + 1) + '-' + two(at.getDate()) + 'T' + two(at.getHours()) + '-' + two(at.getMinutes()) + '-' + two(at.getSeconds()) + '-' + uuid(n) + '.jsonl'),
    JSON.stringify({ type: 'session_meta', payload: { id: uuid(n), cwd: home.work, source: 'cli', ...payload } }) + '\n{"more":1}\n')
  await rollout(1, new Date(since - 60000), {})
  await rollout(2, date, {})
  await rollout(3, new Date(), { source: 'vscode' })
  await rollout(4, new Date(), { cwd: home.root })
  const tasks = new TerminalTasks(() => {}, () => {})
  tasks.update('a', home.work, info('codex', 'codex', { lastCommand: { text: 'codex', startedAt: since, source: 'user' } }))
  await until(() => tasks.saved('a').session, 'conversation')
  assert.equal(tasks.saved('a').session, uuid(2), 'not an older one, the editor\'s, or one of another folder')
  tasks.dispose()
})

// A shell with prompt marks in which `claude` lists itself like the real one and stays until /exit.
const fakePty = `const fs = require('node:fs'), path = require('node:path')
exports.spawn = (file, args, options) => {
  const data = new Set(), exit = new Set(), home = options.env.CLAUDE_CONFIG_DIR
  const emit = (listeners, value) => setImmediate(() => { for (const listener of listeners) listener(value) })
  const prompt = () => emit(data, '\\x1b]133;A\\x07ready>')
  let line = ''
  prompt()
  return { pid: 2147483645, resize() {}, kill: () => emit(exit, { exitCode: 0 }),
    write: value => { for (const key of value) {
      emit(data, key === '\\r' ? '\\r\\n' : key)
      if (key !== '\\r') { line += key; continue }
      fs.appendFileSync(path.join(home, 'commands.txt'), path.basename(options.cwd) + ': ' + line + '\\n')
      if (/(^| & )claude/.test(line)) {
        const id = line.match(/--resume (\\S+)/)?.[1] || (path.basename(options.cwd) === 'work' ? '${uuid(5)}' : '${uuid(6)}')
        fs.writeFileSync(path.join(home, 'projects', 'qa', id + '.jsonl'), '{}')
        fs.writeFileSync(path.join(home, 'sessions', process.pid + '.json'), JSON.stringify({ sessionId: id, cwd: options.cwd, startedAt: Date.now() }))
        emit(data, '\\x1b]0;\\u2733 Claude Code\\x07')
      } else prompt()
      line = ''
    } },
    onData: listener => { data.add(listener); return { dispose: () => data.delete(listener) } },
    onExit: listener => { exit.add(listener); return { dispose: () => exit.delete(listener) } } }
}`

test('an AI account starts its program with its own folder, and the conversation is found and continued there', { skip: !windows && 'CMD terminals require Windows' }, async t => {
  const home = await homes(t), work = path.join(home.root, 'claude-work'), log = path.join(work, 'commands.txt')
  for (const folder of ['sessions', path.join('projects', 'qa')]) await mkdir(path.join(work, folder), { recursive: true })
  const module = path.join(home.root, 'fake-pty.cjs'), saved = path.join(home.root, 'terminal', 'sessions.json')
  await writeFile(module, fakePty)
  const account = { id: 'account-work', kind: 'claude', name: 'work', variables: [{ name: 'CLAUDE_CONFIG_DIR', value: work }, { name: 'QA_API_KEY', value: 'qa-secret-value' }], setup: 'echo ready' }
  const context = { workspaces: [], groups: [], persona: '', executable: '', accounts: [account] }
  const start = async () => {
    const host = new TerminalHost(path.join(home.root, 'terminal'), path.resolve('scripts/companion-pty-host.cjs'), module)
    home.cleanup.push(() => host.shutdown()); await host.initialize(); await host.sync(context); return host
  }
  const commands = async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)
  let host = await start()
  await assert.rejects(host.create({ id: uuid(9), kind: 'cmd', directory: home.work, cols: 100, rows: 30, account: 'account-gone' }), /deleted/)
  await assert.rejects(host.create({ id: uuid(9), kind: 'wsl', directory: home.work, cols: 100, rows: 30, account: account.id }), /not in WSL/)
  await host.create({ id: uuid(1), kind: 'cmd', directory: home.work, cols: 100, rows: 30, account: account.id, start: true })
  await until(async () => (await commands()).length, 'the program starts at the first prompt')
  assert.deepEqual(await commands(), ['work: echo ready & claude'])
  await until(() => host.state().sessions[0].conversation, 'conversation')
  assert.deepEqual(host.state().sessions[0].conversation, { agent: 'claude', id: uuid(5), home: work })
  assert.equal(host.state().sessions[0].account, account.id)
  assert.throws(() => host.useAccount(uuid(1), 'default-claude'), /still running/, 'a busy terminal is never typed into')
  // A pane beside it has the account too, without starting a second program.
  await host.create({ id: uuid(2), kind: 'cmd', directory: home.work, cols: 100, rows: 30, account: account.id, split: { beside: uuid(1), direction: 'row' } })
  await until(() => host.state().sessions[1].info?.atPrompt, 'prompt')
  await sleep(400)
  assert.equal((await commands()).length, 1)
  assert.throws(() => host.useAccount(uuid(2), account.id), /holds a key/)
  await host.setPreferences({ restoreOnStartup: true, keepRunningOnExit: false, resumeTasks: true })
  await host.detach()
  const file = await readFile(saved, 'utf8')
  assert.match(file, /"account":"account-work"/)
  assert.doesNotMatch(file, /qa-secret-value|CLAUDE_CONFIG_DIR/, 'only the account is named, its values stay in its own encrypted file')

  host = await start()
  await until(async () => (await commands()).length === 2, 'the conversation continues')
  assert.equal((await commands())[1], 'work: echo ready & claude --resume ' + uuid(5))
  // Closed and reopened, a terminal keeps its account; a deleted account never falls back to the usual one unnoticed.
  await host.close(uuid(1))
  const state = await host.create({ id: uuid(3), kind: 'cmd', directory: home.work, cols: 100, rows: 30, reopen: uuid(1) })
  assert.equal(state.sessions.find(session => session.id === uuid(3)).account, account.id)
  await host.sync({ ...context, accounts: [] })
  const failed = await host.restart(uuid(3))
  assert.match(failed.sessions.find(session => session.id === uuid(3)).error, /AI account of this terminal was deleted/)
  await host.detach()
})

test('conversations reopen in every tab after a restart, only with the option on', { skip: !windows && 'CMD terminals require Windows' }, async t => {
  const home = await homes(t), other = path.join(home.root, 'other'), plain = path.join(home.root, 'plain')
  await mkdir(other); await mkdir(plain)
  const module = path.join(home.root, 'fake-pty.cjs'), saved = path.join(home.root, 'terminal', 'sessions.json'), log = path.join(home.claude, 'commands.txt')
  await writeFile(module, fakePty)
  const context = { workspaces: [], groups: [], persona: '', executable: '' }
  const start = async () => {
    const host = new TerminalHost(path.join(home.root, 'terminal'), path.resolve('scripts/companion-pty-host.cjs'), module)
    home.cleanup.push(() => host.shutdown()); await host.initialize(); await host.sync(context); return host
  }
  const commands = async () => (await readFile(log, 'utf8')).trim().split('\n')
  const tasksOnDisk = async () => JSON.parse(await readFile(saved, 'utf8')).sessions.map(item => [item.resume, item.task?.session])

  let host = await start()
  for (const [n, directory, command] of [[1, home.work, 'claude'], [2, other, 'claude'], [3, plain, 'npm run deploy']]) {
    await host.create({ id: uuid(n), kind: 'cmd', directory, cols: 100, rows: 30 })
    await until(() => host.state().sessions.find(session => session.id === uuid(n)).info?.atPrompt, 'prompt')
    host.write(uuid(n), command + '\r')
  }
  await until(async () => (await tasksOnDisk()).filter(([, session]) => session).length === 2, 'tasks are saved while they run, so a power cut loses nothing')
  assert.deepEqual(await tasksOnDisk(), [[true, uuid(5)], [true, uuid(6)], [true, undefined]])
  await host.detach()

  // Off by default: tabs return, programs do not.
  host = await start()
  await until(() => host.state().sessions.find(session => session.id === uuid(3)).info?.atPrompt, 'restored prompt')
  await host.setPreferences({ restoreOnStartup: true, keepRunningOnExit: false, resumeTasks: true })
  await sleep(500)
  assert.equal((await commands()).length, 3)
  assert.equal(host.state().sessions[0].status, 'exited')
  await host.detach()
  assert.deepEqual(await tasksOnDisk(), [[true, uuid(5)], [true, uuid(6)], [true, undefined]], 'unopened tabs keep their task')

  host = await start()
  await until(async () => (await commands()).length === 5, 'both conversations reopen without opening their tabs')
  assert.deepEqual((await commands()).slice(3).sort(), ['other: claude --resume ' + uuid(6), 'work: claude --resume ' + uuid(5)])
  await until(() => host.state().sessions.slice(0, 2).every(session => session.info.program === 'claude'), 'the agents run again')
  assert.equal(host.state().activeId, uuid(3), 'the visible tab does not change')
  await host.detach()
  assert.deepEqual((await tasksOnDisk()).map(([, session]) => session), [uuid(5), uuid(6), undefined])
})
