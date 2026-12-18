import test, { before } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { posixShell, startServer } from './fixtures/server.mjs'

let TerminalHost
before(async () => {
  await mkdir('tmp/qa', { recursive: true })
  const output = path.resolve('tmp/qa/ssh-terminal-host-tests.mjs')
  await build({ entryPoints: ['src/main/terminal/host.ts'], outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external' })
  ;({ TerminalHost } = await import(pathToFileURL(output).href))
})
const id = n => String(n).repeat(8) + '-4444-4444-4444-444444444444'
const wait = async (check, message, timeout = 8000) => { const end = Date.now() + timeout; for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) throw new Error('Timed out: ' + message); await new Promise(resolve => setTimeout(resolve, 20)) } }
async function setup(t, server, answer = prompt => prompt.kind === 'host-key' ? { accept: true } : { accept: true, answers: ['correct horse'] }) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dwm-ssh-terminal-'))
  const saved = { id: id(9), name: 'QA server', host: '127.0.0.1', port: server.port, user: 'qa', auth: 'password', keyPath: '', jumpId: '', group: '', color: '', directory: '', startup: '', keepAlive: 0, forwards: [], createdAt: 1, lastUsedAt: 0 }
  const hosts = []
  const open = async () => {
    const host = new TerminalHost(home, '', ''), prompts = []
    hosts.push(host)
    host.onEvent(event => { if (event.type !== 'ssh' || event.event.type !== 'prompt') return; prompts.push(event.event.prompt); const reply = answer(event.event.prompt); if (reply) queueMicrotask(() => host.ssh.reply(event.event.prompt.id, reply)) })
    await host.initialize(); await host.sync({ workspaces: [], groups: [], persona: '', executable: '', sshHosts: [saved] })
    return { host, prompts }
  }
  const first = await open()
  t.after(async () => { for (const host of hosts) await host.detach(); await rm(home, { recursive: true, force: true, maxRetries: 5 }) })
  return { ...first, open, saved }
}
const input = (n, extra = {}) => ({ id: id(n), kind: 'ssh', profile: id(9), directory: '~', cols: 90, rows: 24, ...extra })

test('a remote terminal opens, follows the remote folder, reports its activity and reconnects only on request', { skip: !posixShell && 'needs a POSIX shell' }, async t => {
  const server = await startServer(t)
  await mkdir(server.local('/project one'))
  const { host, open } = await setup(t, server)
  const created = await host.create(input(1))
  assert.deepEqual(created.sessions.map(session => [session.kind, session.title, session.status]), [['ssh', 'QA server', 'starting']], 'signing in does not block the interface')
  const session = () => host.state().sessions[0]
  await wait(() => session().status === 'running', 'connected')
  await wait(() => session().info?.activity === 'prompt' || session().info?.activity === 'idle', 'prompt seen: ' + JSON.stringify(session()))
  await host.write(id(1), 'cd "project one"\n')
  await wait(() => session().directory.endsWith('/project one'), 'folder follows: ' + session().directory)
  await assert.rejects(host.create(input(2, { profile: id(8) })), /removed/)
  await host.write(id(1), 'exit\n')
  await wait(() => session().status === 'exited', 'exit')
  await host.restart(id(1))
  await wait(() => session().status === 'running', 'reconnected in place')
  server.drop()
  await wait(() => session().status === 'error', 'lost connection')
  assert.match(session().error, /connection to the server was lost/)
  await host.restart(id(1)); await wait(() => session().status === 'running', 'reconnected after a loss')
  await host.detach()

  const again = await open()
  await again.host.select(id(1))
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(again.host.state().sessions[0].status, 'exited', 'a saved tab does not sign in by itself')
  assert.deepEqual(again.prompts, [])
})

test('closing a tab while it waits for a password cancels the sign-in', async t => {
  const server = await startServer(t)
  const { host, prompts } = await setup(t, server, prompt => prompt.kind === 'host-key' ? { accept: true } : undefined)
  await host.create(input(1))
  await wait(() => prompts.some(prompt => prompt.kind === 'password'), 'password question')
  await host.close(id(1))
  await wait(() => !host.ssh.prompts().length && !host.ssh.status().connections.length, 'question and connection end')
  assert.deepEqual(host.state().sessions, [])
})
