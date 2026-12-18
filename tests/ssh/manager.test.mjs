import test, { before } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { newKey, posixShell, startServer } from './fixtures/server.mjs'

let SshManager
before(async () => {
  await mkdir('tmp/qa', { recursive: true })
  const output = path.resolve('tmp/qa/ssh-manager-tests.mjs')
  await build({ entryPoints: ['src/main/ssh/manager.ts'], outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external' })
  ;({ SshManager } = await import(pathToFileURL(output).href))
})

const id = n => String(n).repeat(8) + '-2222-2222-2222-222222222222'
const host = (n, server, extra = {}) => ({ id: id(n), name: 'qa' + n, host: '127.0.0.1', port: server.port, user: 'qa', auth: 'password', keyPath: '', jumpId: '', group: '', color: '', directory: '', startup: '', keepAlive: 0, forwards: [], createdAt: 1, lastUsedAt: 0, ...extra })
async function scratch(t) { const directory = await mkdtemp(path.join(os.tmpdir(), 'dwm-ssh-client-')); t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 })); return directory }
/** `answer(prompt)` plays the user; every question is recorded. */
async function client(t, hosts, answer = defaultAnswer, options = {}) {
  const home = options.home ?? await scratch(t)
  const questions = []
  const manager = new SshManager({ home, userKnownHosts: path.join(home, 'none'), agent: '', identities: [], ...options, emit: event => {
    if (event.type !== 'prompt') return
    questions.push(event.prompt)
    const reply = answer(event.prompt)
    if (reply) queueMicrotask(() => manager.reply(event.prompt.id, reply))
  } })
  manager.setHosts(hosts)
  t.after(() => manager.dispose())
  return { manager, questions, home }
}
const defaultAnswer = prompt => prompt.kind === 'host-key' ? { accept: true } : { accept: true, answers: ['correct horse'] }
const wait = async (check, message, timeout = 8000) => { const end = Date.now() + timeout; for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) throw new Error('Timed out: ' + message); await new Promise(resolve => setTimeout(resolve, 20)) } }
const commands = { skip: !posixShell && 'needs a POSIX shell' }

test('one sign-in serves files and commands, and an accepted server key is remembered', async t => {
  const server = await startServer(t)
  await writeFile(server.local('/hello.txt'), '你好\n')
  const { manager, questions, home } = await client(t, [host(1, server)])
  const listings = await Promise.all([manager.list(id(1), '/'), manager.list(id(1), '/')])
  assert.deepEqual(listings[0].entries.map(entry => [entry.name, entry.type]), [['hello.txt', 'file']])
  assert.equal((await manager.readText(id(1), '/hello.txt')).content, '你好\n')
  assert.equal(server.log.connections, 1, 'parallel callers share one connection')
  assert.deepEqual(questions.map(question => question.kind), ['host-key', 'password'])
  assert.match(questions[0].fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/)
  await manager.dispose()

  const again = await client(t, [host(1, server)], defaultAnswer, { home })
  await again.manager.list(id(1), '/')
  assert.deepEqual(again.questions.map(question => question.kind), ['password'])
  assert.doesNotMatch(await readFile(path.join(home, 'known_hosts'), 'utf8'), /127\.0\.0\.1/, 'server names are stored hashed')
})

test('a changed server key is refused unless the user replaces it', async t => {
  const first = await startServer(t)
  const { manager, home } = await client(t, [host(1, first)])
  await manager.list(id(1), '/')
  await manager.dispose()
  const changed = await startServer(t, { hostKey: newKey().private })
  const moved = host(1, changed)
  // The same address now answers with another key: copy the record to the new port.
  const { KnownHosts } = await import(pathToFileURL(path.resolve('src/main/ssh/knownHosts.ts')).href)
  const records = new KnownHosts(path.join(home, 'known_hosts'))
  const { utils } = (await import('ssh2')).default
  await records.trust('127.0.0.1', changed.port, utils.parseKey(first.hostKey).getPublicSSH())

  const refuse = await client(t, [moved], prompt => prompt.kind === 'host-key-changed' ? { accept: false } : defaultAnswer(prompt), { home })
  await assert.rejects(refuse.manager.list(id(1), '/'), /cancelled/)
  assert.deepEqual(refuse.questions.map(question => question.kind), ['host-key-changed'])
  assert.notEqual(refuse.questions[0].fingerprint, refuse.questions[0].previousFingerprint)
  assert.ok(!changed.log.auth.includes('password'), 'no password reaches a server with the wrong key')

  const replace = await client(t, [moved], prompt => prompt.kind.startsWith('host-key') ? { accept: true } : defaultAnswer(prompt), { home })
  await replace.manager.list(id(1), '/')
  await replace.manager.dispose()
  const after = await client(t, [moved], defaultAnswer, { home })
  await after.manager.list(id(1), '/')
  assert.deepEqual(after.questions.map(question => question.kind), ['password'])
})

