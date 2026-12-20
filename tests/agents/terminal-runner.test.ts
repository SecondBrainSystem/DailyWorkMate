import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { AgentTerminals } from '../../src/main/agents/agentTerminals.ts'
import type { AgentEvent, AgentTurn } from '../../src/main/agents/runner.ts'
import { claudeTerminalArgs, codexTerminalArgs, screenMenu, terminalLaunch, TerminalRunner } from '../../src/main/agents/terminalRunner.ts'
import { codexArgs } from '../../src/main/agents/codexRunner.ts'
import type { TerminalSpawn } from '../../src/main/companion/terminalProcess.ts'

const PASTE_START = '\x1b[200~', PASTE_END = '\x1b[201~'
const line = (value: object) => JSON.stringify(value) + '\n'
const stamp = () => new Date().toISOString()
const ask = (uuid: string, text: string) => line({ type: 'user', uuid, entrypoint: 'cli', timestamp: stamp(), message: { role: 'user', content: text } })
const reply = (text: string) => line({ type: 'assistant', timestamp: stamp(), message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } })
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean, label: string) {
  for (let index = 0; index < 200; index++) { if (check()) return; await wait(10) }
  assert.fail('Timed out waiting for ' + label)
}

interface FakeTerminal { file: string; args: string[]; cwd: string; env: Record<string, string>; input: string[]; exit: (code: number) => void; killed: boolean }
function fakeSpawn() {
  const opened: FakeTerminal[] = []
  const spawn: TerminalSpawn = (file, args, options) => {
    let onExit: ((event: { exitCode: number }) => void) | undefined
    const terminal: FakeTerminal = { file, args, cwd: String(options.cwd), env: options.env as Record<string, string>, input: [], killed: false, exit: code => onExit?.({ exitCode: code }) }
    opened.push(terminal)
    return {
      write: (data: string) => { terminal.input.push(data) },
      resize: () => undefined,
      kill: () => { if (!terminal.killed) { terminal.killed = true; onExit?.({ exitCode: 0 }) } },
      onData: () => ({ dispose: () => undefined }),
      onExit: (listener: (event: { exitCode: number }) => void) => { onExit = listener; return { dispose: () => undefined } },
    } as unknown as ReturnType<TerminalSpawn>
  }
  return { opened, spawn }
}

function turn(directory: string, overrides: Partial<AgentTurn> = {}) {
  const events: AgentEvent[] = []
  const controller = new AbortController()
  const value: AgentTurn = {
    prompt: 'Add the tests', instructions: 'You are a worker.', directory, folders: [], native: 'write', tools: [], account: 'app', model: 'claude-sonnet',
    sessionId: '', signal: controller.signal, onEvent: event => { events.push(event) }, task: { run: 'run1', task: 't1', title: 'Write the tests' }, ...overrides,
  }
  return { turn: value, events, controller }
}

test('interactive argument lists drop the headless flags and end with the prompt', () => {
  const claude = claudeTerminalArgs({ folders: ['/extra'], native: 'write', instructions: 'Rules', model: 'm', tools: [] }, { id: 's1', resume: false }, 'Do it')
  for (const flag of ['-p', '--verbose', '--include-partial-messages', '--output-format', 'stream-json']) assert.ok(!claude.includes(flag), flag)
  assert.deepEqual(claude.slice(-2), ['--', 'Do it'])
  assert.ok(claude.includes('--session-id'))
  const codex = codexTerminalArgs({ directory: '/w', folders: ['/extra'], native: 'write', sessionId: 'abc' }, { model: 'gpt', provider: { baseURL: 'http://127.0.0.1:9/v1' }, prompt: 'Next' })
  assert.equal(codex[0], 'resume')
  assert.deepEqual(codex.slice(-3), ['--', 'abc', 'Next'])
  for (const pair of [['--sandbox', 'workspace-write'], ['--ask-for-approval', 'on-request'], ['--add-dir', '/extra'], ['--model', 'gpt']]) assert.equal(codex[codex.indexOf(pair[0]) + 1], pair[1])
  assert.ok(codex.includes('model_provider="dailyworkmate"'))
  const reading = codexTerminalArgs({ directory: '/w', folders: ['/extra'], native: 'read', sessionId: '' }, { model: '', prompt: 'Look' })
  assert.equal(reading[reading.indexOf('--sandbox') + 1], 'read-only')
  assert.ok(!reading.includes('--add-dir') && !reading.includes('resume'))
  // The app's own CODEX_HOME has no Windows sandbox setting; without one Codex refuses every command there.
  const sandbox = (platform: NodeJS.Platform, provider = true) => codexTerminalArgs({ directory: '/w', folders: [], native: 'read', sessionId: '' }, { model: '', prompt: 'x', ...(provider ? { provider: { baseURL: 'http://h/v1', platform } } : {}) }).includes('windows.sandbox="unelevated"')
  assert.deepEqual([sandbox('win32'), sandbox('linux'), sandbox('win32', false)], [true, false, false])
  assert.ok(codexArgs({ directory: '/p', folders: [], native: 'read', tools: [], sessionId: '' }, { url: '', output: '/o', model: '', provider: { baseURL: 'http://h/v1', platform: 'win32' } }).includes('windows.sandbox="unelevated"'))
})

