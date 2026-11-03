// The terminal supervisor against a real detached terminal host and a real PowerShell, with an isolated profile.
// No window and no model: the tools are called the way the assistant chat calls them. Checks listing, reading,
// confirmation, a typed command and its output, waiting, redaction, renaming and the audit log.
//   npx electron scripts/check-terminal-brain.cjs   (BRAIN_CHECK_HOST=out/main/terminalHost.js tests the built host)
const { app } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { buildSync } = require('esbuild')
const root = path.resolve(__dirname, '..')
fs.mkdirSync(path.join(root, 'tmp'), { recursive: true })
const scratch = fs.mkdtempSync(path.join(root, 'tmp', 'terminal-brain-'))
app.setPath('userData', path.join(scratch, 'profile'))
const build = (entry, out) => buildSync({ entryPoints: [path.join(root, entry)], outfile: path.join(scratch, out), bundle: true, platform: 'node', format: 'cjs', packages: 'external' })
build('src/main/terminal/entry.ts', 'terminalHost.js')
buildSync({ stdin: { contents: "export { TerminalClient } from './src/main/terminal/client'; export { TerminalRegistry } from './src/main/supervisor/registry'; export { TerminalSupervisor } from './src/main/supervisor/supervisor'; export { BrainAudit } from './src/main/supervisor/audit'; export { WorkTerminalMirrors } from './src/main/terminal/workMirrors'",
  resolveDir: root, loader: 'ts' }, outfile: path.join(scratch, 'brain.cjs'), bundle: true, platform: 'node', format: 'cjs', packages: 'external' })
const { TerminalClient, TerminalRegistry, TerminalSupervisor, BrainAudit, WorkTerminalMirrors } = require(path.join(scratch, 'brain.cjs'))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const results = {}

app.whenReady().then(async () => {
  let manager, supervisor
  try {
    let forward = () => {}
    manager = new TerminalClient({ home: path.join(scratch, 'terminal'), entry: process.env.BRAIN_CHECK_HOST ? path.resolve(process.env.BRAIN_CHECK_HOST) : path.join(scratch, 'terminalHost.js'), helper: path.join(root, 'scripts/companion-pty-host.cjs'),
      ptyModule: path.join(root, 'node_modules/node-pty'), executable: process.execPath, onEvent: event => forward(event),
      context: async () => ({ workspaces: [], groups: [], persona: '', executable: '' }) })
    await manager.synchronize()
    const id = randomUUID()
    await manager.command('create', { input: { id, kind: 'powershell', directory: scratch, cols: 120, rows: 30 } })
    const registry = new TerminalRegistry({ connected: () => manager.connected(), supportsEvents: () => manager.supportsEvents(), state: () => manager.command('state'),
      inspect: (target, options) => manager.inspect(target, options), write: (target, data, command) => manager.writeFromSupervisor(target, data, command), dropMarkers: prefix => manager.dropMarkers(prefix) }, [{ source: 'opencode', mirrors: new WorkTerminalMirrors(), write() {} }])
    forward = event => registry.hostEvent(event)
    const audit = path.join(scratch, 'brain-audit.ndjson')
    supervisor = new TerminalSupervisor({ registry, audit: new BrainAudit(audit) })
    const events = []
    supervisor.onEvent(event => events.push(event))
    results.events = manager.supportsEvents()
    let call = 0
    const tool = (grant, name, args) => supervisor.call(grant, name, args, 'qa-' + ++call)
    const read = supervisor.grant({ conversationId: 'qa', scope: 'all', mode: 'read' })
    const end = Date.now() + 30000
    while (true) {
      const listed = await tool(read, 'list_terminals', {})
      if (listed.terminals[0]?.status === 'running' && (await tool(read, 'read_terminal', { terminal: 'T1', mode: 'tail' })).text.includes('PS ')) break
      if (Date.now() > end) throw new Error('PowerShell prompt did not appear')
      await sleep(300)
    }
    const listed = await tool(read, 'list_terminals', {})
    assert.equal(listed.terminals[0].ref, 'T1'); assert.equal(listed.terminals[0].program, 'shell')
    results.list = listed.terminals[0]
    assert.match((await tool(read, 'send_to_terminal', { terminal: 'T1', text: 'dir' })).error, /read-only/)

    const confirm = supervisor.grant({ conversationId: 'qa', scope: 'all', mode: 'confirm' })
    const pending = tool(confirm, 'send_to_terminal', { terminal: 'T1', text: "Write-Output ('brain-' + (6*7)); Write-Output 'key sk-abcdefghijklmnopqrstuvwxyz0123'", wait_seconds: 15 })
    while (!supervisor.pending().length) await sleep(50)
    const request = supervisor.pending()[0]
    results.approval = { risks: request.risks, ref: request.terminal.ref }
    await supervisor.approve(request.id, { decision: 'once' })
    const sent = await pending
    assert.equal(sent.sent, true)
    assert.match(sent.output, /brain-42/, 'the command ran and its output came back')
    assert.doesNotMatch(sent.output, /sk-abcdefghij/, 'secrets are redacted')
    results.sent = { started: sent.started, output: sent.output.split('\n').slice(-4) }

    const auto = supervisor.grant({ conversationId: 'qa', scope: 'all', mode: 'auto' })
    const slow = tool(auto, 'send_to_terminal', { terminal: 'T1', text: 'Start-Sleep -Seconds 4; Write-Output slow-done', wait_seconds: 0 })
    await slow
    const waited = await tool(auto, 'wait_for_terminal', { terminals: ['T1'], timeout_seconds: 30 })
    assert.equal(waited.timed_out, false)
    assert.equal(waited.results[0].reason, 'finished')
    assert.match((await tool(auto, 'read_terminal', { terminal: 'T1' })).text, /slow-done/)
    results.wait = waited.results[0]
    assert.ok(events.some(event => event.type === 'activity' && event.terminal.activity === 'working'), 'activity is pushed while the command runs')

    const risky = tool(auto, 'send_to_terminal', { terminal: 'T1', text: 'Remove-Item -Recurse .\\nothing', wait_seconds: 0 })
    while (!supervisor.pending().length) await sleep(50)
    assert.deepEqual(supervisor.pending()[0].risks, ['dangerous'])
    await supervisor.approve(supervisor.pending()[0].id, { decision: 'reject', note: 'qa' })
    assert.equal((await risky).rejected, true)

    await manager.command('rename', { id, name: '构建' })
    assert.equal((await tool(read, 'list_terminals', {})).terminals[0].name, '构建')
    await sleep(300)
    const lines = fs.readFileSync(audit, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    results.audit = lines.map(line => [line.approval, line.result])
    assert.ok(lines.every(line => !line.text.includes('sk-abcdefghij')))
    console.log(JSON.stringify(results, null, 2))
    console.log('TERMINAL BRAIN CHECK PASSED')
    process.exitCode = 0
  } catch (error) {
    console.error('TERMINAL BRAIN CHECK FAILED:', error && error.stack || error)
    console.error(JSON.stringify(results, null, 2))
    process.exitCode = 1
  } finally {
    supervisor?.dispose()
    await manager?.detach().catch(error => console.error('Detach:', error.message))
    app.exit(process.exitCode)
  }
})
