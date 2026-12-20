import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { CommanderHub, commanderInstructions, promptState, type CommanderDelivery } from '../../src/main/agents/commanderHub.ts'
import type { AgentResult, AgentRunner, AgentTurn } from '../../src/main/agents/runner.ts'
import type { AgentTool } from '../../src/main/agents/workspaceTools.ts'
import { validateCommanderSetup, type CommanderProfile } from '../../src/shared/commander.ts'
import type { AgentKind } from '../../src/shared/orchestration.ts'

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean, label: string) {
  for (let index = 0; index < 300; index++) { if (check()) return; await wait(5) }
  assert.fail('Timed out waiting for ' + label)
}

/** A runner whose turns end when the test says so. */
function fakeRunner(kind: AgentKind) {
  const turns: Array<{ turn: AgentTurn; finish: (result: Partial<AgentResult>) => void }> = []
  const runner: AgentRunner = {
    kind, program: async () => ({ kind, available: true, path: kind }),
    run: turn => new Promise<AgentResult>((resolve, reject) => {
      turn.signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true })
      turns.push({ turn, finish: result => resolve({ sessionId: result.sessionId ?? 'session-' + turns.length, text: result.text ?? '', error: result.error ?? '' }) })
    }),
  }
  return { runner, turns }
}

const ROSTER = validateCommanderSetup({ models: ['deepseek-v4', 'glm-5'], workers: [
  { kind: 'codex', account: 'own', model: '', name: 'Codex', note: 'tests and refactors', mode: 'terminal' },
  { kind: 'builtin', account: 'app', model: 'deepseek-v4', name: 'DeepSeek', note: '', mode: 'background' },
] })

async function setup(options: { writable?: boolean; commands?: boolean; ready?: () => boolean; globalModel?: () => string } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dwm-commander-'))
  const project = path.join(home, 'project'), other = path.join(home, 'other')
  await mkdir(path.join(project, 'sub'), { recursive: true }); await mkdir(other)
  const runners = { claude: fakeRunner('claude'), codex: fakeRunner('codex'), builtin: fakeRunner('builtin') }
  const visible = { claude: fakeRunner('claude'), codex: fakeRunner('codex') }
  let tools: readonly AgentTool[] = []
  const released: string[] = [], typed: string[] = [], closed: string[] = []
  const closeTask = async (run: string, task: string) => { closed.push(run + '/' + task) }
  let opened = 0
  const delivery: CommanderDelivery = {
    ready: async () => (options.ready ?? (() => true))(),
    type: async (_terminal, text) => { typed.push(text); return true },
    screen: async () => 'screen line',
  }
  const hub = new CommanderHub({ home, retryInterval: 20, globalModel: options.globalModel,
    server: { open: async list => { tools = list; const token = 'token-' + ++opened; return { url: 'http://127.0.0.1:1/mcp', token, release: () => { released.push(token) } } } },
    runners: { claude: runners.claude.runner, codex: runners.codex.runner, builtin: runners.builtin.runner },
    terminals: { claude: { ...visible.claude.runner, closeTask }, codex: { ...visible.codex.runner, closeTask } },
    programs: async () => [{ kind: 'claude', available: true, path: '' }, { kind: 'codex', available: true, path: '' }, { kind: 'builtin', available: true, path: '' }] })
  hub.setDelivery(delivery)
  const link = await hub.attach({ session: 'work-1', terminal: 'term-1', workers: ROSTER.workers, models: ROSTER.models,
    scope: { directory: project, folders: [{ path: project, writable: options.writable ?? true }], commands: options.commands ?? true } })
  const call = (name: string, args: Record<string, unknown> = {}, signal = new AbortController().signal) => {
    const tool = tools.find(item => item.name === name)
    assert.ok(tool, 'tool ' + name)
    return tool.run(args, signal)
  }
  return { home, project: await realpath(project), other, hub, link, runners, visible, call, typed, released, closed, cleanup: async () => { await hub.close(); await rm(home, { recursive: true, force: true }) } }
}

