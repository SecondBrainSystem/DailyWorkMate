import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { applyCliVariables, expandCliValue, formatCliVariables, parseCliVariables, readCliEnvironments } from '../../src/shared/cliEnvironments.ts'
import { validateAgentChoice } from '../../src/shared/orchestration.ts'
import { readCommanderRoster } from '../../src/shared/commander.ts'
import { readTerminalCli } from '../../src/shared/companion.ts'
import { CliEnvironmentStore } from '../../src/main/agents/cliEnvironments.ts'
import { AgentToolServer } from '../../src/main/agents/toolServer.ts'
import { ClaudeRunner } from '../../src/main/agents/claudeRunner.ts'
import { CodexRunner } from '../../src/main/agents/codexRunner.ts'
import { AgentTerminals } from '../../src/main/agents/agentTerminals.ts'
import { TerminalRunner } from '../../src/main/agents/terminalRunner.ts'
import type { AgentTurn } from '../../src/main/agents/runner.ts'
import type { TerminalSpawn } from '../../src/main/companion/terminalProcess.ts'

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
const temporary = async (t: test.TestContext) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dwm-cli-env-'))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
  return home
}
/** A cipher that is easy to check: nothing of the plain text stays readable. */
const cipher = { available: () => true, encrypt: (text: string) => 'sealed:' + Buffer.from(text).toString('base64'), decrypt: (value: string) => Buffer.from(value.replace(/^sealed:/, ''), 'base64').toString() }

test('lines typed in PowerShell, cmd or a POSIX shell become variables, kept as written until launch', () => {
  const { variables, errors } = parseCliVariables([
    '# the second account',
    '$env:CODEX_HOME = "$env:USERPROFILE\\.codex-work"',
    "$Env:NOTE = 'cost $5 at 50%'",
    'set "HTTPS_PROXY=http://127.0.0.1:7890"',
    'export PATH="$HOME/bin:$PATH"',
    '$env:A = "1"; $env:B = 2',
    'Remove-Item Env:OPENAI_API_KEY',
    'unset ANTHROPIC_API_KEY',
    'rem cmd comment',
    'PLAIN=C:\\Program Files\\x',
    '',
  ].join('\r\n'))
  assert.deepEqual(errors, [])
  assert.deepEqual(variables, [
    { name: 'CODEX_HOME', value: '$env:USERPROFILE\\.codex-work' }, { name: 'NOTE', value: 'cost $$5 at 50%%' }, { name: 'HTTPS_PROXY', value: 'http://127.0.0.1:7890' },
    { name: 'PATH', value: '$HOME/bin:$PATH' }, { name: 'A', value: '1' }, { name: 'B', value: '2' }, { name: 'OPENAI_API_KEY', value: '' }, { name: 'ANTHROPIC_API_KEY', value: '' },
    { name: 'PLAIN', value: 'C:\\Program Files\\x' },
  ])
  // Saved as NAME=value lines, they read back the same.
  assert.deepEqual(parseCliVariables(formatCliVariables(variables)), { variables, errors: [] })
  // The program itself, other commands and the application's own variables are refused, line by line in both languages.
  const refused = parseCliVariables('$env:CODEX_HOME = "x"; codex\nconda activate work\nDAILYWORKMATE_MODEL_KEY=1\nset ELECTRON_RUN_AS_NODE=1').errors
  assert.equal(refused.length, 4)
  assert.match(refused[0], /^第 1 行：.*codex.* \/ Line 1: Leave out codex/)
  assert.match(refused[1], /^第 2 行：.* \/ Line 2: This is not a variable setting/)
  assert.match(refused[2], /Line 3: DAILYWORKMATE_MODEL_KEY is set by this application/)
  assert.match(refused[3], /Line 4: ELECTRON_RUN_AS_NODE is set by this application/)
})

