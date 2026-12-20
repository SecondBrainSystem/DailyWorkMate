import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { RemoteFolderStore } from '../../src/main/ssh/folders.ts'
import { SshService } from '../../src/main/ssh/service.ts'
import { MAX_REMOTE_FOLDERS, forgetRemoteFolder, pinRemoteFolder, rankRemoteFolders, readRemoteFolders, remoteFolderLabel, remoteHome, visitRemoteFolder } from '../../src/shared/ssh.ts'

const HOST = '11111111-2222-4333-8444-555555555555', OTHER = '66666666-7777-4888-9999-000000000000'
const HOUR = 3600_000, DAY = 24 * HOUR
async function scratch(t) { const directory = await mkdtemp(path.join(os.tmpdir(), 'dwm-ssh-folders-')); t.after(() => rm(directory, { recursive: true, force: true })); return directory }

test('folders are ranked like zoxide: pinned first, then uses weighted by how recent they are', () => {
  const now = 100 * DAY
  let set = visitRemoteFolder(undefined, '/srv/app/', now - 30 * DAY)
  for (let index = 0; index < 5; index++) set = visitRemoteFolder(set, '/srv/app', now - 30 * DAY)
  set = visitRemoteFolder(set, '/home/zack/papers', now - 10 * 60_000)
  set = visitRemoteFolder(set, '/home/zack/papers/../papers', now - 5 * 60_000)
  set = visitRemoteFolder(set, '/tmp', now - 2 * DAY)
  assert.deepEqual(set.folders.find(folder => folder.path === '/srv/app')?.uses, 6, 'paths are normalized before counting')
  // /srv/app: 6 uses a month ago = 1.5; papers: 2 uses this hour = 8; /tmp: 1 use this week = 1.
  assert.deepEqual(rankRemoteFolders(set.folders, now).map(folder => folder.path), ['/home/zack/papers', '/srv/app', '/tmp'])
  set = pinRemoteFolder(set, '/tmp', true, now)
  assert.deepEqual(rankRemoteFolders(set.folders, now).map(folder => folder.path), ['/tmp', '/home/zack/papers', '/srv/app'])
  set = pinRemoteFolder(set, '/data/new', true, now)
  assert.deepEqual(set.folders.find(folder => folder.path === '/data/new'), { path: '/data/new', uses: 0, lastUsedAt: now, pinned: true }, 'a bookmark needs no visit')
  assert.equal(pinRemoteFolder(set, '/never', false, now), set, 'unpinning an unknown folder changes nothing')
  set = forgetRemoteFolder(set, '/tmp/')
  assert.ok(!set.folders.some(folder => folder.path === '/tmp'))
  assert.equal(visitRemoteFolder(set, '/', now), set, 'the root is not remembered')
})

test('the home folder is learned, shown as ~ and never listed; only the most used unpinned folders are kept', () => {
  let set = visitRemoteFolder(undefined, '/home/zack', 1)
  set = remoteHome(set, '/home/zack/')
  assert.deepEqual([set.home, set.folders], ['/home/zack', []])
  assert.equal(visitRemoteFolder(set, '/home/zack', 2), set)
  assert.deepEqual(['/home/zack/a/b', '/home/zack', '/home/zackary', '/srv'].map(item => remoteFolderLabel(item, '/home/zack')), ['~/a/b', '~', '/home/zackary', '/srv'])
  assert.equal(remoteFolderLabel('/srv', ''), '/srv')
  for (let index = 0; index < MAX_REMOTE_FOLDERS + 5; index++) set = visitRemoteFolder(set, '/data/' + index, 1000 + index)
  set = pinRemoteFolder(set, '/data/0', true, 5000)
  set = visitRemoteFolder(set, '/data/extra', 6000)
  assert.equal(set.folders.filter(folder => !folder.pinned).length, MAX_REMOTE_FOLDERS)
  assert.ok(set.folders.some(folder => folder.path === '/data/0' && folder.pinned), 'pinned folders are never dropped for new ones')
  assert.ok(set.folders.some(folder => folder.path === '/data/extra'))
})

