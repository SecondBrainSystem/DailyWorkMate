import test from 'node:test'
import assert from 'node:assert/strict'
import { canMoveSession, describeWorkScope, migrateWorkSessions, moveSession, readSession, type WorkSession } from '../../src/renderer/src/lib/workSessions.ts'
import { companionScope } from '../../src/renderer/src/lib/companionGroups.ts'
import { createConversation } from '../../src/renderer/src/lib/chatHistory.ts'

const folders = [{ id: 'a', name: 'Alpha', path: 'C:/QA/a', writable: true }, { id: 'b', name: 'Beta', path: 'C:/QA/b', writable: false }]
const snapshot = { workspaces: folders, groups: [{ id: 'g', name: 'Research', workspaceIds: ['a', 'b'] }], remoteWorkspaces: [{ id: 'r', hostId: 'h1', path: '/srv/site/', name: 'Site', writable: true }] }
const work = (promptId: string, change: Record<string, unknown>, savedAt: number) => createConversation({ promptId, model: 'qa-model', vision: 'auto', thinking: 'auto', messages: [], ...change }, savedAt)

test('old Work conversations and remembered tabs become reopenable sessions; the latest one opens', () => {
  const conversations = [
    createConversation({ promptId: 'chat', model: 'qa-model', vision: 'auto', thinking: 'auto', messages: [{ id: 'c', role: 'user', content: 'chat stays in chat' }] }),
    work(companionScope('agent', 'a'), { agentWorkspaceId: 'a', agentSessionId: 'v2:s0123456789abcdef:ses_old' }, 1000),
    work(companionScope('agent', 'a', 'g'), { agentWorkspaceId: 'b', agentSessionId: 'v2:s1111111111111111:ses_group' }, 3000),
    work(companionScope('agent', 'a', '', 'folder', 'docs'), { agentWorkspaceId: 'a', agentAccessScope: 'folder', agentRelativePath: 'docs', messages: [{ id: 'v1', role: 'user', content: 'V1 text history' }] }, 2000),
    work(companionScope('agent', 'b'), { agentWorkspaceId: 'b' }, 4000),
  ]
  const legacyTabs = { [companionScope('agent', 'a')]: [{ sessionId: 'v2:s0123456789abcdef:ses_tab' }, { sessionId: 'v2:s0123456789abcdef:ses_old' }, { sessionId: '' }] }
  const state = migrateWorkSessions(conversations, 'fallback', legacyTabs, 5000)
  assert.equal(state.open.length, 1)
  assert.equal(state.open[0].sessionId, 'v2:s1111111111111111:ses_group', 'the most recently used session opens')
  assert.deepEqual({ ...state.open[0], id: '' }, { id: '', workspaceId: 'b', groupId: 'g', accessScope: 'group', relativePath: '', model: 'qa-model', sessionId: 'v2:s1111111111111111:ses_group', createdAt: state.open[0].createdAt, usedAt: 3000 })
  assert.equal(state.activeId, state.open[0].id)
  const recent = state.recent.map(session => [session.sessionId, session.workspaceId, session.accessScope, session.relativePath, !!session.importFrom])
  assert.deepEqual(recent, [
    ['', 'a', 'folder', 'docs', true],
    ['v2:s0123456789abcdef:ses_old', 'a', 'group', '', false],
    ['v2:s0123456789abcdef:ses_tab', 'a', 'group', '', false],
  ], 'empty conversations are skipped, text-only ones import their history, extra tabs follow their scope, duplicates collapse')
  assert.equal(state.recent[2].model, 'qa-model', 'an extra tab takes its scope conversation’s model')
  assert.equal(state.model, 'qa-model')
  assert.deepEqual(state.lastScope, { workspaceId: 'b', groupId: 'g', accessScope: 'group', relativePath: '' })
  assert.deepEqual(migrateWorkSessions([], 'fallback', {}), { open: [], activeId: '', recent: [], model: 'fallback', lastScope: undefined })
})

test('a scope description mirrors the main process permissions and notices removed folders', () => {
  assert.deepEqual(describeWorkScope(snapshot, { workspaceId: 'a', groupId: '', accessScope: 'group', relativePath: '' }),
    { name: 'Alpha', paths: ['C:/QA/a'], access: 'edit', commands: true, missing: false })
  assert.deepEqual(describeWorkScope(snapshot, { workspaceId: 'a', groupId: '', accessScope: 'folder', relativePath: 'docs/' }),
    { name: 'Alpha / docs', paths: ['C:/QA/a/docs'], access: 'edit', commands: false, missing: false }, 'a narrowed scope cannot run commands')
  assert.deepEqual(describeWorkScope(snapshot, { workspaceId: 'b', groupId: '', accessScope: 'group', relativePath: '' }),
    { name: 'Beta', paths: ['C:/QA/b'], access: 'read', commands: false, missing: false })
  assert.deepEqual(describeWorkScope(snapshot, { workspaceId: 'b', groupId: 'g', accessScope: 'group', relativePath: '' }),
    { name: 'Research', paths: ['C:/QA/a', 'C:/QA/b'], access: 'mixed', commands: false, missing: false }, 'commands follow the starting folder')
  assert.equal(describeWorkScope(snapshot, { workspaceId: 'gone', groupId: '', accessScope: 'group', relativePath: '' }).missing, true)
  assert.deepEqual(describeWorkScope(snapshot, { workspaceId: 'r', groupId: '', accessScope: 'group', relativePath: '' }),
    { name: 'Site', paths: ['/srv/site'], access: 'edit', commands: true, missing: false, remote: true }, 'a folder on a server')
  assert.deepEqual(describeWorkScope(snapshot, { workspaceId: 'r', groupId: '', accessScope: 'folder', relativePath: 'logs/' }),
    { name: 'Site / logs', paths: ['/srv/site/logs'], access: 'edit', commands: false, missing: false, remote: true })
  assert.equal(describeWorkScope({ ...snapshot, groups: [] }, { workspaceId: 'a', groupId: 'g', accessScope: 'group', relativePath: '' }).missing, true)
  assert.equal(describeWorkScope({ ...snapshot, groups: [{ id: 'g', name: 'Research', workspaceIds: ['b'] }] }, { workspaceId: 'a', groupId: 'g', accessScope: 'group', relativePath: '' }).missing, true, 'a folder that left its group')
})

