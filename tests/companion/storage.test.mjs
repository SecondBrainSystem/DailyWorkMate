import test, { before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile, utimes } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { loadMain, useEnvironment, withProcess } from '../startup/load-main.mjs'

const output = path.resolve('tmp/qa/companion-storage.mjs')
let CompanionStorage
before(async () => {
  await mkdir(path.dirname(output), { recursive: true })
  await build({
    entryPoints: ['src/main/companion/storage.ts'], outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external',
    plugins: [{ name: 'electron-mock', setup(builder) {
      builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'qa' }))
      builder.onLoad({ filter: /.*/, namespace: 'qa' }, () => ({ contents: `
        export const app = { isPackaged: false, getAppPath: () => process.cwd(), getLocale: () => 'en-US', getPath: () => process.cwd() }
        export const safeStorage = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'dpapi',
          encryptString: value => Buffer.from(value), decryptString: value => value.toString() }` }))
    } }],
  })
  ;({ CompanionStorage } = await import(pathToFileURL(output).href))
})

async function storageWith(state) {
  await mkdir(path.resolve('tmp'), { recursive: true })
  const home = await mkdtemp(path.join(path.resolve('tmp'), 'companion-storage-'))
  await mkdir(path.join(home, 'data'), { recursive: true })
  if (state) await writeFile(path.join(home, 'data', 'companion.json'), JSON.stringify(state))
  process.env.DAILYWORKMATE_COMPANION_HOME = home
  try { return { home, storage: new CompanionStorage() } } finally { delete process.env.DAILYWORKMATE_COMPANION_HOME }
}
const settings = { name: 'DailyWorkMate', persona: '', model: '', autoSpeak: false, ttsMode: 'local', language: 'en-US', systemVoice: '', voice: 'alloy', speechRate: 1,
  avatar: '', stt: { baseUrl: '', model: 'whisper-1', apiKey: '' }, tts: { baseUrl: '', model: 'tts-1', apiKey: '' } }

test('unreadable legacy messages are dropped without resetting folder grants', async () => {
  const workspace = path.resolve('tmp')
  const { storage } = await storageWith({ nameVersion: 1, settings, groups: [], workspaces: [{ id: 'qa', name: 'qa', path: workspace, writable: true }],
    messages: Array.from({ length: 201 }, (_, index) => ({ id: 'm' + index, role: 'user', content: 'x', mode: 'chat', createdAt: 1 })) })
  const saved = await storage.get()
  assert.equal(saved.workspaces.length, 1, 'folder grants survive')
  assert.deepEqual(saved.messages, [])
  assert.match(storage.warnings.join('\n'), /Legacy chat messages/)
  assert.doesNotMatch(storage.warnings.join('\n'), /authorize folders again/)
})

test('legacy messages keep tool activity and errors for migration', async () => {
  const tools = [{ id: 'read', name: 'read', status: 'completed', title: 'README.md' }]
  const { storage } = await storageWith({ nameVersion: 1, settings, groups: [], workspaces: [],
    messages: [{ id: 'a', role: 'assistant', content: 'Done', mode: 'agent', createdAt: 1, tools, toolStatus: 'used', error: 'partial' }] })
  const [message] = (await storage.get()).messages
  assert.deepEqual(message.tools, tools); assert.equal(message.toolStatus, 'used'); assert.equal(message.error, 'partial')
})

test('the 2D avatar is encoded once and re-read only after the file changes', async () => {
  const { home, storage } = await storageWith({ nameVersion: 1, settings: { ...settings, avatar: 'avatar.png' }, groups: [], workspaces: [], messages: [] })
  const file = path.join(home, 'data', 'avatar.png')
  await writeFile(file, Buffer.from('first'))
  const first = await storage.avatarUrl()
  assert.equal(first, 'data:image/png;base64,' + Buffer.from('first').toString('base64'))
  assert.equal(await storage.avatarUrl(), first)
  await writeFile(file, Buffer.from('second!'))
  await utimes(file, new Date(), new Date(Date.now() + 5000))
  assert.equal(await storage.avatarUrl(), 'data:image/png;base64,' + Buffer.from('second!').toString('base64'))
})

test('resetting deletes conversations, saved servers and their passwords, but nothing outside the data folder', async t => {
  const { home, storage } = await storageWith({ settings, workspaces: [], messages: [] })
  t.after(() => rm(home, { recursive: true, force: true }))
  const project = path.join(home, 'user-project')
  await mkdir(project)
  await writeFile(path.join(project, 'work.txt'), 'mine')
  const files = ['opencode-v2/data/opencode/opencode.db', 'claude-code/config/projects/a/session.jsonl', 'ssh/secrets.json', 'terminal/ssh/known_hosts']
  for (const file of files) {
    await mkdir(path.dirname(path.join(home, 'data', file)), { recursive: true })
    await writeFile(path.join(home, 'data', file), 'private')
  }
  await symlink(project, path.join(home, 'data', 'opencode-v2', 'linked'), 'junction')
  await storage.reset()
  assert.deepEqual((await readdir(path.join(home, 'data'))).sort(), ['claude-code', 'companion.json', 'terminal'])
  assert.deepEqual([await readdir(path.join(home, 'data', 'claude-code')), await readdir(path.join(home, 'data', 'terminal'))], [[], []])
  assert.equal(await readFile(path.join(project, 'work.txt'), 'utf8'), 'mine')
  await storage.reset()
})