test('a wrong password is asked again, at most three times; cancelling stops the attempt', async t => {
  const server = await startServer(t)
  const answers = ['wrong', 'correct horse']
  const retry = await client(t, [host(1, server)], prompt => prompt.kind === 'host-key' ? { accept: true } : { accept: true, answers: [answers[prompt.attempt - 1]] })
  await retry.manager.list(id(1), '/')
  assert.deepEqual(retry.questions.filter(question => question.kind === 'password').map(question => question.attempt), [1, 2])

  const wrong = await client(t, [host(1, server)], prompt => prompt.kind === 'host-key' ? { accept: true } : { accept: true, answers: ['no'] })
  await assert.rejects(wrong.manager.list(id(1), '/'), /Sign-in failed for qa on qa@127\.0\.0\.1:\d+ \(server accepts: publickey, password\)/)
  assert.equal(wrong.questions.filter(question => question.kind === 'password').length, 3)

  const cancelled = await client(t, [host(1, server)], prompt => ({ accept: prompt.kind === 'host-key' }))
  await assert.rejects(cancelled.manager.list(id(1), '/'), /cancelled/)
  assert.deepEqual(cancelled.manager.status().connections, [])
})

test('key files: plain, encrypted with a passphrase, and followed by a one-time code', async t => {
  const plain = newKey(), locked = newKey('ed25519', { passphrase: 'open sesame', cipher: 'aes256-ctr', rounds: 4 })
  const directory = await scratch(t)
  const plainFile = path.join(directory, 'id_plain'), lockedFile = path.join(directory, 'id_locked')
  await writeFile(plainFile, plain.private); await writeFile(lockedFile, locked.private)
  const server = await startServer(t, { keys: [plain.public, locked.public] })
  const direct = await client(t, [host(1, server, { auth: 'key', keyPath: plainFile })])
  await direct.manager.list(id(1), '/')
  assert.deepEqual(direct.questions.map(question => question.kind), ['host-key'])

  const passphrases = ['nope', 'open sesame']
  const encrypted = await client(t, [host(1, server, { auth: 'key', keyPath: lockedFile })], prompt => prompt.kind === 'passphrase' ? { accept: true, answers: [passphrases[prompt.attempt - 1]] } : defaultAnswer(prompt))
  await encrypted.manager.list(id(1), '/')
  assert.deepEqual(encrypted.questions.filter(question => question.kind === 'passphrase').map(question => [question.attempt, question.keyPath]), [[1, lockedFile], [2, lockedFile]])

  const strict = await startServer(t, { keys: [plain.public], methods: ['publickey'], secondFactor: true })
  const codes = await client(t, [host(1, strict, { auth: 'key', keyPath: plainFile })], prompt => prompt.kind === 'interactive' ? { accept: true, answers: ['123456'] } : defaultAnswer(prompt))
  await codes.manager.list(id(1), '/')
  const question = codes.questions.find(item => item.kind === 'interactive')
  assert.deepEqual([question.title, question.fields, question.canRemember], ['Two-step sign-in', [{ label: 'Verification code: ', echo: true }], false])
})

test('a terminal starts the login shell with prompt and folder reports and leaves no files behind', commands, async t => {
  const server = await startServer(t)
  await mkdir(server.local('/work dir'))
  const { manager } = await client(t, [host(1, server)])
  const shell = await manager.shell(id(1), { cols: 90, rows: 20, directory: '~' })
  assert.equal(shell.integrated, true)
  let output = ''
  shell.process.onData(data => { output += data })
  let exit
  shell.process.onExit(({ exitCode }) => { exit = exitCode })
  await wait(() => /\x1b\]133;A\x07\x1b\]7;file:\/\/[^\x07]+\x07/.test(output), 'first prompt: ' + JSON.stringify(output))
  shell.process.write('echo "shell:$0:${DWM_RC_DIR-gone}"; ls -d "${TMPDIR:-/tmp}"/dwm-shell.* 2>/dev/null | wc -l; cd "work dir"\n')
  await wait(() => /\]7;file:\/\/[^\x07]*\/work dir\x07/.test(output), 'folder report: ' + JSON.stringify(output))
  assert.match(output, /shell:[^\n]*bash:gone/)
  shell.process.resize(120, 40)
  await wait(() => server.log.window?.cols === 120 && server.log.window.rows === 40, 'window size')
  assert.equal(manager.status().connections[0].terminals, 1)
  shell.process.write('exit 3\n')
  await wait(() => exit !== undefined, 'shell exit')
  assert.equal(exit, 3)
  assert.equal(manager.status().connections[0].terminals, 0)
})

