import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { readSshConfig } from '../../src/main/ssh/config.ts'
import { SshHostStore } from '../../src/main/ssh/store.ts'
import { SshService } from '../../src/main/ssh/service.ts'
import { parseSshAddress } from '../../src/shared/ssh.ts'

async function scratch(t) { const directory = await mkdtemp(path.join(os.tmpdir(), 'dwm-ssh-store-')); t.after(() => rm(directory, { recursive: true, force: true })); return directory }
// Not encryption: only shows that plain text never reaches the file.
const cipher = (available = true) => ({ available: () => available, encrypt: text => Buffer.from([...text].reverse().join('')).toString('base64'), decrypt: value => [...Buffer.from(value, 'base64').toString()].reverse().join('') })

test('hosts are saved without secrets; passwords are encrypted and forgotten when the account changes', async t => {
  const home = await scratch(t), store = new SshHostStore(home, cipher())
  const saved = await store.save({ host: 'db.example', user: 'root', name: 'Database' })
  assert.deepEqual([saved.port, saved.auth, saved.savedPassword], [22, 'auto', false])
  assert.equal((await store.setSecret(saved.id, 'password', 'hunter2-secret')).savedPassword, true)
  const files = await Promise.all((await readdir(home)).map(name => readFile(path.join(home, name), 'utf8')))
  assert.ok(files.every(text => !text.includes('hunter2')))
  assert.equal(await new SshHostStore(home, cipher()).secret(saved.id, 'password'), 'hunter2-secret')
  assert.equal((await store.save({ ...saved, name: 'Renamed' })).savedPassword, true)
  assert.equal((await store.save({ ...saved, host: 'other.example' })).savedPassword, false, 'a password is never offered to another server')
  await store.setSecret(saved.id, 'password', 'again')
  await store.remove(saved.id)
  assert.equal(await store.secret(saved.id, 'password'), undefined)
})

test('without system encryption passwords are refused instead of stored in plain text', async t => {
  const store = new SshHostStore(await scratch(t), cipher(false))
  const saved = await store.save({ host: 'a.example' })
  await assert.rejects(store.setSecret(saved.id, 'password', 'secret'), /no secure storage/)
})

test('a jump host in use cannot be removed, loops are refused, damaged files are kept', async t => {
  const home = await scratch(t), store = new SshHostStore(home, cipher())
  const gate = await store.save({ host: 'gate.example', name: 'Gate' })
  const inner = await store.save({ host: '10.0.0.2', name: 'Inner', jumpId: gate.id })
  await assert.rejects(store.remove(gate.id), /Inner/)
  await assert.rejects(store.save({ ...gate, jumpId: inner.id }), /loop/)
  await assert.rejects(store.save({ host: '-oProxyCommand=calc' }), /Invalid server address/)
  await writeFile(path.join(home, 'hosts.json'), '{broken')
  const fresh = new SshHostStore(home, cipher())
  assert.deepEqual(await fresh.list(), [])
  assert.ok((await readdir(home)).some(name => name.startsWith('hosts.json.recovery-')))
})

test('ssh_config: first value wins, patterns and includes apply, aliases link to saved jump hosts', async t => {
  const home = await scratch(t), folder = path.join(home, '.ssh')
  await mkdir(path.join(folder, 'conf.d'), { recursive: true })
  await writeFile(path.join(folder, 'config'), `Include conf.d/*.conf
Host web prod-*
  HostName web.example.com
  User deploy
  User ignored
  Port=2200
  IdentityFile ~/.ssh/deploy key
  LocalForward 127.0.0.1:8080 localhost:80
  DynamicForward 1080
Host inner
  HostName %h.lan
  ProxyJump gate
Match user root
  Port 99
Host !web *
  ServerAliveInterval 30
Host *
  User fallback
`)
  await writeFile(path.join(folder, 'conf.d', 'gate.conf'), 'Host gate\n  HostName gate.example.com # office\n  User "jump user"\n')
  const file = path.join(folder, 'config')
  const hosts = Object.fromEntries((await readSshConfig(file, home)).map(entry => [entry.alias, entry]))
  assert.deepEqual(Object.keys(hosts).sort(), ['gate', 'inner', 'web'], 'patterns are not servers')
  assert.deepEqual([hosts.web.host.host, hosts.web.host.user, hosts.web.host.port, hosts.web.host.keepAlive], ['web.example.com', 'deploy', 2200, undefined])
  assert.equal(hosts.web.host.keyPath, path.join(home, '.ssh/deploy key'))
  assert.deepEqual(hosts.web.host.forwards.map(item => [item.type, item.bindPort, item.targetHost, item.targetPort, item.auto]), [['local', 8080, 'localhost', 80, false], ['dynamic', 1080, '', 0, false]])
  assert.deepEqual([hosts.inner.host.host, hosts.inner.host.user, hosts.inner.jump, hosts.inner.host.keepAlive], ['inner.lan', 'fallback', 'gate', 30])
  assert.deepEqual([hosts.gate.host.host, hosts.gate.host.user], ['gate.example.com', 'jump user'])

  const store = new SshHostStore(path.join(home, 'app'), cipher())
  const gate = await store.save({ host: 'gate.example.com', user: 'jump user' })
  const candidates = await store.importCandidates(file)
  assert.deepEqual(candidates.map(item => [item.name, item.jumpId]), [['web', undefined], ['inner', gate.id]].sort((a, b) => candidates.findIndex(c => c.name === a[0]) - candidates.findIndex(c => c.name === b[0])), 'saved servers are not offered again')
  assert.deepEqual(await store.importCandidates(path.join(home, 'missing')), [])
})