test('on Windows a terminal gets a console program: npm Codex as its native binary, other scripts with Node from PATH', () => {
  const npm = 'C:\\Users\\me\\AppData\\Roaming\\npm', pkg = npm + '\\node_modules\\@openai\\codex', electron = 'C:\\App\\DailyWorkMate.exe'
  const codex = { file: electron, prefix: [pkg + '\\bin\\codex.js'], display: npm + '\\codex.cmd', env: { ELECTRON_RUN_AS_NODE: '1' } }
  const binary = pkg + '\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe'
  assert.deepEqual(terminalLaunch(codex, { Path: 'C:\\nowhere' }, 'win32', 'x64', file => file === binary),
    { file: binary, prefix: [], display: npm + '\\codex.cmd', env: { CODEX_MANAGED_PACKAGE_ROOT: pkg, CODEX_MANAGED_BY_NPM: '1' } })
  // A hoisted platform package sits beside the wrapper.
  const hoisted = npm + '\\node_modules\\@openai\\codex-win32-arm64\\vendor\\aarch64-pc-windows-msvc\\bin\\codex.exe'
  assert.equal(terminalLaunch(codex, {}, 'win32', 'arm64', file => file === hoisted)?.file, hoisted)
  const claude = { file: electron, prefix: ['C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js'], display: 'claude', env: { ELECTRON_RUN_AS_NODE: '1', EXTRA: 'x' } }
  assert.deepEqual(terminalLaunch(claude, { PATH: 'C:\\tools;C:\\Program Files\\nodejs' }, 'win32', 'x64', file => file === 'C:\\Program Files\\nodejs\\node.exe'),
    { ...claude, file: 'C:\\Program Files\\nodejs\\node.exe', env: { EXTRA: 'x' } })
  assert.equal(terminalLaunch(claude, { PATH: 'C:\\tools' }, 'win32', 'x64', () => false), null, 'nothing that can show it')
  // Native programs, and Electron as Node elsewhere, start as they are.
  const native = { file: 'C:\\bin\\claude.exe', prefix: [], display: 'claude' }
  assert.equal(terminalLaunch(native, {}, 'win32', 'x64', () => false), native)
  assert.equal(terminalLaunch(codex, {}, 'darwin', 'arm64', () => false), codex)
})

test('a task falls back to the headless runner when its program cannot be shown in a terminal', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dwm-terminal-runner-'))
  const { opened, spawn } = fakeSpawn()
  const terminals = new AgentTerminals(() => spawn)
  const calls: string[] = []
  const previous = process.env.PATH
  process.env.PATH = path.join(home, 'empty')
  try {
    const runner = new TerminalRunner('codex', { home, terminals, connectClaude: async () => { throw new Error('not used') }, connectCodex: async () => { throw new Error('not used') },
      locateCodex: () => ({ file: process.execPath, prefix: ['C:\\x\\run.js'], display: 'codex', env: { ELECTRON_RUN_AS_NODE: '1' } }),
      fallback: { kind: 'codex', program: async () => ({ kind: 'codex', available: true, path: '' }), run: async turn => { calls.push(turn.prompt); return { sessionId: 's', text: 'headless', error: '' } } } })
    const result = await runner.run(turn(home, { account: 'own', model: '' }).turn)
    if (process.platform === 'win32') { assert.equal(result.text, 'headless'); assert.deepEqual(calls, ['Add the tests']); assert.equal(opened.length, 0) }
  } finally {
    process.env.PATH = previous
    await terminals.closeAll()
    await rm(home, { recursive: true, force: true })
  }
})

