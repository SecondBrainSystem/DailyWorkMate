import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { ClaudeHookServer, HOOK_EVENTS, TERMINAL_HEADER, withClaudeHooks, writeClaudeHooks } from '../../src/main/agentBoard/claudeHooks.ts'
import { findCodexRollout, TranscriptFollower } from '../../src/main/agentBoard/transcripts.ts'

const URL_A = 'http://127.0.0.1:5000/claude-hook/aaa', URL_B = 'http://127.0.0.1:6000/claude-hook/bbb'

test('hook settings: the app replaces only its own entries and keeps the user\'s', () => {
  const user = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }
  const settings = { model: 'opus', hooks: { PreToolUse: [user], Stop: [user] } }
  const added = withClaudeHooks(settings, URL_A)
  const stop = (added.hooks as Record<string, Array<{ hooks: Array<Record<string, unknown>> }>>).Stop
  assert.deepEqual(stop[0], user, 'the user\'s Stop hook comes first and is unchanged')
  assert.deepEqual(stop[1].hooks[0], { type: 'http', url: URL_A, timeout: 5, headers: { [TERMINAL_HEADER]: '$DAILYWORKMATE_TERMINAL' }, allowedEnvVars: ['DAILYWORKMATE_TERMINAL'] })
  assert.deepEqual(Object.keys(added.hooks as object).sort(), [...new Set(['PreToolUse', ...HOOK_EVENTS])].sort())
  assert.equal(added.model, 'opus')
  assert.equal(withClaudeHooks(added, URL_A), added, 'unchanged settings are the same object (no write)')
  const moved = withClaudeHooks(added, URL_B)
  assert.equal(JSON.stringify(moved).includes(URL_A), false, 'a new address replaces the old one')
  assert.equal((moved.hooks as Record<string, unknown[]>).Stop.length, 2)
  assert.deepEqual(withClaudeHooks(moved, undefined), settings, 'removing restores the user\'s settings')
  assert.deepEqual(withClaudeHooks({ hooks: { Stop: [{ hooks: [{ type: 'http', url: URL_A }] }] } }, undefined), {}, 'an empty hooks key is dropped')
})

test('hook settings file: created when missing, rewritten atomically, a damaged file is left alone', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claude-hooks-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'settings.json')
  await writeClaudeHooks(dir, URL_A)
  assert.equal(JSON.parse(await readFile(file, 'utf8')).hooks.Notification[0].hooks[0].url, URL_A)
  await writeFile(file, '{ "model": "opus", ')
  await assert.rejects(writeClaudeHooks(dir, URL_B), /Cannot read the Claude Code settings/)
  assert.equal(await readFile(file, 'utf8'), '{ "model": "opus", ')
})

test('hook endpoint: needs the token and POST; reports the terminal from the header', async t => {
  const received: Array<{ terminal?: string; payload: Record<string, unknown> }> = []
  const server = new ClaudeHookServer(hook => received.push(hook))
  await server.start()
  t.after(() => server.close())
  const url = server.url()!
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/claude-hook\/[0-9a-f]{48}$/)
  const terminal = randomUUID()
  const ok = await fetch(url, { method: 'POST', headers: { [TERMINAL_HEADER]: terminal, 'content-type': 'application/json' }, body: JSON.stringify({ hook_event_name: 'Stop', session_id: 's' }) })
  assert.equal(ok.status, 204)
  assert.equal((await fetch(url.replace(/[0-9a-f]{48}$/, '0'.repeat(48)), { method: 'POST', body: '{}' })).status, 404)
  assert.equal((await fetch(url)).status, 404)
  assert.equal((await fetch(url, { method: 'POST', headers: { [TERMINAL_HEADER]: '../x' }, body: '{"hook_event_name":"Stop"}' })).status, 204)
  assert.equal((await fetch(url, { method: 'POST', body: 'not json' })).status, 204)
  assert.deepEqual(received, [{ terminal, payload: { hook_event_name: 'Stop', session_id: 's' } }, { terminal: undefined, payload: { hook_event_name: 'Stop' } }])
})

test('log follower: applies only complete lines, starts a long log at its last part, and starts over when the log is replaced', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'claude-log-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const id = randomUUID(), file = path.join(home, 'projects', 'p', id + '.jsonl')
  const follower = new TranscriptFollower({ agent: 'claude', id, home })
  assert.equal(await follower.poll(), true, 'settling is reported once'); assert.equal(follower.settled, true, 'a log not written yet still settles')
  assert.equal(await follower.poll(), false)
  await mkdir(path.dirname(file), { recursive: true })
  // Padding records over 4 MB, then a request: only the last part is read and the partial first line is dropped.
  const pad = JSON.stringify({ type: 'progress', data: 'x'.repeat(1000) }) + '\n'
  await writeFile(file, pad.repeat(4500) + JSON.stringify({ type: 'user', uuid: 'u1', message: { content: '继续写测试' } }) + '\n' + '{"type":"assistant","message":{"content":[{"type":"text","text":"Do')
  // 4 MB are read in two steps; the follower settles only when it reached the end.
  const fresh = new TranscriptFollower({ agent: 'claude', id, home })
  await fresh.poll()
  assert.equal(fresh.settled, false, 'half-way through the first read')
  assert.equal(await fresh.poll(), true); assert.equal(fresh.settled, true)
  await follower.poll(); await follower.poll()
  assert.equal(follower.state.turn, 'running'); assert.equal(follower.state.lastAsk, '继续写测试')
  await appendFile(file, 'ne."}],"stop_reason":"end_turn"}}\n')
  await follower.poll()
  assert.equal(follower.state.turn, 'completed'); assert.equal(follower.state.lastReply, 'Done.')
  await writeFile(file, JSON.stringify({ type: 'user', uuid: 'u9', message: { content: 'fresh' } }) + '\n')
  await follower.poll()
  assert.equal(follower.state.turnKey, 'u9', 'a shorter file is read again from the start')
})

test('Codex rollouts are found by ID under their date folders', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codex-home-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const id = randomUUID(), folder = path.join(home, 'sessions', '2026', '12', '19')
  await mkdir(folder, { recursive: true })
  await mkdir(path.join(home, 'sessions', '2026', '11', '30'), { recursive: true })
  await writeFile(path.join(folder, `rollout-2026-12-19T08-00-00-${id}.jsonl`), '')
  assert.equal(await findCodexRollout(home, id), path.join(folder, `rollout-2026-12-19T08-00-00-${id}.jsonl`))
  assert.equal(await findCodexRollout(home, randomUUID()), undefined)
  assert.equal(await findCodexRollout(home, '../etc'), undefined)
})