test('an account without commands still gets a plain terminal, and a lost connection ends it', async t => {
  const server = await startServer(t, { noCommands: true })
  const { manager } = await client(t, [host(1, server, { startup: 'show version' })])
  const shell = await manager.shell(id(1), { cols: 80, rows: 24, directory: '~' })
  assert.equal(shell.integrated, false)
  let output = '', exit
  shell.process.onData(data => { output += data }); shell.process.onExit(({ exitCode }) => { exit = exitCode })
  await wait(() => output.includes('show version'), 'startup command')
  assert.ok(output.startsWith('router> '), 'output from before the listener was attached is kept')
  server.drop()
  await wait(() => exit !== undefined, 'exit after the connection was lost')
  assert.equal(exit, 255)
  assert.deepEqual(manager.status().connections, [])
})

test('remote text is saved only over the version that was read, through a temporary file', async t => {
  const server = await startServer(t)
  await writeFile(server.local('/app.conf'), 'a=1\n')
  const { manager } = await client(t, [host(1, server)])
  const opened = await manager.readText(id(1), '/app.conf')
  const saved = await manager.writeText(id(1), '/app.conf', 'a=2\n', opened.revision)
  assert.equal(await readFile(server.local('/app.conf'), 'utf8'), 'a=2\n')
  await writeFile(server.local('/app.conf'), 'changed elsewhere\n')
  await assert.rejects(manager.writeText(id(1), '/app.conf', 'a=3\n', saved.revision), /changed/)
  await assert.rejects(manager.writeText(id(1), '/app.conf', 'new\n', ''), /already exists/)
  await manager.writeText(id(1), '/new.txt', 'new\n', '')
  assert.deepEqual((await readdir(server.root)).sort(), ['app.conf', 'new.txt'], 'no temporary files stay behind')
  await writeFile(server.local('/image.bin'), Buffer.from([1, 0, 2]))
  await assert.rejects(manager.readText(id(1), '/image.bin'), /Binary/)
  await assert.rejects(manager.readText(id(1), '/missing'), /No such remote file/)
})

test('a replaced file keeps its owner, also where the server lets nobody change owners or add files', async t => {
  for (const [name, limits] of [['owner set on the new file', {}], ['no chown', { noChown: true }], ['no new files', { noNewFiles: true }]]) {
    const owners = { '/site.conf': [33, 34] }, server = await startServer(t, { owners, ...limits }), local = await scratch(t)
    await writeFile(server.local('/site.conf'), 'a=1\n'); await writeFile(path.join(local, 'site.conf'), 'a=3\n')
    const { manager } = await client(t, [host(1, server)])
    const opened = await manager.readText(id(1), '/site.conf')
    const saved = await manager.writeText(id(1), '/site.conf', 'a=2\n', opened.revision)
    assert.equal(await readFile(server.local('/site.conf'), 'utf8'), 'a=2\n', name); assert.deepEqual(owners['/site.conf'], [33, 34], name)
    assert.equal((await manager.readText(id(1), '/site.conf')).revision, saved.revision, name)
    const transfer = await manager.upload(id(1), [path.join(local, 'site.conf')], '/', true)
    const ended = await wait(() => { const info = manager.status().transfers.find(item => item.id === transfer.id); return info.status !== 'running' && info }, name)
    assert.deepEqual([ended.status, ended.error], ['done', ''], name)
    assert.equal(await readFile(server.local('/site.conf'), 'utf8'), 'a=3\n', name); assert.deepEqual(owners['/site.conf'], [33, 34], name)
    assert.deepEqual(await readdir(server.root), ['site.conf'], name)
  }
})

test('items downloaded together never overwrite each other, and giving up leaves no connection open', async t => {
  const server = await startServer(t), local = await scratch(t)
  for (const [folder, name] of [['one', 'note.txt'], ['two', 'NOTE.txt']]) { await mkdir(server.local('/' + folder)); await writeFile(server.local('/' + folder + '/' + name), folder) }
  const { manager } = await client(t, [host(1, server)], defaultAnswer, { idleClose: 50 })
  const transfer = manager.download(id(1), ['/one/note.txt', '/two/NOTE.txt'], local)
  await wait(() => manager.status().transfers.find(item => item.id === transfer.id).status !== 'running', 'download')
  assert.deepEqual((await readdir(local)).sort(), ['NOTE (1).txt', 'note.txt'].sort()); assert.equal(await readFile(path.join(local, 'note.txt'), 'utf8'), 'one')
  await wait(() => !manager.status().connections.length, 'idle connection closed')
  await manager.connect(id(1))
  await assert.rejects(manager.shell(id(1), { cols: 80, rows: 24, directory: '' }, AbortSignal.abort()))
  await wait(() => !manager.status().connections.length, 'connection closed after a cancelled request')
})

