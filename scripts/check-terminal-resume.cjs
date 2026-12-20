// "Continue the last tasks on startup" with the installed Claude Code and psmux in real shells.
// The home folder, conversations, shell history and psmux registry are temporary; the model is a local stand-in.
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { buildSync } = require('esbuild')
if (process.platform !== 'win32') { console.log('SKIP: this check uses Windows shells'); process.exit(0) }
const root = path.resolve(__dirname, '..')
fs.mkdirSync(path.join(root, 'tmp'), { recursive: true })
const scratch = fs.mkdtempSync(path.join(root, 'tmp', 'terminal-resume-'))
const folder = name => { const value = path.join(scratch, name); fs.mkdirSync(value, { recursive: true }); return value }
buildSync({ stdin: { contents: "export { TerminalClient } from './src/main/terminal/client.ts'; export { discoverPsmux, closePsmux } from './src/main/terminal/psmux.ts'; export { findClaudeCode, prepareClaudeConfig } from './src/main/companion/claudeCode.ts'", resolveDir: root },
  outfile: path.join(scratch, 'client.cjs'), bundle: true, platform: 'node', format: 'cjs', packages: 'external' })
const { TerminalClient, discoverPsmux, closePsmux, findClaudeCode, prepareClaudeConfig } = require(path.join(scratch, 'client.cjs'))
const found = name => { try { return !!execFileSync('where.exe', [name], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return false } }
const psmux = found('psmux.exe')
if (!findClaudeCode() || !found('claude')) { console.log('SKIP: Claude Code is not installed'); process.exit(0) }

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(check, label, timeout = 60000) {
  const end = Date.now() + timeout
  while (true) { const value = await check(); if (value) return value; if (Date.now() > end) throw new Error('Timed out: ' + label); await sleep(150) }
}
const prompts = []
const server = http.createServer(async (request, response) => {
  let raw = ''; for await (const chunk of request) raw += chunk
  if (request.method !== 'POST' || !request.url.startsWith('/v1/messages')) { response.writeHead(404).end('{}'); return }
  if (request.url.includes('count_tokens')) { response.end('{"input_tokens":10}'); return }
  const body = JSON.parse(raw), words = JSON.stringify(body.messages).match(/QA_(?:WORK|OTHER)_\d/g) || []
  if (body.tools?.length) prompts.push(words)
  const text = body.tools?.length ? 'ANSWER_TO_' + words.at(-1) : 'OK'
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of [
    { type: 'message_start', message: { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }, { type: 'message_stop' },
  ]) response.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
  response.end()
})

const home = path.join(scratch, 'terminal'), registry = folder('.psmux'), work = folder('work'), other = folder('other')
const saved = () => JSON.parse(fs.readFileSync(path.join(home, 'sessions.json'), 'utf8'))
const hostPid = () => JSON.parse(fs.readFileSync(path.join(home, 'host.json'), 'utf8')).pid
const clients = []
const client = () => {
  const value = new TerminalClient({ home, entry: path.join(root, 'out/main/terminalHost.js'), helper: path.join(root, 'scripts/companion-pty-host.cjs'), ptyModule: path.join(root, 'node_modules/node-pty'),
    executable: require('electron'), context: async () => ({ workspaces: [], groups: [], persona: '', executable: '' }) })
  clients.push(value); return value
}
const ids = { work: randomUUID(), other: randomUUID(), psmux: randomUUID() }
const info = async (manager, id) => (await manager.command('state')).sessions.find(session => session.id === id).info
const screen = async (manager, id) => (await manager.inspect(id, { mode: 'tail', lines: 200 })).text
const shows = (manager, id, text) => until(async () => (await screen(manager, id)).includes(text), text + ' on ' + Object.keys(ids).find(name => ids[name] === id))
  .catch(async error => { console.error(await screen(manager, id)); throw error })
async function ask(manager, id, word) {
  await until(async () => { const now = await info(manager, id); return now.program === 'claude' && now.activity !== 'working' }, 'Claude Code ready')
  await sleep(500)
  await manager.command('write', { id, data: 'Say ' + word }); await sleep(300); await manager.command('write', { id, data: '\r' })
  await shows(manager, id, 'ANSWER_TO_' + word)
}
/** Processes started by the terminal host, without the psmux server. */
const descendants = pid => JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'ConvertTo-Json -Compress @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name)'], { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 24 }))
  .reduce((state, _item, _index, all) => { for (const item of all) if (state.has(item.ParentProcessId) && item.Name !== 'psmux.exe') state.set(item.ProcessId, item.Name); return state }, new Map([[pid, 'host']]))