test('values are filled in at launch: every shell\'s references, a leading ~, PATH by any spelling on Windows, empty values removed', () => {
  const lookup = (name: string) => ({ USERPROFILE: 'C:\\Users\\me', HOME: '/home/me' } as Record<string, string>)[name]
  assert.equal(expandCliValue('$env:USERPROFILE\\.codex-work', lookup, '~'), 'C:\\Users\\me\\.codex-work')
  assert.equal(expandCliValue('%USERPROFILE%\\a;${HOME}/b;$HOME/c;${env:USERPROFILE}', lookup, '~'), 'C:\\Users\\me\\a;/home/me/b;/home/me/c;C:\\Users\\me')
  assert.equal(expandCliValue('cost $$5 at 50%% $NOPE.', lookup, '~'), 'cost $5 at 50% .')
  assert.equal(expandCliValue('~/.codex-b', lookup, '/home/me'), '/home/me/.codex-b')
  assert.equal(expandCliValue('a~b', lookup, '/home/me'), 'a~b')

  const base = { Path: 'C:\\Windows', USERPROFILE: 'C:\\Users\\me', OPENAI_API_KEY: 'secret', UNSET: undefined }
  const windows = applyCliVariables(base, [{ name: 'CODEX_HOME', value: '$env:USERPROFILE\\.codex-work' }, { name: 'PATH', value: 'C:\\tools;$env:PATH' }, { name: 'openai_api_key', value: '' }],
    { platform: 'win32', home: 'C:\\Users\\me' })
  assert.deepEqual(windows, { USERPROFILE: 'C:\\Users\\me', CODEX_HOME: 'C:\\Users\\me\\.codex-work', PATH: 'C:\\tools;C:\\Windows' })
  assert.deepEqual(base.Path, 'C:\\Windows', 'the base is not changed')
  // Elsewhere names keep their case, and no inherited property of an object is taken for a variable.
  const posix = applyCliVariables({ PATH: '/usr/bin', HOME: '/home/me' }, [{ name: 'PATH', value: '$HOME/bin:$PATH' }, { name: 'path', value: 'x' }, { name: 'C', value: '[$constructor]' }], { platform: 'linux', home: '/home/me' })
  assert.deepEqual(posix, { PATH: '/home/me/bin:/usr/bin', HOME: '/home/me', path: 'x', C: '[]' })
})

test('agent choices keep a launch environment only for Claude Code or Codex on its own sign-in', () => {
  assert.equal(validateAgentChoice({ kind: 'codex', account: 'own', model: '', environment: ID }).environment, ID)
  assert.equal(validateAgentChoice({ kind: 'codex', account: 'app', model: 'm', environment: ID }).environment, undefined)
  assert.equal(validateAgentChoice({ kind: 'builtin', account: 'own', model: 'm', environment: ID }).environment, undefined)
  assert.equal(validateAgentChoice({ kind: 'claude', account: 'own', model: '', environment: '../x' }).environment, undefined)
  assert.deepEqual(readCommanderRoster([{ kind: 'codex', account: 'own', model: '', name: 'team', environment: ID }, { kind: 'claude', account: 'global', environment: ID }]).map(item => item.environment), [ID, undefined])
  assert.deepEqual(readTerminalCli({ kind: 'codex', account: 'own', environment: ID }), { kind: 'codex', account: 'own', environment: ID })
  assert.throws(() => readTerminalCli({ kind: 'codex', account: 'app', environment: ID }), /launch environment/)
  assert.deepEqual(readCliEnvironments([{ id: ID, kind: 'codex', name: 'team', variables: [{ name: 'CODEX_HOME', value: 'x' }] }, { id: ID, kind: 'codex', name: 'twice', variables: [{ name: 'A', value: '1' }] }, { kind: 'claude' }]).map(item => item.name), ['team'])
})