test('folders upload and download with progress; existing names need confirmation', async t => {
  const server = await startServer(t), local = await scratch(t)
  const { manager } = await client(t, [host(1, server)])
  await mkdir(path.join(local, 'site', 'assets'), { recursive: true })
  const large = Buffer.alloc(300000, 7)
  await writeFile(path.join(local, 'site', 'index.html'), '<p>')
  await writeFile(path.join(local, 'site', 'assets', 'large.bin'), large)
  const finished = async transfer => wait(() => { const info = manager.status().transfers.find(item => item.id === transfer.id); return info.status !== 'running' && info }, 'transfer')
  const uploaded = await finished(await manager.upload(id(1), [path.join(local, 'site')], '/', false))
  assert.deepEqual([uploaded.status, uploaded.error, uploaded.bytes, uploaded.total, uploaded.filesDone], ['done', '', 300003, 300003, 2])
  assert.ok((await readFile(server.local('/site/assets/large.bin'))).equals(large))
  assert.deepEqual(await manager.upload(id(1), [path.join(local, 'site')], '/', false), { conflicts: ['site'] })

  const target = path.join(local, 'downloads')
  await mkdir(target)
  for (const expected of ['site', 'site (1)']) {
    const downloaded = await finished(manager.download(id(1), ['/site'], target))
    assert.equal(downloaded.status, 'done', downloaded.error)
    assert.ok((await readFile(path.join(target, expected, 'assets', 'large.bin'))).equals(large))
  }
  await manager.removePath(id(1), '/site')
  assert.deepEqual(await readdir(server.root), [])
  await assert.rejects(manager.removePath(id(1), '/'), /root folder/)
})

test('cancelling a transfer leaves no partial file', async t => {
  const server = await startServer(t, { slowReads: 60 }), local = await scratch(t)
  await writeFile(server.local('/big.bin'), Buffer.alloc(6 * 1024 * 1024))
  const { manager } = await client(t, [host(1, server)])
  const transfer = manager.download(id(1), ['/big.bin'], local)
  const info = () => manager.status().transfers.find(item => item.id === transfer.id)
  await wait(() => info().bytes > 0, 'progress')
  manager.cancelTransfer(transfer.id)
  await wait(() => info().status !== 'running', 'cancelled')
  assert.equal(info().status, 'cancelled')
  assert.deepEqual(await readdir(local), [])
})

test('port forwards: local, SOCKS5 and remote', async t => {
  const server = await startServer(t)
  const echo = net.createServer(socket => { socket.on('error', () => {}); socket.on('data', data => socket.write('echo:' + data)) })
  await new Promise(resolve => echo.listen(0, '127.0.0.1', resolve)); t.after(() => echo.close())
  const port = async () => { const probe = net.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); const free = probe.address().port; await new Promise(resolve => probe.close(resolve)); return free }
  const talk = (target, parts) => new Promise((resolve, reject) => {
    const socket = net.connect(target, '127.0.0.1'); const received = []
    const step = () => { const part = parts.shift(); if (part === undefined) { socket.destroy(); resolve(Buffer.concat(received)) } else socket.write(part) }
    socket.once('connect', step); socket.once('error', reject); socket.on('data', data => { received.push(data); step() })
  })
  const { manager } = await client(t, [host(1, server)])
  const forward = (n, type, bindPort) => ({ id: id(n), type, bindPort, targetHost: '127.0.0.1', targetPort: echo.address().port, label: '', auto: false })
  const [local, socks, remote] = [await port(), await port(), await port()]
  await manager.startForward(id(1), forward(3, 'local', local))
  assert.equal(String(await talk(local, ['hi'])), 'echo:hi')
  await manager.startForward(id(1), forward(4, 'dynamic', socks))
  const target = Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, echo.address().port >> 8, echo.address().port & 255])
  assert.match(String(await talk(socks, [Buffer.from([5, 1, 0]), target, 'proxied'])), /echo:proxied$/)
  await manager.startForward(id(1), forward(5, 'remote', remote))
  assert.equal(String(await talk(remote, ['back'])), 'echo:back')
  assert.deepEqual(manager.status().connections[0].forwards.map(item => item.status), ['active', 'active', 'active'])
  await assert.rejects(manager.startForward(id(1), forward(6, 'local', local)), /already in use/)
  await manager.stopForward(id(1), id(3))
  await assert.rejects(talk(local, ['closed']), /ECONNREFUSED/)
})

