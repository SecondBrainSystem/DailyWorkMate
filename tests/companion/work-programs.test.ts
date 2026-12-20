import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ClaudeCodeTerminalService, type RemoteWorkScope, type TerminalPrograms } from '../../src/main/companion/claudeCode.ts'
import { codexWorkArgs } from '../../src/main/agents/codexRunner.ts'

interface Launched { file: string; args: string[]; cwd: string; env: Record<string, string> }
const fakePty = (launched: Launched[]) => () => (file: string, args: string[], options: { cwd?: string; env?: Record<string, string> }) => {
  launched.push({ file, args, cwd: String(options.cwd), env: options.env as Record<string, string> })
  return { write() {}, resize() {}, kill() {}, onData: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }) }
}
const notUsed = async (): Promise<never> => { throw new Error('not used') }

async function setup(t: test.TestContext, programs: Partial<TerminalPrograms>, resolve?: (model: string) => Promise<any>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'work-programs-'))
  const launched: Launched[] = []
  const service = new ClaudeCodeTerminalService({ home: dir, get: async () => ({ workspaces: [{ id: 'qa', name: 'qa', path: dir, writable: true }] }) } as never,
    () => { throw new Error('The proxy settings are not read') }, fakePty(launched) as never, () => ({ file: 'claude.exe', prefix: [], display: 'claude' }), resolve)
  service.programs = { locateCodex: () => ({ file: 'codex.exe', prefix: [], display: 'codex' }), connectClaude: notUsed, connectCodex: notUsed, ...programs }
  t.after(async () => { await service.close(); await rm(dir, { recursive: true, force: true }) })
  return { dir, service, launched }
}
const value = (args: string[], flag: string) => args[args.indexOf(flag) + 1]
const config = (args: string[], key: string) => args.find(arg => arg.startsWith(key + '='))?.slice(key.length + 1)

test('Claude Code on its own account keeps the user\'s configuration and its default model', async t => {
  const { dir, service, launched } = await setup(t, {})
  await service.open({ workspaceId: 'qa', model: '', cols: 100, rows: 30, cli: { kind: 'claude', account: 'own' } })
  const [claude] = launched
  assert.equal(claude.file, 'claude.exe')
  assert.ok(!claude.args.includes('--model'), 'no model: its own default')
  assert.equal(value(claude.args, '--permission-mode'), 'default', 'not its auto mode: edits and commands are asked for')
  assert.notEqual(claude.env.CLAUDE_CONFIG_DIR, service.configDir)
  assert.ok(!existsSync(path.join(dir, 'data', 'claude-code', 'config')), 'the app\'s configuration is not prepared for it')
  await service.open({ workspaceId: 'qa', model: 'opus', cols: 100, rows: 30, cli: { kind: 'claude', account: 'own' } })
  assert.equal(value(launched[1].args, '--model'), 'opus')
})