test('the input line of an agent screen: empty, a draft, or not shown', () => {
  assert.equal(promptState('Done.\n────────\n> \n────────\n  ? for shortcuts'), 'empty')
  assert.equal(promptState('│ > fix the tests   │'), 'draft')
  assert.equal(promptState('❯ \n'), 'empty')
  assert.equal(promptState('> Try "refactor <filepath>"'), 'empty')
  assert.equal(promptState('Do you want to proceed?\n❯ 1. Yes\n  2. No'), 'none')
  assert.equal(promptState('compiling...'), 'none')
  assert.equal(promptState('• Done.\n\n› Ask Codex to do anything\n\n  gpt-5.5 · 100% context left'), 'empty', 'Codex with its placeholder')
  assert.equal(promptState('› Ask a follow-up question\n'), 'empty')
  assert.equal(promptState('› fix the build\n'), 'draft')
})

test('the commander is told about its tools and the user\'s agents', async () => {
  const { link, call, cleanup } = await setup()
  try {
    assert.equal(link.token, 'token-1')
    assert.match(link.instructions, /start_agent/)
    assert.match(link.instructions, /codex \(Codex: Codex, own sign-in, default model; visible terminal; tests and refactors\)/)
    assert.match(link.instructions, /ask the user first/)
    const listed = await call('list_agents')
    assert.match(listed, /- codex: Codex — Codex, own sign-in, default model; visible terminal — tests and refactors/)
    assert.match(listed, /- deepseek: DeepSeek — built-in agent, model deepseek-v4; background/)
    assert.match(listed, /Models of this application.*\(2\): deepseek-v4, glm-5/)
    assert.match(listed, /read and write/)
    assert.match(await call('list_agents', { search: 'glm' }), /\(1 matching "glm"\): glm-5/)
    assert.match(commanderInstructions([]), /none set up/)
  } finally { await cleanup() }
})

test('an agent starts on its task, reports when idle, and continues with a follow-up', async () => {
  let idle = false
  const { project, call, visible, runners, typed, hub, cleanup } = await setup({ ready: () => idle })
  try {
    const started = await call('start_agent', { agent: 'codex', title: 'Fix the tests', task: 'Make npm test pass.' })
    assert.match(started, /^Started a1: Codex .* in a visible terminal; it may change /)
    await until(() => visible.codex.turns.length === 1, 'the terminal turn')
    const { turn } = visible.codex.turns[0]
    assert.equal(runners.codex.turns.length, 0, 'terminal agents do not run headless')
    assert.equal(turn.directory, project)
    assert.equal(turn.native, 'write')
    assert.equal(turn.prompt, 'Make npm test pass.')
    assert.match(turn.instructions, /You are Codex/)
    assert.deepEqual(turn.task, { run: 'commander:work-1', task: 'a1', title: 'a1 · Fix the tests' })
    turn.onEvent({ type: 'terminal', id: 'agent-term' })
    assert.equal(hub.state('work-1').workers[0].terminal, 'agent-term')

    // A message while it works waits for the end of the turn.
    assert.match(await call('message_agent', { agent_id: 'a1', message: 'Also run the linter.' }), /sent when its current turn ends/)
    visible.codex.turns[0].finish({ sessionId: 'thread-1', text: 'All 40 tests pass.' })
    await until(() => visible.codex.turns.length === 2, 'the queued message')
    assert.equal(visible.codex.turns[1].turn.prompt, 'Also run the linter.')
    assert.equal(visible.codex.turns[1].turn.sessionId, 'thread-1')

    // The report waits while the commander is busy, then is typed in once.
    await wait(60)
    assert.equal(typed.length, 0)
    assert.equal(hub.state('work-1').reports, 1)
    idle = true
    await until(() => typed.length === 1, 'the report')
    assert.match(typed[0], /^<agent-report id="a1" agent="Codex" event="done" title="Fix the tests">\nAll 40 tests pass.\n<\/agent-report>/)
    assert.match(typed[0], /working on your queued message now/)
    assert.match(typed[0], /not messages from the user/)
    assert.equal(hub.state('work-1').reports, 0)
  } finally { await cleanup() }
})