test('agents on the global local model ask for that account: Codex runs as the model given, Claude Code under its own names', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dwm-terminal-runner-'))
  const directory = path.join(home, 'project')
  await mkdir(directory)
  const { opened, spawn } = fakeSpawn()
  const terminals = new AgentTerminals(() => spawn)
  const asked: Array<[string, string]> = []
  const options = { home, terminals, pollInterval: 15, pasteDelay: 1,
    connectClaude: async (model: string, account: string) => { asked.push(['claude', model + '/' + account]); return { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'local-key', model: '', protocol: 'anthropic' as const, direct: false } },
    connectCodex: async (account: string) => { asked.push(['codex', account]); return { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'local-key', model: 'gpt-5.5' } },
    locateClaude: () => ({ file: process.execPath, prefix: [], display: 'claude' }),
    locateCodex: () => ({ file: process.execPath, prefix: ['codex.js'], display: 'codex' }) }
  const codex = turn(directory, { account: 'global', model: '' }), claude = turn(directory, { account: 'global', model: '' })
  const runs = [new TerminalRunner('codex', options).run(codex.turn), new TerminalRunner('claude', options).run(claude.turn)]
  try {
    await until(() => opened.length === 2, 'both terminals')
    const [codexTerminal, claudeTerminal] = [opened.find(item => item.args[0] === 'codex.js')!, opened.find(item => item.args[0] !== 'codex.js')!]
    assert.deepEqual(asked.sort(), [['claude', '/global'], ['codex', 'global']])
    assert.equal(codexTerminal.args[codexTerminal.args.indexOf('--model') + 1], 'gpt-5.5')
    assert.equal(codexTerminal.env.DAILYWORKMATE_MODEL_KEY, 'local-key')
    assert.equal(codexTerminal.env.CODEX_HOME, path.join(home, 'data', 'orchestration', 'codex'))
    assert.ok(!claudeTerminal.args.includes('--model'))
    assert.equal(claudeTerminal.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9')
    assert.ok(!Object.keys(claudeTerminal.env).some(name => /^ANTHROPIC_.*MODEL/.test(name)))
  } finally {
    codex.controller.abort(new Error('Cancelled')); claude.controller.abort(new Error('Cancelled'))
    await Promise.allSettled(runs)
    await terminals.closeAll()
    await rm(home, { recursive: true, force: true })
  }
})