test('importing from ssh_config links jump hosts that are imported with it, and names the others', async t => {
  const home = await scratch(t), file = path.join(home, 'config')
  await writeFile(file, 'Host inner\n  HostName inner.lan\n  ProxyJump gate\nHost named\n  ProxyJump ops@gate:2222\nHost chain\n  ProxyJump gate,other\nHost url\n  ProxyJump ssh://user%40corp@jump.example.com\nHost gate\n  HostName gate.example.com\n  User jump\n')
  const store = new SshHostStore(path.join(home, 'app'), cipher()), candidates = await store.importCandidates(file)
  assert.deepEqual(candidates.map(item => [item.name, item.jump]), [['inner', 'jump@gate.example.com'], ['named', 'ops@gate.example.com:2222'], ['chain', 'gate,other'], ['url', 'user@corp@jump.example.com'], ['gate', undefined]])
  assert.deepEqual((await store.importHosts(candidates)).map(item => item.name), ['named', 'chain', 'url'])
  const hosts = await store.list(), gate = hosts.find(host => host.name === 'gate')
  assert.deepEqual(hosts.map(host => [host.name, host.jumpId]), [['inner', gate.id], ['named', ''], ['chain', ''], ['url', ''], ['gate', '']])
  assert.deepEqual(parseSshAddress('ssh://user%40corp@jump.example.com:2200/'), { host: 'jump.example.com', port: 2200, user: 'user@corp' })
  assert.equal(parseSshAddress('user%40corp@jump.example.com').user, 'user%40corp', 'only the URL form is encoded'); assert.equal(parseSshAddress('ssh://%zz@a'), undefined)
})

test('a saved password answers the first question only; a typed one is kept after the sign-in works', async t => {
  const store = new SshHostStore(await scratch(t), cipher())
  const { id } = await store.save({ host: 'a.example', user: 'qa' })
  const emitted = [], replies = []
  const service = new SshService({ store, synchronize: async () => {}, connected: () => true, emit: event => emitted.push(event), run: async (operation, args) => { if (operation === 'reply') replies.push(args); return operation === 'prompts' ? [] : undefined } })
  const prompt = (n, attempt, extra = {}) => ({ id: String(n).repeat(8) + '-3333-3333-3333-333333333333', hostId: id, hostName: 'a', address: 'a', kind: 'password', attempt, title: '', instructions: '', fields: [], canRemember: true, ...extra })
  const settle = () => new Promise(resolve => setTimeout(resolve, 60))
  service.hostEvent({ type: 'prompt', prompt: prompt(1, 1) }); await settle()
  assert.deepEqual(emitted.map(event => event.type), ['prompt'], 'nothing is stored yet, so the user is asked')
  await service.reply(prompt(1, 1).id, { accept: true, answers: ['typed'], remember: true })
  assert.deepEqual(replies.pop(), [prompt(1, 1).id, { accept: true, answers: ['typed'] }])
  service.hostEvent({ type: 'status', status: { connections: [{ hostId: id, status: 'connecting' }], transfers: [] } }); await settle()
  assert.equal(await store.secret(id, 'password'), undefined, 'not saved before the server accepted it')
  service.hostEvent({ type: 'status', status: { connections: [{ hostId: id, status: 'connected' }], transfers: [] } }); await settle()
  assert.equal(await store.secret(id, 'password'), 'typed')

  emitted.length = 0
  service.hostEvent({ type: 'prompt', prompt: prompt(2, 1) }); await settle()
  service.hostEvent({ type: 'prompt-closed', id: prompt(2, 1).id })
  assert.deepEqual([replies.pop()[1], emitted], [{ accept: true, answers: ['typed'] }, []], 'answered without showing anything')
  service.hostEvent({ type: 'prompt', prompt: prompt(3, 2) }); await settle()
  assert.deepEqual(emitted.map(event => event.prompt?.attempt), [2], 'a refused password is asked for')
  service.hostEvent({ type: 'prompt', prompt: prompt(4, 1, { kind: 'host-key', canRemember: false }) }); await settle()
  assert.equal(emitted.at(-1).prompt.kind, 'host-key', 'a server key is never accepted automatically')
})
