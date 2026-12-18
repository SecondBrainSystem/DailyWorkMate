import test, { before } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { posixShell, startServer } from '../ssh/fixtures/server.mjs'
import { workspaceTools } from '../../src/main/agents/workspaceTools.ts'

let SshManager, sshOperation, listRemoteWorkspace, readRemoteWorkspace
before(async () => {
  await mkdir('tmp/qa', { recursive: true })
  const output = path.resolve('tmp/qa/agents-ssh-tests.mjs')
  await build({ stdin: { contents: "export * from './src/main/ssh/manager.ts'; export * from './src/main/ssh/operations.ts'; export * from './src/main/companion/remoteWorkspaces.ts'", resolveDir: process.cwd(), loader: 'ts' }, outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external' })
  ;({ SshManager, sshOperation, listRemoteWorkspace, readRemoteWorkspace } = await import(pathToFileURL(output).href))
})
const id = '11111111-2222-2222-2222-222222222222', signal = () => new AbortController().signal

test('the same tools work on a server, inside the project only', { skip: !posixShell && 'needs a POSIX shell' }, async t => {
  const links = {}, server = await startServer(t, { links }), home = await mkdtemp(path.join(os.tmpdir(), 'dwm-remote-tools-'))
  const manager = new SshManager({ home, userKnownHosts: path.join(home, 'none'), agent: '', identities: [], emit: event => { if (event.type === 'prompt') queueMicrotask(() => manager.reply(event.prompt.id, event.prompt.kind === 'host-key' ? { accept: true } : { accept: true, answers: ['correct horse'] })) } })
  manager.setHosts([{ id, name: 'qa', host: '127.0.0.1', port: server.port, user: 'qa', auth: 'password', keyPath: '', jumpId: '', group: '', color: '', directory: '', startup: '', keepAlive: 0, forwards: [], createdAt: 1, lastUsedAt: 0 }])
  t.after(async () => { await manager.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 5 }) })
  await mkdir(server.local('/app/src'), { recursive: true }); await mkdir(server.local('/app/node_modules/x'), { recursive: true }); await mkdir(server.local('/other'), { recursive: true })
  await writeFile(server.local('/app/src/a.ts'), 'const needle = 1\nconst b = 2\n'); await writeFile(server.local('/app/node_modules/x/i.ts'), 'needle'); await writeFile(server.local('/other/secret.txt'), 'needle'); await writeFile(server.local('/app/.env'), 'needle')
  links[server.shared + '/app/link/secret.txt'] = server.shared + '/other/secret.txt'; links[server.shared + '/app/link'] = server.shared + '/other'
  const run = (operation, args = []) => sshOperation(manager, operation, args)
  const make = writable => { const tools = workspaceTools([{ key: 'app', path: server.shared + '/app', writable, remote: { hostId: id, hostName: 'qa' } }], run); return (name, args = {}) => { const tool = tools.find(item => item.name === name); if (!tool) throw new Error('no tool ' + name); return tool.run(args, signal()) } }
  const call = make(true)
  assert.match(await call('list_files'), /^src\/$/m); assert.equal(await call('read_file', { path: 'src/a.ts' }), '1\tconst needle = 1\n2\tconst b = 2\n3\t\n')
  await assert.rejects(call('read_file', { path: '../other/secret.txt' }), /outside/); await assert.rejects(call('read_file', { path: '/other/secret.txt' }), /outside/); await assert.rejects(call('read_file', { path: '.env' }), /credentials/)
  await assert.rejects(call('read_file', { path: 'link/secret.txt' }), /outside/); await assert.rejects(call('write_file', { path: 'link/new.txt', content: 'x' }), /outside/)
  await call('edit_file', { path: 'src/a.ts', old_text: 'const b = 2', new_text: 'const b = 3' }); await call('write_file', { path: 'new/deep/c.ts', content: 'c\n' }); await call('write_file', { path: 'new/deep/c.ts', content: 'cc\n' })
  assert.equal(await readFile(server.local('/app/src/a.ts'), 'utf8'), 'const needle = 1\nconst b = 3\n'); assert.equal(await readFile(server.local('/app/new/deep/c.ts'), 'utf8'), 'cc\n')
  assert.throws(() => make(false)('run_command', { command: 'ls' }), /no tool/)
  assert.equal(await call('search_text', { pattern: 'needle' }), 'src/a.ts:1: const needle = 1'); assert.equal((await call('find_files', { pattern: '*.ts' })).split('\n').sort().join('\n'), 'new/deep/c.ts\nsrc/a.ts')
  const workspace = { id: 'w', hostId: id, path: server.shared + '/app', name: 'app', writable: false }
  assert.deepEqual((await listRemoteWorkspace(workspace, 'src', run)), [{ name: 'a.ts', relativePath: 'src/a.ts', directory: false }]); assert.match(await readRemoteWorkspace(workspace, 'src/a.ts', run), /needle/)
  for (const outside of ['../other', '/other', 'link', 'src/../../other']) await assert.rejects(listRemoteWorkspace(workspace, outside, run), /outside|inside/, outside)
  await assert.rejects(readRemoteWorkspace(workspace, 'link/secret.txt', run), /outside/)
  assert.match(await call('run_command', { command: 'echo hi; exit 2' }), /^hi\n\[exit code 2\]$/)
})