test('a Claude Code task runs in a visible terminal, reports its reply and takes a follow-up in the same terminal', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dwm-terminal-runner-'))
  const directory = path.join(home, 'project')
  await mkdir(directory)
  const { opened, spawn } = fakeSpawn()
  const terminals = new AgentTerminals(() => spawn)
  const runner = new TerminalRunner('claude', { home, terminals, pollInterval: 15, pasteDelay: 1,
    connectClaude: async model => ({ baseURL: 'http://127.0.0.1:9/anthropic', apiKey: 'local-key', model, protocol: 'anthropic', direct: false }),
    connectCodex: async () => { throw new Error('not used') },
    locateClaude: () => ({ file: process.execPath, prefix: [], display: 'claude' }) })
  try {
    const first = turn(directory)
    const result = runner.run(first.turn)
    await until(() => opened.length === 1, 'the terminal')
    const [terminal] = opened
    const session = terminal.args[terminal.args.indexOf('--session-id') + 1]
    assert.match(session, /^[0-9a-f-]{36}$/)
    assert.equal(terminal.cwd, directory)
    assert.equal(terminal.args.at(-1), 'Add the tests')
    assert.ok(!terminal.args.includes('-p'))
    // The app account's own Claude Code configuration, never the user's.
    const config = path.join(home, 'data', 'claude-code', 'config')
    assert.equal(terminal.env.CLAUDE_CONFIG_DIR, config)
    const terminalEvent = first.events.find(event => event.type === 'terminal') as { id: string }
    assert.ok(terminalEvent && terminals.running(terminalEvent.id))
    const mirror = terminals.mirrors.list().find(item => item.id === terminalEvent.id)
    assert.deepEqual(mirror?.task, { run: 'run1', task: 't1' })

    const log = path.join(config, 'projects', 'project', session + '.jsonl')
    await mkdir(path.dirname(log), { recursive: true })
    await writeFile(log, ask('u1', 'Add the tests'))
    await wait(60)
    let settled = false
    void result.then(() => { settled = true })
    await wait(40)
    assert.equal(settled, false, 'a running turn is not an answer')
    await appendFile(log, reply('Tests added in tests/a.test.ts.'))
    assert.deepEqual(await result, { sessionId: session, text: 'Tests added in tests/a.test.ts.', error: '' })
    assert.ok(first.events.some(event => event.type === 'session' && event.id === session))

    // The commander answers: the follow-up is pasted into the same, still running terminal.
    const second = turn(directory, { prompt: 'Also cover errors', sessionId: session })
    const next = runner.run(second.turn)
    await until(() => terminal.input.includes('\r'), 'the follow-up')
    assert.equal(opened.length, 1)
    assert.equal(terminal.input[0], PASTE_START + 'Also cover errors' + PASTE_END)
    let answered = false
    void next.then(() => { answered = true })
    await wait(60)
    assert.equal(answered, false, 'the finished first turn does not answer the follow-up')
    // A question in the terminal is told to whoever started the task, once; the turn goes on after it.
    const refused = line({ type: 'user', timestamp: stamp(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', is_error: true, content: 'This command requires approval' }] } })
    await appendFile(log, ask('u2', 'Also cover errors') + refused)
    await until(() => second.events.some(event => event.type === 'waiting'), 'the waiting event')
    await wait(60)
    assert.deepEqual(second.events.filter(event => event.type === 'waiting'), [{ type: 'waiting', question: 'This command requires approval' }])
    // The user answered in the terminal: the tool ran, then the turn ended.
    const approved = line({ type: 'user', timestamp: stamp(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'y', content: 'ok' }] } })
    await appendFile(log, approved + reply('Error cases covered.'))
    assert.equal((await next).text, 'Error cases covered.')

    // Removing the run closes its terminals.
    await runner.closeRun('run1')
    assert.equal(terminals.has(terminalEvent.id), false)
    assert.equal(terminal.killed, true)
  } finally {
    await terminals.closeAll()
    await rm(home, { recursive: true, force: true })
  }
})