test('saved folders are checked when read: bad hosts, paths and numbers are left out', () => {
  const index = readRemoteFolders({ [HOST]: { home: '/home/z', folders: [{ path: '/a', uses: 3, lastUsedAt: 5, pinned: true }, { path: '/a', uses: 9 }, { path: 'relative' }, { path: '/b\u0001' }, { path: '/c', uses: -4, lastUsedAt: 'x' }, null] },
    'not-a-host': { folders: [{ path: '/x' }] }, [OTHER]: { home: 'relative', folders: 'nope' } })
  assert.deepEqual(index, { [HOST]: { home: '/home/z', folders: [{ path: '/a', uses: 3, lastUsedAt: 5, pinned: true }, { path: '/c', uses: 0, lastUsedAt: 0, pinned: false }] }, [OTHER]: { home: '', folders: [] } })
  assert.deepEqual(readRemoteFolders([1, 2]), {})
})

test('the store learns the home from a fresh shell, counts moves, saves once and forgets removed servers', async t => {
  const directory = await scratch(t), changes = []
  let now = 1000
  const store = new RemoteFolderStore(directory, index => changes.push(index), () => now)
  // Started in ~ (no start folder of its own): the first report is the home folder.
  await store.moved(HOST, '/home/zack', '~', '')
  await store.moved(HOST, '/home/zack/papers', '/home/zack', '')
  now += 10
  await store.moved(HOST, '/home/zack/papers', '/home/zack/papers/sub', '')
  // A server whose start folder is set: the first report is that folder, not the home.
  await store.moved(OTHER, '/srv/site', '~', '/srv/site')
  // Asked for ~/work: the home is what comes before it.
  await store.moved(OTHER, '/home/deploy/work', '~/work', '/srv/site')
  await store.moved(OTHER, 'relative', '/srv', '')
  const index = await store.list()
  assert.deepEqual(index[HOST], { home: '/home/zack', folders: [{ path: '/home/zack/papers', uses: 2, lastUsedAt: 1010, pinned: false }] })
  assert.deepEqual(index[OTHER].home, '/home/deploy')
  assert.deepEqual(index[OTHER].folders.map(folder => folder.path).sort(), ['/home/deploy/work', '/srv/site'])
  assert.ok(changes.length >= 4)
  await assert.rejects(store.visit('nope', '/x'), /Invalid SSH host/)
  await assert.rejects(store.pin(HOST, 'relative', true), /absolute/)
  await store.pin(HOST, '/opt/tools', true)
  await store.save()
  const saved = JSON.parse(await readFile(path.join(directory, 'folders.json'), 'utf8'))
  assert.deepEqual(Object.keys(saved.hosts).sort(), [HOST, OTHER].sort())
  const reloaded = await new RemoteFolderStore(directory).list()
  assert.ok(reloaded[HOST].folders.some(folder => folder.path === '/opt/tools' && folder.pinned))
  await store.removeHost(OTHER)
  await store.forget(HOST, '/opt/tools')
  await store.save()
  const after = await new RemoteFolderStore(directory).list()
  assert.deepEqual(Object.keys(after), [HOST])
  assert.ok(!after[HOST].folders.some(folder => folder.path === '/opt/tools'))
})

test('a damaged file is set aside instead of blocking the terminals; after a reset nothing is written', async t => {
  const directory = await scratch(t)
  await writeFile(path.join(directory, 'folders.json'), '{not json')
  const store = new RemoteFolderStore(directory)
  assert.deepEqual(await store.list(), {})
  assert.ok((await readdir(directory)).some(name => name.startsWith('folders.json.recovery-')))
  store.stop()
  await store.visit(HOST, '/srv')
  await store.save()
  assert.ok(!(await readdir(directory)).includes('folders.json'))
})

test('the SSH service records folders of saved servers only and drops them with the server', async () => {
  const calls = []
  const folders = { visit: async (...args) => calls.push(['visit', ...args]), moved: async (...args) => calls.push(['moved', ...args]), removeHost: async id => calls.push(['remove', id]) }
  const store = { list: async () => [{ id: HOST, directory: '/srv/start' }], remove: async () => {}, view: async () => [] }
  const service = new SshService({ store, folders, run: async () => undefined, synchronize: async () => {}, connected: () => false, emit: () => {} })
  await service.terminalFolder(HOST, '/srv/app')
  await service.terminalFolder(HOST, '~/later')
  await service.terminalFolder(OTHER, '/srv/app')
  await service.terminalFolder(HOST, '/srv/next', '~')
  await service.removeHost(HOST)
  assert.deepEqual(calls, [['visit', HOST, '/srv/app'], ['moved', HOST, '/srv/next', '~', '/srv/start'], ['remove', HOST]])
})
