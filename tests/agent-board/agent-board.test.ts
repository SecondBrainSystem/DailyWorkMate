import test from 'node:test'
import assert from 'node:assert/strict'
import {
  boardColumn, canMarkDone, canStop, isScreenChrome, screenTail, decideStatus, DONE_FOR, needingYou, nextNeedingYou, normalizeBoardSettings, notificationText, sortColumn, workspaceOf,
  type AgentCard,
} from '../../src/shared/agentBoard.ts'

const card = (id: string, status: AgentCard['status'], since: number, extra: Partial<AgentCard> = {}): AgentCard => ({
  id, ref: 'T' + id, name: 'n' + id, source: 'shell', agent: 'claude', directory: 'C:\\work', quiet: false, running: true,
  status, turnKey: 'k' + id, headline: '', signal: 'transcript', since, updatedAt: since, ...extra,
})

test('a finished turn waits for review; only the accepted turn is done, and questions always show', () => {
  assert.equal(decideStatus('completed', false), 'review')
  assert.equal(decideStatus('completed', true), 'done')
  assert.equal(decideStatus('waiting', true), 'waiting')
  assert.equal(decideStatus('running', true), 'running')
  assert.equal(decideStatus('interrupted', false), 'paused')
  assert.equal(decideStatus('error', false), 'error')
  assert.equal(decideStatus('error', true), 'done')
  assert.equal(decideStatus('unknown', false), 'idle')
  assert.equal(canMarkDone({ status: 'review' }), true)
  assert.equal(canMarkDone({ status: 'running' }), false)
  assert.equal(canMarkDone({ status: 'waiting' }), false)
})

test('needs-you order: questions, failures, reviews, stopped; the longest waiting first; quiet ones left out', () => {
  const cards = [card('1', 'review', 10), card('2', 'waiting', 30), card('3', 'error', 20), card('4', 'waiting', 5), card('5', 'paused', 1), card('6', 'running', 0),
    card('7', 'waiting', 0, { quiet: true })]
  assert.deepEqual(needingYou(cards).map(item => item.id), ['4', '2', '3', '1', '5'])
  assert.equal(nextNeedingYou(cards)?.id, '4')
  assert.equal(nextNeedingYou(cards, '4')?.id, '2')
  assert.equal(nextNeedingYou(cards, '5')?.id, '4', 'wraps around')
  assert.equal(nextNeedingYou(cards, '6')?.id, '4', 'from a card that does not need you: the first one')
  assert.equal(nextNeedingYou([card('1', 'running', 0)]), undefined)
  assert.deepEqual(sortColumn('running', [card('a', 'running', 1), card('b', 'running', 9)]).map(item => item.id), ['b', 'a'])
})

test('columns: done stays a day, quiet cards are in none', () => {
  const now = 10 * DONE_FOR
  assert.equal(boardColumn(card('1', 'done', now - 1000), now), 'done')
  assert.equal(boardColumn(card('1', 'done', now - DONE_FOR - 1), now), undefined)
  assert.equal(boardColumn(card('1', 'running', 0), now), 'running')
  assert.equal(boardColumn(card('1', 'paused', 0), now), 'needs')
  assert.equal(boardColumn(card('1', 'idle', 0), now), 'idle')
  assert.equal(boardColumn(card('1', 'waiting', 0, { quiet: true }), now), undefined)
})

test('a folder belongs to the authorized folder that contains it most closely', () => {
  const workspaces = [{ id: 'a', path: 'C:\\Work' }, { id: 'b', path: 'C:\\Work\\api' }, { id: 'c', path: '/home/me/web' }]
  assert.equal(workspaceOf('c:\\work\\api\\src', workspaces)?.id, 'b', 'Windows paths compare without case')
  assert.equal(workspaceOf('C:\\Work\\apiary', workspaces)?.id, 'a', 'a name prefix is not a parent folder')
  assert.equal(workspaceOf('/home/me/web/app', workspaces)?.id, 'c')
  assert.equal(workspaceOf('/home/me/Web', workspaces), undefined, 'POSIX paths keep their case')
  assert.equal(workspaceOf('D:\\other', workspaces), undefined)
})

test('settings are checked; notifications name the agent, the place and what it said', () => {
  assert.deepEqual(normalizeBoardSettings({ notifications: true, sound: 'yes', quiet: ['a', 'a', 'bad id!', 3] }), { notifications: true, sound: false, quiet: ['a'] })
  assert.deepEqual(normalizeBoardSettings(null), { notifications: false, sound: false, quiet: [] })
  const text = notificationText(card('1', 'waiting', 0, { headline: 'Run   npm test?', workspaceName: 'api' }), false)
  assert.deepEqual(text, { title: 'Claude Code needs your answer', body: 'api · Run npm test?' })
  assert.equal(notificationText(card('1', 'review', 0, { agent: 'codex' }), true)?.title, 'Codex 这轮好了，请你过目')
  assert.equal(notificationText(card('1', 'running', 0), false), undefined)
  assert.ok(notificationText(card('1', 'error', 0, { headline: 'x'.repeat(400) }), false)!.body.length < 200)
})

test('only a working or waiting agent that still runs can be stopped; input boxes and hint rows are not its words', () => {
  assert.deepEqual([canStop(card('1', 'running', 0)), canStop(card('2', 'waiting', 0)), canStop(card('3', 'review', 0)), canStop(card('4', 'running', 0, { running: false }))], [true, true, false, false])
  for (const chrome of ['─'.repeat(120), '────────\n>'.split('\n')[1], '> ', '│ > │', '❯ ', '› Ask Codex to do anything', '> Try "refactor <filepath>"', '  ? for shortcuts', '⏵⏵ accept edits on (shift+tab to cycle)', '  ⎿ Tip: use /clear', 'esc to interrupt', '  gpt-5.5 · 37% context left', '╭───╮', '',
    '  ← for agents · ? for shortcuts', '⚠ 1 warning · f2 to view', '▸ Worked for 9s • 12:02 AM', '✻ Brewed for 1m 5s · done 11:55 PM', '  └ Tip: Use ctrl+x p to open presets.', '  ↑↓ choose · enter select · esc dismiss · type to continue', '  Local  ctrl+x b cycle'])
    assert.equal(isScreenChrome(chrome), true, JSON.stringify(chrome))
  for (const words of ['> fix the tests', 'All 12 tests pass.', '● Done — 3 files changed', '› fix the build', '- item one', '1. Yes'])
    assert.equal(isScreenChrome(words), false, words)
  // Codex: its status row names the model and the folder; everything under the empty input box is left out.
  assert.deepEqual(screenTail(['• PAPAYA', '', '› Ask Codex to do anything', '', '  GPT-6.3-Astra medium · ~\\Desktop\\Tools\\vibecoding · Use your tools…', '  ← for agents · ? for shortcuts'], 3), ['• PAPAYA'])
  assert.deepEqual(screenTail(['● Done.', '─'.repeat(20), '❯ ', '─'.repeat(20), '  ⏸ manual mode on · ? for shortcuts'], 3), ['● Done.'])
  assert.deepEqual(screenTail(['PS C:\\work> npm test', 'ok 12', 'PS C:\\work> '], 3), ['PS C:\\work> npm test', 'ok 12', 'PS C:\\work> '], 'a shell keeps its prompt')
})