test('a folder still in use is reported, and the other folders are deleted all the same', { skip: process.platform !== 'win32' && 'only Windows locks folders in use' }, async t => {
  const { home, storage } = await storageWith({ settings, workspaces: [], messages: [] })
  const used = path.join(home, 'data', 'opencode-v2')
  await mkdir(used, { recursive: true })
  await mkdir(path.join(home, 'data', 'ssh'))
  const child = spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1000)"], { cwd: used, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
  t.after(() => { child.kill() })
  await once(child.stdout, 'data')
  await assert.rejects(storage.reset(), /could not be deleted.*opencode-v2/i)
  assert.deepEqual(await readdir(path.join(home, 'data')), ['companion.json', 'opencode-v2'])
  child.kill()
  await once(child, 'exit')
  await storage.reset()
  assert.deepEqual(await readdir(path.join(home, 'data')), ['companion.json'])
  await rm(home, { recursive: true, force: true })
})

test('companion data lies next to this AppImage, never next to the one whose terminal started the application', async t => {
  useEnvironment(t, { DAILYWORKMATE_COMPANION_HOME: undefined, PORTABLE_EXECUTABLE_DIR: undefined, PORTABLE_EXECUTABLE_FILE: undefined, APPIMAGE: '/home/me/Apps/Some.AppImage', APPDIR: '/tmp/.mount_SomeAB' })
  const { companionHome } = await loadMain('src/main/companion/storage.ts', { electron: { app: { isPackaged: true, getPath: () => '/home/me/.config/dailyworkmate' }, safeStorage: {} } })
  const home = execPath => withProcess({ platform: 'linux', execPath }, () => companionHome())
  assert.equal(await home('/tmp/.mount_SomeAB/dailyworkmate'), path.join('/home/me/Apps', 'companion'))
  assert.equal(await home('/opt/DailyWorkMate/dailyworkmate'), path.join('/home/me/.config/dailyworkmate', 'companion'))
})

test('folders on servers are kept apart from local ones, share groups with them and are checked when read back', async t => {
  const { home, storage } = await storageWith({ nameVersion: 1, settings, messages: [], groups: [], workspaces: [{ id: 'local', name: 'local', path: path.resolve('tmp'), writable: true }] })
  t.after(() => rm(home, { recursive: true, force: true }))
  await storage.saveWorkspaceGroup({ name: 'Shop', workspaceIds: ['local'] })
  const groupId = (await storage.get()).groups[0].id
  await storage.addRemoteWorkspace({ hostId: 'host', path: '~/app', writable: false, groupId }, '/srv/app')
  await storage.addRemoteWorkspace({ hostId: 'host', path: '/srv/app', name: 'again', writable: true }, '/srv/app')
  const saved = await storage.get(), [remote] = saved.remoteWorkspaces
  assert.deepEqual(saved.remoteWorkspaces, [{ id: remote.id, hostId: 'host', path: '/srv/app', name: 'app', writable: true }], 'adding it again only changes its access')
  assert.deepEqual(saved.groups[0].workspaceIds, ['local', remote.id])
  await assert.rejects(storage.grant(remote.id), /not authorized/, 'a path on a server is never used as a local folder')
  assert.equal((await storage.remoteWorkspace(remote.id)).path, '/srv/app'); assert.equal(await storage.remoteWorkspace('local'), undefined)
  await assert.rejects(storage.addRemoteWorkspace({ hostId: 'host', path: 'x', writable: true }, 'relative'), /Invalid remote workspace/)

  const file = path.join(home, 'data', 'companion.json'), text = await readFile(file, 'utf8')
  const reopened = async content => { await writeFile(file, content); process.env.DAILYWORKMATE_COMPANION_HOME = home; try { return await new CompanionStorage().get() } finally { delete process.env.DAILYWORKMATE_COMPANION_HOME } }
  assert.deepEqual((await reopened(text)).remoteWorkspaces, saved.remoteWorkspaces)
  const before = JSON.parse(text); delete before.remoteWorkspaces; before.groups[0].workspaceIds = ['local']
  assert.deepEqual((await reopened(JSON.stringify(before))).remoteWorkspaces, [], 'data of an earlier version')
  await reopened(text); await storage.updateWorkspace(remote.id, false); assert.equal((await storage.remoteWorkspace(remote.id)).writable, false)
  await storage.updateWorkspace(remote.id, null)
  assert.deepEqual([(await storage.get()).remoteWorkspaces, (await storage.get()).groups[0].workspaceIds], [[], ['local']])
})