test('a Codex task is matched to its new conversation; an ended terminal and a cancelled task end the turn', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dwm-terminal-runner-'))
  const directory = path.join(home, 'project'), codexRoot = path.join(home, 'codex')
  await mkdir(directory)
  const previous = process.env.CODEX_HOME
  process.env.CODEX_HOME = codexRoot
  const { opened, spawn } = fakeSpawn()
  const terminals = new AgentTerminals(() => spawn)
  const runner = new TerminalRunner('codex', { home, terminals, pollInterval: 15, pasteDelay: 1,
    connectClaude: async () => { throw new Error('not used') }, connectCodex: async () => { throw new Error('not used') },
    locateCodex: () => ({ file: process.execPath, prefix: ['codex.js'], display: 'codex' }) })
  try {
    const long = 'x'.repeat(7000)
    const first = turn(directory, { account: 'own', model: '', prompt: long })
    const result = runner.run(first.turn)
    await until(() => opened.length === 1, 'the terminal')
    const [terminal] = opened
    assert.equal(terminal.args[0], 'codex.js')
    assert.equal(terminal.args[terminal.args.indexOf('--cd') + 1], directory)
    assert.equal(terminal.env.CODEX_HOME, codexRoot)
    // A long task goes to a file the agent reads; the rules open the task.
    const prompt = terminal.args.at(-1)!
    const file = prompt.slice(prompt.lastIndexOf(': ') + 2)
    assert.ok(file.startsWith(path.join(home, 'data', 'orchestration', 'tasks')))
    assert.equal(await readFile(file, 'utf8'), 'You are a worker.\n\n---\n\n' + long)

    const id = randomUUID(), now = new Date(), two = (value: number) => String(value).padStart(2, '0')
    const day = path.join(codexRoot, 'sessions', String(now.getFullYear()), two(now.getMonth() + 1), two(now.getDate()))
    const name = `rollout-${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}T${two(now.getHours())}-${two(now.getMinutes())}-${two(now.getSeconds())}-${id}.jsonl`
    await mkdir(day, { recursive: true })
    const event = (payload: object) => line({ type: 'event_msg', timestamp: stamp(), payload })
    await writeFile(path.join(day, name), line({ type: 'session_meta', timestamp: stamp(), payload: { id, cwd: directory, source: 'cli' } })
      + event({ type: 'task_started', turn_id: 't1' }) + event({ type: 'user_message', message: 'task' })
      + line({ type: 'response_item', timestamp: stamp(), payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Done: 3 files.' }] } })
      + event({ type: 'task_complete' }))
    assert.deepEqual(await result, { sessionId: id, text: 'Done: 3 files.', error: '' })
    const terminalId = (first.events.find(item => item.type === 'terminal') as { id: string }).id
    assert.equal(terminals.mirrors.list().find(item => item.id === terminalId)?.conversation?.id, id)

    // The user quits Codex before the follow-up is answered.
    const second = turn(directory, { account: 'own', model: '', prompt: 'More', sessionId: id })
    const next = runner.run(second.turn)
    await until(() => terminal.input.includes('\r'), 'the follow-up')
    terminal.exit(0)
    assert.match((await next).error, /terminal ended/)

    // A cancelled task closes its terminal.
    const third = turn(directory, { account: 'own', model: '', prompt: 'Again', task: { run: 'run1', task: 't2', title: 'Other' } })
    const cancelled = runner.run(third.turn)
    await until(() => opened.length === 2, 'the second terminal')
    third.controller.abort()
    await assert.rejects(cancelled, /Cancelled/)
    assert.equal(opened[1].killed, true)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous
    await terminals.closeAll()
    await rm(home, { recursive: true, force: true })
  }
})

test('an interrupted turn waits for the user to go on, and ends the task\'s turn when nobody does', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dwm-terminal-runner-'))
  const directory = path.join(home, 'project'), codexRoot = path.join(home, 'codex')
  await mkdir(directory)
  const previous = process.env.CODEX_HOME
  process.env.CODEX_HOME = codexRoot
  const { opened, spawn } = fakeSpawn()
  const terminals = new AgentTerminals(() => spawn)
  const runner = new TerminalRunner('codex', { home, terminals, pollInterval: 15, pasteDelay: 1, interruptGrace: 150,
    connectClaude: async () => { throw new Error('not used') }, connectCodex: async () => { throw new Error('not used') },
    locateCodex: () => ({ file: process.execPath, prefix: ['codex.js'], display: 'codex' }) })
  const event = (payload: object) => line({ type: 'event_msg', timestamp: stamp(), payload })
  const answer = (text: string) => line({ type: 'response_item', timestamp: stamp(), payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text }] } })
  const rollout = async (task: string) => {
    const id = randomUUID(), now = new Date(), two = (value: number) => String(value).padStart(2, '0')
    const day = path.join(codexRoot, 'sessions', String(now.getFullYear()), two(now.getMonth() + 1), two(now.getDate()))
    await mkdir(day, { recursive: true })
    const file = path.join(day, `rollout-${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}T${two(now.getHours())}-${two(now.getMinutes())}-${two(now.getSeconds())}-${id}.jsonl`)
    await writeFile(file, line({ type: 'session_meta', timestamp: stamp(), payload: { id, cwd: directory, source: 'cli' } }) + event({ type: 'task_started', turn_id: task }) + event({ type: 'user_message', message: task }))
    return { id, file }
  }
  try {
    // Interrupted (Esc), then the user types a correction: that turn's reply is the report.
    const first = turn(directory, { account: 'own', model: '', task: { run: 'run1', task: 't1', title: 'One' } })
    const result = runner.run(first.turn)
    await until(() => opened.length === 1, 'the terminal')
    const one = await rollout('first')
    await appendFile(one.file, event({ type: 'turn_aborted', reason: 'interrupted' }))
    await wait(60)
    await appendFile(one.file, event({ type: 'task_started', turn_id: 'second' }) + event({ type: 'user_message', message: 'only the README' }) + answer('README checked.') + event({ type: 'task_complete' }))
    assert.deepEqual(await result, { sessionId: one.id, text: 'README checked.', error: '' })

    // Interrupted and left alone: the turn ends, so the commander hears of it.
    const second = turn(directory, { account: 'own', model: '', task: { run: 'run1', task: 't2', title: 'Two' } })
    const started = Date.now(), ended = runner.run(second.turn)
    await until(() => opened.length === 2, 'the second terminal')
    const two = await rollout('second task')
    await appendFile(two.file, event({ type: 'turn_aborted', reason: 'interrupted' }))
    const value = await ended
    assert.equal(value.sessionId, two.id)
    assert.match(value.error, /interrupted in its terminal/)
    assert.ok(Date.now() - started >= 150, 'after the grace period')
    assert.equal(opened[1].killed, false, 'its terminal stays open')
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous
    await terminals.closeAll()
    await rm(home, { recursive: true, force: true })
  }
})