test('launch environments are saved encrypted, applied for their program only, and a damaged file is kept aside', async t => {
  const home = await temporary(t), file = path.join(home, 'data', 'agents', 'cli-environments.json')
  const store = new CliEnvironmentStore(file, cipher, 'win32')
  const saved = await store.save({ kind: 'codex', name: ' team ', variables: [{ name: 'CODEX_HOME', value: '$env:USERPROFILE\\.codex-work' }, { name: 'OPENAI_API_KEY', value: 'sk-secret' }] })
  assert.equal(saved.name, 'team')
  const raw = await readFile(file, 'utf8')
  assert.ok(raw.includes('sealed:') && !raw.includes('codex-work') && !raw.includes('sk-secret'), 'nothing readable on disk')
  const again = new CliEnvironmentStore(file, cipher, 'win32')
  assert.deepEqual(await again.list(), [saved])
  assert.deepEqual(await again.apply({ USERPROFILE: 'C:\\Users\\me', Path: 'C:\\Windows' }, 'codex', saved.id),
    { USERPROFILE: 'C:\\Users\\me', Path: 'C:\\Windows', CODEX_HOME: 'C:\\Users\\me\\.codex-work', OPENAI_API_KEY: 'sk-secret' })
  await assert.rejects(again.apply({}, 'claude', saved.id), /Invalid launch environment/)
  await assert.rejects(again.apply({}, 'codex', ID), /deleted/)
  // Editing keeps the id and the order; an unknown id is refused.
  const other = await again.save({ kind: 'claude', name: 'work', variables: [{ name: 'CLAUDE_CONFIG_DIR', value: '~/.claude-work' }] })
  await again.save({ id: saved.id, kind: 'codex', name: 'team 2', variables: [{ name: 'CODEX_HOME', value: 'D:\\codex' }] })
  assert.deepEqual((await again.list()).map(item => item.name), ['team 2', 'work'])
  await assert.rejects(again.save({ id: ID, kind: 'codex', name: 'gone', variables: [{ name: 'A', value: '1' }] }), /deleted/)
  for (const bad of [{ kind: 'codex', name: '', variables: [{ name: 'A', value: '1' }] }, { kind: 'codex', name: 'x', variables: [] }, { kind: 'shell', name: 'x', variables: [{ name: 'A', value: '1' }] },
    { kind: 'codex', name: 'x', variables: [{ name: 'A B', value: '1' }] }, { kind: 'codex', name: 'x', variables: [{ name: 'A', value: 'a\nb' }] }]) assert.throws(() => again.save(bad), bad.name)
  await again.remove(saved.id)
  assert.deepEqual((await new CliEnvironmentStore(file, cipher).list()).map(item => item.id), [other.id])

  // Without the system's encryption the list is a file only the user may read.
  const plainFile = path.join(home, 'plain.json')
  await new CliEnvironmentStore(plainFile, { ...cipher, available: () => false }).save({ kind: 'codex', name: 'p', variables: [{ name: 'CODEX_HOME', value: 'x' }] })
  assert.equal(JSON.parse(await readFile(plainFile, 'utf8')).environments[0].name, 'p')

  await writeFile(file, '{ broken')
  assert.deepEqual(await new CliEnvironmentStore(file, cipher).list(), [])
  assert.ok((await readdir(path.dirname(file))).some(name => name.startsWith('cli-environments.json.recovery-')))
})

test('the preview shows the values and whether the chosen sign-in folder exists and is signed in', async t => {
  const home = await temporary(t), signed = path.join(home, '.codex-a'), empty = path.join(home, '.codex-b')
  await mkdir(signed); await writeFile(path.join(signed, 'auth.json'), '{}'); await mkdir(empty)
  const store = new CliEnvironmentStore(path.join(home, 'environments.json'), cipher, 'linux'), base = { HOME: home, PATH: '/usr/bin' }
  const preview = store.preview('codex', [{ name: 'CODEX_HOME', value: '~/.codex-a' }, { name: 'PATH', value: '' }], base)
  // The value as written after the home folder (this test also runs on Windows).
  assert.deepEqual(preview.variables, [{ name: 'CODEX_HOME', value: home + '/.codex-a', unset: false }, { name: 'PATH', value: '', unset: true }])
  assert.deepEqual(preview.home, { name: 'CODEX_HOME', path: home + '/.codex-a', custom: true, exists: true, signedIn: true })
  assert.deepEqual(store.preview('codex', [{ name: 'CODEX_HOME', value: '$HOME/.codex-b' }], base).home, { name: 'CODEX_HOME', path: home + '/.codex-b', custom: true, exists: true, signedIn: false })
  assert.equal(store.preview('codex', [{ name: 'CODEX_HOME', value: '$HOME/missing' }], base).home.exists, false)
  assert.equal(store.preview('codex', [{ name: 'CODEX_HOME', value: 'relative' }], base).home.exists, false)
  const claude = store.preview('claude', [{ name: 'HTTPS_PROXY', value: 'http://p' }], base).home
  assert.deepEqual([claude.name, claude.path, claude.custom], ['CLAUDE_CONFIG_DIR', path.join(home, '.claude'), false])
})

/** A program that writes the variables it got, then ends its turn as Claude Code or Codex would. */
async function fakeProgram(home: string, kind: 'claude' | 'codex') {
  const file = path.join(home, kind + '.js'), log = path.join(home, kind + '-env.json')
  const events = kind === 'claude' ? [{ type: 'result', subtype: 'success', result: 'Done' }]
    : [{ type: 'thread.started', thread_id: 't' }, { type: 'item.completed', item: { id: 'i', type: 'agent_message', text: 'Done' } }, { type: 'turn.completed' }]
  await writeFile(file, `
const fs = require('node:fs'); process.stdin.resume().on('end', () => {
  fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ codexHome: process.env.CODEX_HOME, claudeDir: process.env.CLAUDE_CONFIG_DIR, proxy: process.env.HTTPS_PROXY }))
  for (const value of ${JSON.stringify(events)}) console.log(JSON.stringify(value))
})`)
  return { launch: { file: process.execPath, prefix: [file], display: file }, seen: async () => JSON.parse(await readFile(log, 'utf8')) }
}