test('Claude Code on the global local model talks to the local service under its own model name', async t => {
  const asked: string[] = []
  const { launched, service } = await setup(t, { connectClaude: async (model, account) => { asked.push(model + '/' + account); return { baseURL: 'http://127.0.0.1:11434/v1', apiKey: 'local', model: '', protocol: 'anthropic', direct: false } } })
  await service.open({ workspaceId: 'qa', model: 'ignored', cols: 100, rows: 30, cli: { kind: 'claude', account: 'global' } })
  assert.deepEqual(asked, ['/global'])
  assert.ok(!launched[0].args.includes('--model'))
  assert.equal(launched[0].env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:11434')
  assert.ok(!Object.keys(launched[0].env).some(name => /^ANTHROPIC_.*MODEL/.test(name)))
})

test('Codex leads a Work tab on a model of this app: its own CODEX_HOME, the folder\'s sandbox and the rules', async t => {
  const accounts: string[] = []
  const { dir, service, launched } = await setup(t, { connectCodex: async account => { accounts.push(account); return { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'bridge-key' } } })
  const opened = await service.open({ workspaceId: 'qa', model: 'deepseek-v4', cols: 100, rows: 30, cli: { kind: 'codex', account: 'app' } })
  const [codex] = launched
  assert.deepEqual(accounts, ['app'])
  assert.equal(codex.file, 'codex.exe')
  assert.equal(opened.sessionId, '', 'Codex names its conversation itself')
  assert.equal(value(codex.args, '--model'), 'deepseek-v4')
  assert.equal(value(codex.args, '--sandbox'), 'workspace-write')
  assert.equal(value(codex.args, '--ask-for-approval'), 'on-request', 'beyond the sandbox it asks (Codex 0.179 accepts only on-request and never)')
  assert.match(config(codex.args, 'developer_instructions') || '', /DailyWorkMate workspace/)
  assert.equal(codex.env.DAILYWORKMATE_MODEL_KEY, 'bridge-key')
  assert.equal(codex.env.CODEX_HOME, path.join(dir, 'data', 'orchestration', 'codex'))
  await assert.rejects(service.open({ workspaceId: 'qa', model: '', cols: 100, rows: 30, cli: { kind: 'codex', account: 'app' } }), /Invalid model/)
  await assert.rejects(service.open({ workspaceId: 'qa', model: '', cols: 100, rows: 30, cli: { kind: 'codex', account: 'app' }, ...{ cli: { kind: 'gemini', account: 'own' } as never } }), /Invalid terminal program/)
})

test('a missing Codex is reported, and one that cannot be shown here too', async t => {
  const missing = await setup(t, { locateCodex: () => undefined })
  await assert.rejects(missing.service.open({ workspaceId: 'qa', model: '', cols: 100, rows: 30, cli: { kind: 'codex', account: 'own' } }), /Codex was not found/)
  const hidden = await setup(t, { locateCodex: () => null })
  await assert.rejects(hidden.service.open({ workspaceId: 'qa', model: '', cols: 100, rows: 30, cli: { kind: 'codex', account: 'own' } }), /cannot be shown in a terminal/)
})

test('a folder on a server: Claude Code without tools of its own, the app\'s tools on the folder, released with the tab', async t => {
  let scope: RemoteWorkScope = { workspaceId: 'srv', name: 'site', hostId: 'h1', hostName: 'web-1', path: '/srv/site', writable: false, commands: false }
  const released: string[] = []
  const { dir, service, launched } = await setup(t, {
    describeRemote: async input => input.workspaceId === 'srv' ? scope : undefined,
    openRemoteTools: async () => ({ url: 'http://127.0.0.1:7/mcp', token: 'tools-token', release: () => { released.push('tools') } }),
  }, async model => ({ baseURL: 'http://127.0.0.1:9/v1', apiKey: 'k', model, protocol: 'anthropic', direct: false }))
  const opened = await service.open({ workspaceId: 'srv', model: 'm', cols: 100, rows: 30 })
  const [claude] = launched
  assert.ok(claude.cwd.startsWith(path.join(dir, 'data', 'claude-code', 'remote')), 'an empty folder of the app')
  assert.equal(value(claude.args, '--tools'), '', 'none of its own tools')
  assert.match(value(claude.args, '--mcp-config'), /127\.0\.0\.1:7\/mcp/)
  assert.equal(value(claude.args, '--allowedTools'), 'mcp__dailyworkmate__list_files,mcp__dailyworkmate__find_files,mcp__dailyworkmate__search_text,mcp__dailyworkmate__read_file', 'only reading runs without asking')
  assert.match(value(claude.args, '--append-system-prompt'), /SSH server: web-1:\/srv\/site \(READ ONLY\)/)
  assert.equal(claude.env.DAILYWORKMATE_AGENT_TOKEN, 'tools-token')
  // The same folder: the tab stays. Other permissions: it ends and its tools with it.
  await service.refreshAccess()
  assert.equal(service.poll(opened.id, 0).running, true)
  scope = { ...scope, writable: true }
  await service.refreshAccess()
  assert.equal(service.poll(opened.id, 0).accessChanged, true)
  assert.deepEqual(released, ['tools'])
  await assert.rejects(service.open({ workspaceId: 'srv', model: '', cols: 100, rows: 30, cli: { kind: 'codex', account: 'own' } }), /opens in Claude Code only/)
  await assert.rejects(service.open({ workspaceId: 'srv', model: 'm', cols: 100, rows: 30, workSession: 'w', commander: { workers: [], models: [] } } as never), /commander works in folders on this computer only|commander is not available/)
})

test('Codex as a commander: tools over MCP that need no approval, no shell without commands, extra folders when it may write', () => {
  const args = codexWorkArgs({ directory: '/w', folders: ['/x'], writable: true, commands: true, model: '', instructions: 'Rules "quoted"\nline two', toolsUrl: 'http://127.0.0.1:5/mcp' })
  assert.equal(value(args, '--sandbox'), 'workspace-write'); assert.equal(value(args, '--add-dir'), '/x'); assert.ok(!args.includes('--model'))
  assert.equal(config(args, 'developer_instructions'), JSON.stringify('Rules "quoted"\nline two'))
  assert.equal(config(args, 'mcp_servers.dailyworkmate.url'), '"http://127.0.0.1:5/mcp"')
  assert.equal(config(args, 'mcp_servers.dailyworkmate.default_tools_approval_mode'), '"approve"')
  assert.equal(config(args, 'features.shell_tool'), undefined)
  const reading = codexWorkArgs({ directory: '/w', folders: ['/x'], writable: false, commands: false, model: 'm', instructions: 'r' })
  assert.deepEqual([value(reading, '--sandbox'), value(reading, '--ask-for-approval'), reading.includes('--add-dir'), config(reading, 'features.shell_tool')], ['read-only', 'never', false, 'false'], 'a read-only folder: no approval can open a write')
})