test('wait_agents hands out the report instead of typing it', async () => {
  const { call, runners, typed, cleanup } = await setup({ ready: () => false })
  try {
    assert.match(await call('start_agent', { agent: 'deepseek', title: 'Summarize', task: 'Summarize README.md' }), /in the background/)
    await until(() => runners.builtin.turns.length === 1, 'the background turn')
    const { turn } = runners.builtin.turns[0]
    assert.equal(turn.native, 'none', 'the built-in agent reaches the folder through tools')
    assert.ok(turn.tools.some(tool => tool.name === 'write_file'))
    assert.equal(turn.model, 'deepseek-v4')
    const waiting = call('wait_agents', { timeout_seconds: 5 })
    await wait(20)
    turn.onEvent({ type: 'text', text: 'Reading README.md' })
    runners.builtin.turns[0].finish({ text: 'It is a proxy.' })
    const result = await waiting
    assert.match(result, /<agent-report id="a1" agent="DeepSeek" event="done" title="Summarize">\nIt is a proxy.\n<\/agent-report>/)
    assert.equal(await call('wait_agents'), 'No agent is running and no report is waiting.')
    await wait(60)
    assert.equal(typed.length, 0)
    const status = await call('agent_status', { agent_id: 'a1' })
    assert.match(status, /a1 \[done\] "Summarize"/)
    assert.match(status, /Last reply:\nIt is a proxy\./)
    assert.match(status, /- text: Reading README.md/)
  } finally { await cleanup() }
})

test('a timed-out wait leaves the agent running; an agent waiting for the user is reported once', async () => {
  const { call, visible, typed, cleanup } = await setup()
  try {
    await call('start_agent', { agent: 'codex', title: 'Deploy check', task: 'Check the deploy script' })
    await until(() => visible.codex.turns.length === 1, 'the turn')
    assert.match(await call('wait_agents', { agent_ids: ['a1'], timeout_seconds: 1 }), /^Still running after 1s: a1/)
    visible.codex.turns[0].turn.onEvent({ type: 'waiting', question: 'Allow rm -rf build?' })
    const first = await call('wait_agents', { agent_ids: ['a1'], timeout_seconds: 1 })
    assert.match(first, /event="waiting"/)
    assert.match(first, /It waits for an answer in its terminal: Allow rm -rf build\?/)
    assert.match(await call('wait_agents', { agent_ids: ['a1'], timeout_seconds: 1 }), /^Still running/, 'the same question is not returned again')
    await wait(60)
    assert.equal(typed.length, 0, 'wait_agents took the waiting report')
  } finally { await cleanup() }
})

test('agents never get wider access than the commander', async () => {
  const narrow = await setup({ commands: false })
  try {
    assert.match(await narrow.call('start_agent', { agent: 'codex', title: 'Look', task: 'Read it' }), /it only reads/)
    await until(() => narrow.visible.codex.turns.length === 1, 'the turn')
    assert.equal(narrow.visible.codex.turns[0].turn.native, 'read')
    await assert.rejects(narrow.call('start_agent', { agent: 'codex', title: 'Edit', task: 'Change it', access: 'write' }), /may only read/)
    await assert.rejects(narrow.call('start_agent', { agent: 'codex', title: 'Elsewhere', task: 'x', folder: narrow.other }), /only work in the folders of this session/)
    await assert.rejects(narrow.call('start_agent', { agent: 'codex', title: 'Missing', task: 'x', folder: 'nowhere' }), /Folder not found/)
    assert.match(await narrow.call('start_agent', { agent: 'codex', title: 'Sub', task: 'x', folder: 'sub' }), /only reads .*sub\./)
  } finally { await narrow.cleanup() }
})