;(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const config = folder('claude')
  await prepareClaudeConfig(config, [work, other])
  for (const key of Object.keys(process.env)) if (/^(ANTHROPIC_|CLAUDE|PSMUX|TMUX)/i.test(key)) delete process.env[key]
  fs.writeFileSync(path.join(scratch, 'psmux.conf'), 'set -g default-shell cmd\n')
  folder('Documents')
  Object.assign(process.env, { USERPROFILE: scratch, HOME: scratch, APPDATA: folder('AppData/Roaming'), LOCALAPPDATA: folder('AppData/Local'), CLAUDE_CONFIG_DIR: config, PSMUX_DATA_DIR: registry, PSMUX_CONFIG_FILE: path.join(scratch, 'psmux.conf'),
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + server.address().port, ANTHROPIC_AUTH_TOKEN: 'qa', ANTHROPIC_MODEL: 'qa-model', ANTHROPIC_SMALL_FAST_MODEL: 'qa-model', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' })

  let manager = client()
  await manager.synchronize()
  for (const [name, kind, directory, command] of [['work', 'powershell', work, 'claude'], ['other', 'cmd', other, 'claude'], ...(psmux ? [['psmux', 'cmd', work, 'psmux new -s resume-qa']] : [])]) {
    await manager.command('create', { input: { id: ids[name], kind, directory, cols: 110, rows: 32 } })
    await until(async () => (await info(manager, ids[name]))?.atPrompt, name + ' prompt')
    await manager.command('write', { id: ids[name], data: command }); await sleep(300)
    await manager.command('write', { id: ids[name], data: '\r' })
  }
  await Promise.all([ask(manager, ids.work, 'QA_WORK_1'), ask(manager, ids.other, 'QA_OTHER_1')])
  const tasks = () => Object.fromEntries(saved().sessions.map(item => [Object.keys(ids).find(name => ids[name] === item.session.id), item.resume && item.task]))
  const first = await until(() => { const value = tasks(); return value.work?.session && value.other?.session && (!psmux || value.psmux?.session) && value }, 'tasks on disk')
  assert.notEqual(first.work.session, first.other.session)
  if (psmux) { assert.equal(first.psmux.session, 'resume-qa'); await until(async () => (await discoverPsmux([registry])).some(session => session.name === 'resume-qa'), 'psmux session') }
  await manager.command('preferences', { preferences: { restoreOnStartup: true, keepRunningOnExit: false, resumeTasks: true } })
  await manager.detach()
  console.log('PASS: both conversations' + (psmux ? ' and the psmux session' : '') + ' are recorded while they run')

  manager = client()
  assert.equal(await manager.neededAtStartup(), true)
  await manager.synchronize()
  await Promise.all([shows(manager, ids.work, 'ANSWER_TO_QA_WORK_1'), shows(manager, ids.other, 'ANSWER_TO_QA_OTHER_1')])
  if (psmux) await until(async () => (await info(manager, ids.psmux)).lastCommand?.text === 'psmux attach -t resume-qa' && !(await info(manager, ids.psmux)).atPrompt, 'psmux attached again')
  assert.equal(prompts.length, 2, 'reopening sends nothing to the model')
  await ask(manager, ids.work, 'QA_WORK_2')
  assert.deepEqual(prompts.at(-1).filter(word => word.startsWith('QA_')).slice(0, 1), ['QA_WORK_1'], 'the reopened conversation still knows its first message')
  console.log('PASS: after a restart every tab shows its own conversation again' + (psmux ? ' and psmux is attached' : ''))

  // The computer shuts down: agents end first, then shells, then the terminal host, and nothing says goodbye.
  await until(() => tasks().work?.session && tasks().other?.session, 'tasks on disk again')
  const pid = hostPid(), tree = descendants(pid)
  assert.ok([...tree.values()].filter(name => name === 'claude.exe').length >= 2, JSON.stringify([...tree.values()]))
  for (const names of [/^claude\.exe$/i, /^(pwsh|powershell|cmd)\.exe$/i, /^host$/]) {
    for (const [target, name] of tree) if (names.test(name)) { try { process.kill(target) } catch { /* ended with its parent */ } }
    await sleep(1800)
  }
  if (psmux) await closePsmux(await discoverPsmux([registry]))
  manager = client()
  assert.equal(await manager.neededAtStartup(), true)
  await manager.synchronize()
  await Promise.all([shows(manager, ids.work, 'ANSWER_TO_QA_WORK_2'), shows(manager, ids.other, 'ANSWER_TO_QA_OTHER_1')])
  if (psmux) { await until(async () => (await info(manager, ids.psmux))?.atPrompt, 'plain prompt'); await sleep(600); assert.equal((await info(manager, ids.psmux)).lastCommand, undefined, 'a psmux session that is gone is not attached') }
  assert.equal(prompts.length, 3)
  console.log('PASS: conversations also return when the computer stopped without quitting the application')
})().catch(error => { console.error(error); process.exitCode = 1 }).finally(async () => {
  try { await clients.at(-1)?.detach() } catch (error) { console.error('Cleanup:', error.message); process.exitCode = 1 }
  try { await closePsmux(await discoverPsmux([registry])) } catch (error) { console.error('Cleanup:', error.message); process.exitCode = 1 }
  server.closeAllConnections(); server.close()
  console.log('QA artifacts: ' + scratch)
})