test('Claude Code and Codex on their own sign-in start with the launch environment; on the app\'s models the app\'s folders stay', async t => {
  const home = await temporary(t), project = path.join(home, 'project'), server = new AgentToolServer()
  t.after(() => server.close())
  await mkdir(project)
  const store = new CliEnvironmentStore(path.join(home, 'environments.json'), cipher)
  const codexEnvironment = await store.save({ kind: 'codex', name: 'team', variables: [{ name: 'CODEX_HOME', value: path.join(home, '.codex-work') }, { name: 'HTTPS_PROXY', value: 'http://127.0.0.1:7890' }] })
  const claudeEnvironment = await store.save({ kind: 'claude', name: 'work', variables: [{ name: 'CLAUDE_CONFIG_DIR', value: path.join(home, '.claude-work') }] })
  const environment = (base: Record<string, string | undefined>, kind: 'claude' | 'codex', id: string) => store.apply(base, kind, id)
  const turn: AgentTurn = { prompt: 'Hi', instructions: '', directory: project, folders: [], native: 'read', tools: [], account: 'own', model: '', sessionId: '', signal: new AbortController().signal, onEvent: () => {} }

  const codex = await fakeProgram(home, 'codex')
  const codexRunner = new CodexRunner({ home, server, environment, locate: () => codex.launch, connect: async () => ({ baseURL: 'http://127.0.0.1:1/v1', apiKey: 'k' }) })
  assert.equal((await codexRunner.run({ ...turn, environment: codexEnvironment.id })).text, 'Done')
  assert.deepEqual(await codex.seen(), { codexHome: path.join(home, '.codex-work'), proxy: 'http://127.0.0.1:7890' })
  await codexRunner.run({ ...turn, account: 'app', model: 'm', environment: codexEnvironment.id })
  assert.equal((await codex.seen()).codexHome, path.join(home, 'data', 'orchestration', 'codex'), 'the app\'s models keep the app\'s CODEX_HOME')
  // A launch environment that is gone stops the agent instead of starting it on another account.
  await assert.rejects(codexRunner.run({ ...turn, environment: ID }), /deleted/)
  await assert.rejects(new CodexRunner({ home, server, locate: () => codex.launch, connect: async () => ({ baseURL: '', apiKey: '' }) }).run({ ...turn, environment: codexEnvironment.id }), /not available/)

  const claude = await fakeProgram(home, 'claude')
  const claudeRunner = new ClaudeRunner({ home, server, environment, locate: () => claude.launch, connect: async () => { throw new Error('not used') } })
  assert.equal((await claudeRunner.run({ ...turn, environment: claudeEnvironment.id })).text, 'Done')
  assert.equal((await claude.seen()).claudeDir, path.join(home, '.claude-work'))
})

test('a task terminal on its own sign-in starts with the launch environment and follows the conversation there', async t => {
  const home = await temporary(t), project = path.join(home, 'project')
  await mkdir(project)
  const store = new CliEnvironmentStore(path.join(home, 'environments.json'), cipher)
  const codexEnvironment = await store.save({ kind: 'codex', name: 'team', variables: [{ name: 'CODEX_HOME', value: path.join(home, '.codex-work') }] })
  const claudeEnvironment = await store.save({ kind: 'claude', name: 'work', variables: [{ name: 'CLAUDE_CONFIG_DIR', value: path.join(home, '.claude-work') }] })
  const opened: Array<{ args: string[]; env: Record<string, string> }> = []
  const spawn: TerminalSpawn = (file, args, options) => {
    opened.push({ args, env: options.env as Record<string, string> })
    return { write: () => {}, resize: () => {}, kill: () => {}, onData: () => ({ dispose: () => {} }), onExit: () => ({ dispose: () => {} }) } as unknown as ReturnType<TerminalSpawn>
  }
  const terminals = new AgentTerminals(() => spawn)
  t.after(() => terminals.closeAll())
  const options = { home, terminals, pollInterval: 15, environment: (base: Record<string, string | undefined>, kind: 'claude' | 'codex', id: string) => store.apply(base, kind, id),
    connectClaude: async () => { throw new Error('not used') }, connectCodex: async () => { throw new Error('not used') },
    locateClaude: () => ({ file: process.execPath, prefix: [], display: 'claude' }), locateCodex: () => ({ file: process.execPath, prefix: ['codex.js'], display: 'codex' }) }
  const controller = new AbortController()
  const turn: AgentTurn = { prompt: 'Hi', instructions: '', directory: project, folders: [], native: 'write', tools: [], account: 'own', model: '', sessionId: '', signal: controller.signal, onEvent: () => {}, task: { run: 'r', task: 't', title: 'T' } }
  const runs = [new TerminalRunner('codex', options).run({ ...turn, environment: codexEnvironment.id }), new TerminalRunner('claude', options).run({ ...turn, environment: claudeEnvironment.id, task: { run: 'r', task: 'u', title: 'U' } })]
  try {
    for (let index = 0; index < 200 && opened.length < 2; index++) await new Promise(resolve => setTimeout(resolve, 10))
    const codexTerminal = opened.find(item => item.args[0] === 'codex.js'), claudeTerminal = opened.find(item => item.args[0] !== 'codex.js')
    assert.equal(codexTerminal?.env.CODEX_HOME, path.join(home, '.codex-work'))
    assert.equal(claudeTerminal?.env.CLAUDE_CONFIG_DIR, path.join(home, '.claude-work'))
  } finally {
    controller.abort(new Error('Cancelled'))
    await Promise.allSettled(runs)
  }
})