test('choosing an agent: the roster, or a named program and model', async () => {
  const { call, runners, cleanup } = await setup()
  try {
    await assert.rejects(call('start_agent', { title: 'x', task: 'x' }), /Name the agent \(codex, deepseek\)\. If the user did not say/)
    await assert.rejects(call('start_agent', { agent: 'gemini', title: 'x', task: 'x' }), /Unknown agent "gemini"\. The user's agents: codex, deepseek/)
    await assert.rejects(call('start_agent', { agent: 'codex', model: 'o3', title: 'x', task: 'x' }), /Agent "codex" is Codex on Codex, own sign-in, default model: leave out account and model/)
    await assert.rejects(call('start_agent', { program: 'builtin', model: 'gpt-x', title: 'x', task: 'x' }), /not a model of this application/)
    // What the commander tried in a live test: the user's Codex is set up on another account, so its own sign-in is refused.
    await assert.rejects(call('start_agent', { program: 'builtin', model: 'glm-5', title: 'Docs', task: 'x' }), /built-in agent on built-in agent, model glm-5 is not one of the user's agents: codex \(Codex, own sign-in, default model\), deepseek .*user_asked: true/)
    assert.match(await call('start_agent', { program: 'builtin', model: 'glm-5', user_asked: true, title: 'Docs', task: 'x', mode: 'terminal' }), /no terminal; it runs in the background/)
    assert.match(await call('start_agent', { program: 'claude', model: 'glm-5', user_asked: true, title: 'Review', task: 'x', mode: 'background' }), /Claude Code \(Claude Code, model of this application, model glm-5\) in the background/)
    await until(() => runners.claude.turns.length === 1, 'the headless Claude turn')
    assert.equal(runners.claude.turns[0].turn.account, 'app')
    // The agent's own account and model repeated, or the program on exactly what the user set up: that agent.
    assert.match(await call('start_agent', { agent: 'codex', account: 'own', title: 'Same', task: 'x', mode: 'background' }), /Started a3: Codex \(Codex, own sign-in, default model\)/)
    assert.match(await call('start_agent', { program: 'codex', account: 'own', title: 'Same again', task: 'x' }), /Started a4: Codex \(Codex, own sign-in, default model\) in a visible terminal/)
  } finally { await cleanup() }
})

test('the global local model: listed with the forced model, chosen without a model', async () => {
  let forced = 'kilo-free/kilo-auto/free'
  const { call, runners, cleanup } = await setup({ globalModel: () => forced })
  try {
    assert.match(await call('list_agents'), /Account "global".*its forced model, now kilo-free\/kilo-auto\/free\./)
    await assert.rejects(call('start_agent', { program: 'codex', account: 'global', model: 'gpt-5.5', title: 'x', task: 'x' }), /takes no model/)
    await assert.rejects(call('start_agent', { program: 'codex', account: 'global', title: 'Check', task: 'x', mode: 'background' }), /not one of the user's agents/)
    assert.match(await call('start_agent', { program: 'codex', account: 'global', user_asked: true, title: 'Check', task: 'x', mode: 'background' }), /\(Codex, global local model\) in the background/)
    await until(() => runners.codex.turns.length === 1, 'the headless Codex turn')
    assert.deepEqual([runners.codex.turns[0].turn.account, runners.codex.turns[0].turn.model], ['global', ''])
    forced = ''
    assert.match(await call('list_agents'), /which is OFF now/)
  } finally { await cleanup() }
})

test('stopping an agent sends no report; the commander\'s token ends with its terminal', async () => {
  const { hub, call, visible, typed, released, cleanup } = await setup()
  try {
    await call('start_agent', { agent: 'codex', title: 'Long job', task: 'x' })
    await until(() => visible.codex.turns.length === 1, 'the turn')
    assert.equal(await call('stop_agent', { agent_id: 'a1' }), 'Stopped a1.')
    await until(() => hub.state('work-1').workers[0].status === 'stopped', 'the stop')
    await wait(60)
    assert.equal(typed.length, 0)
    hub.detach('work-1', 'other-terminal')
    assert.deepEqual(released, [], 'another terminal does not end the tools')
    hub.detach('work-1', 'term-1')
    assert.deepEqual(released, ['token-1'])
    assert.equal(hub.state('work-1').attached, false)
    assert.equal(hub.state('work-1').workers.length, 1, 'agents stay for the next terminal of the session')
  } finally { await cleanup() }
})

test('the user closes agents: a finished one leaves with its terminal, a running one is stopped, neither reports', async () => {
  const { hub, call, visible, typed, closed, cleanup } = await setup({ ready: () => false })
  try {
    await call('start_agent', { agent: 'codex', title: 'Short job', task: 'x' })
    await until(() => visible.codex.turns.length === 1, 'the first turn')
    visible.codex.turns[0].turn.onEvent({ type: 'terminal', id: 'agent-term' })
    visible.codex.turns[0].finish({ text: 'Finished.' })
    await until(() => hub.state('work-1').workers[0].status === 'done', 'the end of the turn')
    assert.equal(hub.state('work-1').reports, 1)
    await hub.remove('work-1', 'a1')
    assert.deepEqual(closed, ['commander:work-1/a1'], 'its terminal closes')
    assert.deepEqual(hub.state('work-1').workers, [])
    assert.equal(hub.state('work-1').reports, 0, 'its waiting report is dropped')
    await assert.rejects(call('message_agent', { agent_id: 'a1', message: 'more' }), /The user closed agent "a1"/)

    await call('start_agent', { agent: 'codex', title: 'Long job', task: 'y' })
    await until(() => visible.codex.turns.length === 2, 'the second turn')
    assert.match(await call('message_agent', { agent_id: 'a2', message: 'queued' }), /sent when its current turn ends/)
    await hub.remove('work-1', 'a2')
    assert.ok(visible.codex.turns[1].turn.signal.aborted, 'a running agent is stopped')
    assert.deepEqual(closed, ['commander:work-1/a1', 'commander:work-1/a2'])
    await wait(60)
    assert.equal(visible.codex.turns.length, 2, 'its queued message is not sent')
    assert.deepEqual(hub.state('work-1').workers, [])
    assert.equal(hub.state('work-1').reports, 0)
    assert.equal(typed.length, 0)
    await hub.remove('work-1', 'a2')
    assert.match(await call('list_agents'), /Agents you started:\n- none/)
  } finally { await cleanup() }
})

test('the user moves the commander to other folders: new agents work there, old ones are not continued outside them', async () => {
  const { hub, call, visible, project, other, cleanup } = await setup()
  try {
    await call('start_agent', { agent: 'codex', title: 'Old folder', task: 'x' })
    await until(() => visible.codex.turns.length === 1, 'the first turn')
    visible.codex.turns[0].finish({ text: 'Done here.' })
    await until(() => hub.state('work-1').workers[0].status === 'done', 'the end of the turn')
    // The tab restarts in the other folder: the old terminal ends, the new one attaches.
    await hub.attach({ session: 'work-1', terminal: 'term-2', workers: ROSTER.workers, models: ROSTER.models,
      scope: { directory: other, folders: [{ path: other, writable: true }], commands: true } })
    hub.detach('work-1', 'term-1')
    assert.equal(hub.state('work-1').attached, true, 'the old terminal ending does not detach the new one')
    const listed = await call('list_agents')
    assert.match(listed, new RegExp('Folders agents may work in: ' + other.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&') + ' \\(read and write\\)'))
    assert.doesNotMatch(listed.split('Agents you started')[0], new RegExp(project.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')))
    await assert.rejects(call('message_agent', { agent_id: 'a1', message: 'more' }), /is no longer a folder of this session/)
    await assert.rejects(call('start_agent', { agent: 'codex', title: 'Old again', task: 'y', folder: project }), /only work in the folders of this session/)
    assert.match(await call('start_agent', { agent: 'codex', title: 'New folder', task: 'z' }), /^Started a2: /)
    await until(() => visible.codex.turns.length === 2, 'the new agent')
    assert.equal(visible.codex.turns[1].turn.directory, await realpath(other))

    // Read only now: an agent that may change files there is not continued.
    visible.codex.turns[1].finish({ text: 'ok' })
    await until(() => hub.state('work-1').workers[1].status === 'done', 'the second turn')
    await hub.attach({ session: 'work-1', terminal: 'term-3', workers: ROSTER.workers, models: ROSTER.models,
      scope: { directory: other, folders: [{ path: other, writable: false }], commands: false } })
    await assert.rejects(call('message_agent', { agent_id: 'a2', message: 'edit it' }), /this session may now only read/)
  } finally { await cleanup() }
})

test('the roster is checked: programs, accounts and modes', () => {
  const checked = validateCommanderSetup({ models: ['m'], workers: [{ kind: 'builtin', account: 'own', model: 'm', name: '', note: '', mode: 'terminal' } as CommanderProfile] })
  assert.deepEqual(checked.workers[0], { kind: 'builtin', account: 'app', model: 'm', id: 'm', name: 'm', note: '', mode: 'background' })
  assert.throws(() => validateCommanderSetup({ models: [], workers: [{ kind: 'builtin', account: 'app', model: '', name: 'x', note: '', mode: 'background' }] }), /Choose a model/)
  const global = validateCommanderSetup({ models: [], workers: [{ kind: 'codex', account: 'global', model: 'gpt-x', name: 'Codex', note: '', mode: 'background' }] }).workers[0]
  assert.deepEqual([global.account, global.model], ['global', ''])
  assert.throws(() => validateCommanderSetup({ models: [], workers: Array.from({ length: 9 }, () => ({ kind: 'codex', account: 'own', model: '', name: 'c', note: '', mode: 'terminal' })) }), /at most 8/)
})

test('a group\'s folders on servers: the commander is told of every folder, reads server folders, and only the built-in agent works there', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dwm-commander-'))
  const project = path.join(home, 'project'), other = path.join(home, 'other')
  await mkdir(project); await mkdir(other)
  const runners = { claude: fakeRunner('claude'), codex: fakeRunner('codex'), builtin: fakeRunner('builtin') }
  const calls: Array<[string, unknown[]]> = []
  const ssh = async <T,>(operation: string, args: unknown[] = []): Promise<T> => {
    calls.push([operation, args])
    if (operation === 'describePath') return { path: args[1], directory: true, file: false, size: 0 } as T
    if (operation === 'list') return { entries: [{ name: 'paper.tex', type: 'file', size: 12 }] } as T
    throw new Error('unexpected ' + operation)
  }
  let tools: readonly AgentTool[] = []
  const hub = new CommanderHub({ home, retryInterval: 20, ssh: ssh as never,
    server: { open: async list => { tools = list; return { url: 'http://127.0.0.1:1/mcp', token: 't', release: () => {} } } },
    runners: { claude: runners.claude.runner, codex: runners.codex.runner, builtin: runners.builtin.runner },
    programs: async () => [{ kind: 'claude', available: true, path: '' }, { kind: 'codex', available: true, path: '' }, { kind: 'builtin', available: true, path: '' }] })
  const call = (name: string, args: Record<string, unknown> = {}) => tools.find(item => item.name === name)!.run(args, new AbortController().signal)
  try {
    const link = await hub.attach({ session: 'work-1', terminal: 'term-1', workers: ROSTER.workers, models: ROSTER.models,
      scope: { directory: project, folders: [{ path: project, writable: true }, { path: other, writable: false }], commands: true,
        servers: [{ key: 'papers', hostId: 'h1', hostName: 'lab', path: '/data/papers', writable: true, commands: true }] } })
    assert.match(link.instructions, /This session covers 3 folders/)
    assert.ok(link.instructions.includes(project + ' (read and write; your current directory)'))
    assert.ok(link.instructions.includes(other + ' (read only)'))
    assert.match(link.instructions, /lab:\/data\/papers \(on an SSH server, read and write; read it with your server_\* tools, project "papers"/)
    assert.match(link.instructions, /not only your current directory/)
    assert.deepEqual(tools.filter(tool => tool.name.startsWith('server_')).map(tool => tool.name), ['server_list_files', 'server_find_files', 'server_search_text', 'server_read_file'])
    assert.match(await call('server_list_files'), /paper\.tex/)
    assert.deepEqual(calls.at(-1), ['list', ['h1', '/data/papers']])
    assert.match(await call('list_agents'), /lab:\/data\/papers \(SSH server folder "papers", read and write; built-in agent only\)/)

    await assert.rejects(() => call('start_agent', { agent: 'codex', title: 'Papers', task: 'Count the papers', folder: 'lab:/data/papers' }), /runs on this computer and cannot work in lab:\/data\/papers/)
    assert.match(await call('start_agent', { agent: 'deepseek', title: 'Papers', task: 'Count the papers', folder: 'papers' }), /Started a1: .* may change lab:\/data\/papers/)
    await until(() => runners.builtin.turns.length === 1, 'the built-in agent')
    const { turn } = runners.builtin.turns[0]
    assert.match(turn.instructions, /Folder: lab:\/data\/papers \(on the SSH server lab/)
    assert.ok(turn.tools.some(tool => tool.name === 'run_command'))
    assert.match(await turn.tools.find(tool => tool.name === 'list_files')!.run({}, new AbortController().signal), /paper\.tex/)
    assert.deepEqual(calls.at(-1), ['list', ['h1', '/data/papers']])
    assert.equal(hub.state('work-1').workers[0].directory, 'lab:/data/papers')
    assert.equal('server' in hub.state('work-1').workers[0], false)
  } finally { await hub.close(); await rm(home, { recursive: true, force: true }) }
})