test('a remote forward that was refused at first answers each connection once', async t => {
  const limits = { noRemoteForward: true }, server = await startServer(t, limits)
  let connections = 0
  const echo = net.createServer(socket => { connections++; socket.on('error', () => {}); socket.on('data', data => socket.write('echo:' + data)) })
  await new Promise(resolve => echo.listen(0, '127.0.0.1', resolve)); t.after(() => echo.close())
  const probe = net.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); const bindPort = probe.address().port; await new Promise(resolve => probe.close(resolve))
  const { manager } = await client(t, [host(1, server)])
  const forward = { id: id(7), type: 'remote', bindPort, targetHost: '127.0.0.1', targetPort: echo.address().port, label: '', auto: false }
  await assert.rejects(manager.startForward(id(1), forward), /refused this remote forward/)
  limits.noRemoteForward = false
  await manager.startForward(id(1), forward)
  const answer = await new Promise((resolve, reject) => { const socket = net.connect(bindPort, '127.0.0.1', () => socket.write('hi')); socket.once('error', reject); socket.once('data', data => { resolve(String(data)); socket.destroy() }) })
  assert.equal(answer, 'echo:hi'); assert.equal(connections, 1)
})

test('a jump host carries the connection and stays open while it is used', async t => {
  const jump = await startServer(t), target = await startServer(t)
  await writeFile(target.local('/inside.txt'), 'x')
  const { manager, questions } = await client(t, [host(1, jump), host(2, target, { jumpId: id(1) })], defaultAnswer, { idleClose: 30 })
  assert.deepEqual((await manager.list(id(2), '/')).entries.map(entry => entry.name), ['inside.txt'])
  assert.deepEqual(questions.map(question => [question.hostName, question.kind]), [['qa1', 'host-key'], ['qa1', 'password'], ['qa2', 'host-key'], ['qa2', 'password']])
  assert.equal(target.log.connections, 1)
  await wait(() => !manager.status().connections.length, 'idle connections close, the jump host last')
  const loop = [host(1, jump, { jumpId: id(2) }), host(2, target, { jumpId: id(1) })]
  manager.setHosts(loop)
  await assert.rejects(manager.list(id(2), '/'), /loop/)
})

test('connections go through HTTP and SOCKS5 proxies', async t => {
  const server = await startServer(t)
  const seen = []
  const proxy = net.createServer(socket => {
    socket.on('error', () => {})
    socket.once('data', data => {
      if (data[0] === 5) {
        socket.write(Buffer.from([5, 0]))
        socket.once('data', request => { seen.push(['socks5', request.subarray(5, 5 + request[4]).toString()]); const upstream = net.connect(request.readUInt16BE(5 + request[4]), '127.0.0.1', () => { socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); socket.pipe(upstream).pipe(socket) }); upstream.on('error', () => {}) })
        return
      }
      const [, address, port] = /^CONNECT ([^:]+):(\d+)/.exec(data.toString())
      seen.push(['http', address])
      const upstream = net.connect(Number(port), '127.0.0.1', () => { socket.write('HTTP/1.1 200 OK\r\n\r\n'); socket.pipe(upstream).pipe(socket) }); upstream.on('error', () => {})
    })
  })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve)); t.after(() => proxy.close())
  for (const type of ['http', 'socks5']) {
    const { manager } = await client(t, [host(1, server, { host: 'internal.example', proxy: { type, host: '127.0.0.1', port: proxy.address().port } })])
    await manager.list(id(1), '/')
  }
  assert.deepEqual(seen, [['http', 'internal.example'], ['socks5', 'internal.example']])
})

test('agent commands run in their folder with input, a time limit and cancellation', commands, async t => {
  const server = await startServer(t)
  const { manager } = await client(t, [host(1, server)])
  const run = (command, extra = {}) => manager.exec(id(1), { command, directory: '/', timeout: 10000, execId: 'x' + Math.random(), ...extra })
  const result = await run('cat; echo problem >&2; exit 4', { stdin: 'typed' })
  assert.deepEqual([result.code, result.stdout, result.stderr, result.timedOut], [4, 'typed', 'problem\n', false])
  const slow = await run('sleep 5', { timeout: 1000 })
  assert.equal(slow.timedOut, true)
  const pending = run('sleep 5', { execId: 'stop-me' })
  setTimeout(() => manager.cancelCommand('stop-me'), 200)
  await assert.rejects(pending, /cancelled/)
})