test('an account may hold commands and a start command, and one for any other program needs no variable', async t => {
  const store = new CliEnvironmentStore(path.join(await temporary(t), 'accounts.json'), cipher)
  const saved = await store.save({ kind: 'codex', name: 'conda', variables: [], setup: '  conda activate ai \r\n\r\n Use-Proxy', command: ' codex --model x ' })
  assert.deepEqual([saved.setup, saved.command], ['conda activate ai\nUse-Proxy', 'codex --model x'])
  const other = await store.save({ kind: 'other', name: 'Gemini', variables: [], command: 'gemini' })
  assert.deepEqual(readCliEnvironments(JSON.parse(JSON.stringify([saved, other]))), [saved, other], 'read back unchanged')
  await assert.rejects(async () => store.save({ kind: 'other', name: 'empty', variables: [] }), /start command/)
  await assert.rejects(async () => store.save({ kind: 'codex', name: 'empty', variables: [], setup: ' ' }), /at least one variable or command/)
  await assert.rejects(async () => store.save({ kind: 'codex', name: 'two', variables: [], command: 'codex\nrm x' }), /one line/)
  // The commander and its agents start programs without a shell: they take the variables only, of their own program.
  assert.deepEqual(await store.apply({ A: '1' }, 'codex', saved.id), { A: '1' })
  await assert.rejects(store.apply({}, 'codex', other.id), /Invalid launch environment/)
})

test('sign-in folders of this computer are found once, with whether they are signed in', async t => {
  const home = await temporary(t), windows = process.platform === 'win32', env = { [windows ? 'USERPROFILE' : 'HOME']: home }
  const file = async (...parts: string[]) => { const target = path.join(home, ...parts); await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, '{}') }
  await file('.codex', 'auth.json')
  await file('.codex-side', 'auth.json'); await file('.codex-new', 'config.toml'); await file('.codex-saved', 'auth.json')
  await file('.claude-profiles', 'work', '.credentials.json')
  // A plugin's folder and a plain file that only look like one.
  await file('.claude-mem', 'settings.json'); await file('.codex-notes.txt')
  const store = new CliEnvironmentStore(path.join(home, 'accounts.json'), cipher)
  const saved = await store.save({ kind: 'codex', name: 'saved', variables: [{ name: 'CODEX_HOME', value: windows ? '%USERPROFILE%\\.codex-saved\\' : '~/.codex-saved/' }] })
  const key = await store.save({ kind: 'claude', name: 'key', variables: [{ name: 'ANTHROPIC_API_KEY', value: 'qa-key' }] })
  const gone = await store.save({ kind: 'codex', name: 'gone', variables: [{ name: 'CODEX_HOME', value: path.join(home, 'nowhere') }] })
  const { states, found } = await store.overview(env)
  assert.deepEqual(found.map(item => [item.kind, item.name, item.status, path.relative(home, item.path)]).sort(), [
    ['claude', 'work', 'ready', path.join('.claude-profiles', 'work')], ['codex', 'new', 'signedOut', '.codex-new'], ['codex', 'side', 'ready', '.codex-side'],
  ])
  assert.deepEqual([states['default-codex'].status, states[saved.id].status, states[key.id].status, states[gone.id].status], ['ready', 'ready', 'key', 'missing'])
  assert.doesNotMatch(JSON.stringify({ states, found }), /qa-key/)
  // Added as offered, a folder is not offered again and resolves to the same place.
  const side = found.find(item => item.name === 'side')!
  const added = await store.save({ kind: side.kind, name: side.name, variables: side.variables })
  const after = await store.overview(env)
  assert.equal(after.found.some(item => item.name === 'side'), false)
  assert.equal(after.states[added.id].path, side.path)
})