test('a saved session keeps its program; an old commander\'s lead becomes its program; a built-in tab needs its program', () => {
  const base = { id: 's1', workspaceId: 'a', groupId: '', accessScope: 'group', relativePath: '', model: 'm1', sessionId: '', createdAt: 1, usedAt: 2 }
  assert.deepEqual(readSession({ ...base, engine: 'claude', program: { kind: 'codex', account: 'own' } })?.program, { kind: 'codex', account: 'own' })
  const commander = readSession({ ...base, engine: 'claude', commander: { workers: [], lead: { kind: 'codex', account: 'global' } } })
  assert.deepEqual(commander?.program, { kind: 'codex', account: 'global' })
  assert.deepEqual(commander?.commander, { workers: [] })
  assert.deepEqual(readSession({ ...base, engine: 'builtin', program: { kind: 'builtin', account: 'own' } })?.program, { kind: 'builtin', account: 'app' }, 'the built-in agent has no own account')
  assert.deepEqual(readSession({ ...base, engine: 'builtin', program: { kind: 'builtin', account: 'global' } })?.program, { kind: 'builtin', account: 'global' })
  assert.equal(readSession({ ...base, engine: 'builtin' }), undefined)
  // A launch environment is kept for a program on its own sign-in only.
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e'
  assert.deepEqual(readSession({ ...base, engine: 'claude', program: { kind: 'codex', account: 'own', environment: id } })?.program, { kind: 'codex', account: 'own', environment: id })
  assert.deepEqual(readSession({ ...base, engine: 'claude', program: { kind: 'codex', account: 'global', environment: id } })?.program, { kind: 'codex', account: 'global' })
  assert.equal(readSession({ ...base, engine: 'builtin', program: { kind: 'claude', account: 'own' } }), undefined)
  assert.equal(readSession({ ...base, engine: 'claude', program: { kind: 'builtin', account: 'app' } })?.program, undefined, 'a terminal tab is not the built-in agent')
  assert.equal(readSession({ ...base, program: { kind: 'codex', account: 'own' } })?.program, undefined, 'OpenCode tabs have no program')
})

test('Claude Code, Codex and commander tabs move to other folders and keep their conversation; others stay', () => {
  const base: WorkSession = { id: 's1', workspaceId: 'a', groupId: '', accessScope: 'group', relativePath: '', model: '', sessionId: 'cc:0123456789abcdef:11111111-2222-4333-8444-555555555555', createdAt: 1, usedAt: 2,
    engine: 'claude', program: { kind: 'claude', account: 'own' }, commander: { workers: [] } }
  const group = { workspaceId: 'b', groupId: 'g', accessScope: 'group' as const, relativePath: '' }
  const moved = moveSession(base, group, 50)
  assert.deepEqual({ ...moved, commander: undefined }, { ...base, ...group, usedAt: 50, moved: true, commander: undefined })
  assert.equal(moved.sessionId, base.sessionId, 'the conversation goes along')
  assert.notEqual(moved, base)
  assert.equal(moveSession(base, { workspaceId: 'a', groupId: '', accessScope: 'group', relativePath: '' }), base, 'the same folders change nothing')
  assert.equal(moveSession(base, { workspaceId: 'a', groupId: '', accessScope: 'folder', relativePath: 'docs\\api/' }).relativePath, 'docs/api')
  // A tab that never connected has nothing to take along.
  assert.equal(moveSession({ ...base, sessionId: '' }, group).moved, undefined)
  // OpenCode, the built-in agent and run tabs keep their folder.
  for (const fixed of [{ ...base, engine: undefined, program: undefined, commander: undefined }, { ...base, engine: 'builtin' as const, program: { kind: 'builtin' as const, account: 'app' as const } }, { ...base, command: true as const }]) {
    assert.equal(canMoveSession(fixed), false)
    assert.equal(moveSession(fixed, group), fixed)
  }
  // The flag survives a restart until the tab connects in its new folders.
  assert.equal(readSession(JSON.parse(JSON.stringify(moved)))?.moved, true)
  assert.equal(readSession({ ...JSON.parse(JSON.stringify(moved)), sessionId: '' })?.moved, undefined)
})