test('a menu on an agent\'s screen before its conversation starts is reported as waiting, once, and cleared when answered', async () => {
  // What Codex showed a new agent in the app's own Codex folder (a model announcement), and Claude Code's trust question.
  const codex = '  Meet GPT-6 Sol\n  Our latest Sol is more intelligent.\n\n› 1. Try new model\n  2. Use existing model\n\n  enter/esc confirm · ctrl+c quit'
  assert.equal(screenMenu(codex), 'Meet GPT-6 Sol — Our latest Sol is more intelligent.')
  assert.equal(screenMenu('│ Do you trust the files in this folder? │\n│ ❯ 1. Yes, proceed │\n│   2. No, exit │'), 'Do you trust the files in this folder?')
  assert.equal(screenMenu('• Done.\n1. first point\n› Ask Codex to do anything'), '', 'a numbered list in a reply is no menu')

  const home = await mkdtemp(path.join(os.tmpdir(), 'dwm-terminal-runner-'))
  const directory = path.join(home, 'project'), codexRoot = path.join(home, 'codex')
  await mkdir(directory)
  const previous = process.env.CODEX_HOME
  process.env.CODEX_HOME = codexRoot
  const { opened, spawn } = fakeSpawn()
  const terminals = new AgentTerminals(() => spawn)
  const runner = new TerminalRunner('codex', { home, terminals, pollInterval: 15, pasteDelay: 1,
    connectClaude: async () => { throw new Error('not used') }, connectCodex: async () => { throw new Error('not used') },
    locateCodex: () => ({ file: process.execPath, prefix: ['codex.js'], display: 'codex' }) })
  try {
    const first = turn(directory, { account: 'own', model: '' })
    const result = runner.run(first.turn)
    await until(() => opened.length === 1, 'the terminal')
    const id = (first.events.find(item => item.type === 'terminal') as { id: string }).id
    terminals.mirrors.data(id, codex.replace(/\n/g, '\r\n'))
    await until(() => first.events.some(item => item.type === 'waiting'), 'the menu')
    await wait(60)
    assert.deepEqual(first.events.filter(item => item.type === 'waiting'), [{ type: 'waiting', question: 'a menu in its terminal: Meet GPT-6 Sol — Our latest Sol is more intelligent.' }])
    terminals.mirrors.data(id, '\x1b[2J\x1b[H› Ask Codex to do anything')
    await until(() => first.events.some(item => item.type === 'partial'), 'the menu answered')
    first.controller.abort()
    await assert.rejects(result, /Cancelled/)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous
    await terminals.closeAll()
    await rm(home, { recursive: true, force: true })
  }
})
