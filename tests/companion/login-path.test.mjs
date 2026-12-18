import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadLoginPath, loginShell, mergePaths, readLoginPath, withLoginPath } from '../../src/main/companion/loginPath.ts'
import { loadMain, withProcess } from '../startup/load-main.mjs'

/** A real shell: the system's, or on Windows the one that comes with Git. */
function shell(name) {
  if (process.platform !== 'win32') return ['/bin/' + name, '/usr/bin/' + name].find(existsSync)
  const git = spawnSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true }).stdout?.trim()
  return git && [path.join(git, '../../../usr/bin', name + '.exe')].find(existsSync)
}
const bash = shell('bash')
const skip = !bash && 'no bash on this computer'
let home
before(() => { home = mkdtempSync(path.join(os.tmpdir(), 'dailyworkmate-login-')) })
after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
const startup = text => writeFileSync(path.join(home, '.bash_profile'), text)
const read = (timeout, file = bash) => readLoginPath(file, timeout, { ...process.env, HOME: home, ENV: '' })

test('PATH is what the startup files of the login shell make of it, whatever else they print', { skip }, async () => {
  startup('echo Welcome back\nexport PATH="/opt/qa tools/bin:$PATH"\necho warning >&2\ncase $- in *i*) PATH="/opt/interactive/bin:$PATH";; esac\n')
  const folders = (await read()).split(':')
  assert.deepEqual(folders.slice(0, 2), ['/opt/interactive/bin', '/opt/qa tools/bin'])
  assert.ok(folders.length > 2)
})

test('text in PATH is never run as a command', { skip }, async () => {
  startup(`export PATH='/qa/$(touch "$HOME/injected")/\`touch "$HOME/injected"\`;touch $HOME/injected:'"$PATH"\n`)
  assert.match(await read(), /^\/qa\/\$\(touch /)
  assert.equal(existsSync(path.join(home, 'injected')), false)
})

test('a program the startup files leave running does not delay the answer; a hanging or failing shell is given up', { skip }, async () => {
  startup('sleep 4 &\nexport PATH="/opt/background/bin:$PATH"\n')
  let started = Date.now()
  assert.match(await read(), /^\/opt\/background\/bin:/)
  assert.ok(Date.now() - started < 3500, 'took ' + (Date.now() - started) + ' ms')
  startup('sleep 30\n')
  started = Date.now()
  assert.equal(await read(400), '')
  assert.ok(Date.now() - started < 3000)
  startup('exit 3\n')
  assert.equal(await read(), '')
  assert.equal(await read(undefined, path.join(home, 'missing-shell')), '')
})

test('a plain POSIX shell works as well', { skip: !shell('dash') && 'no dash on this computer' }, async () => {
  writeFileSync(path.join(home, '.profile'), 'PATH="/opt/dash/bin:$PATH"; export PATH\n')
  assert.match(await read(undefined, shell('dash')), /^\/opt\/dash\/bin:/)
})

test('only known login shells are asked', () => {
  const choose = (SHELL, account = '') => loginShell({ SHELL }, () => account, () => true)
  assert.equal(choose('/bin/zsh'), '/bin/zsh')
  assert.equal(choose('/opt/homebrew/bin/fish'), '/opt/homebrew/bin/fish')
  assert.equal(choose(undefined, '/bin/bash'), '/bin/bash', 'some desktops do not set SHELL')
  for (const other of ['/usr/bin/nu', '/usr/local/bin/pwsh', '/bin/tcsh', 'bash', './zsh', '/usr/sbin/nologin', '']) assert.equal(choose(other), '', other)
  assert.equal(loginShell({ SHELL: '/bin/zsh' }, () => '', () => false), '')
})

test('folders are merged in order, once, and relative ones are dropped', () => {
  assert.equal(mergePaths('/a:/b', '/usr/bin:/a:.:bin::/b', '/c'), '/a:/b:/usr/bin:/c')
})

test('Windows keeps its environment and starts no shell', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  assert.equal(await loadLoginPath(), '')
  const env = { Path: 'C:\\Windows' }
  assert.equal(withLoginPath(env, ['C:\\claude']), env)
})

test('the login shell is asked once per run and its folders come first', { skip }, async () => {
  let shells = 0
  const child = { spawn: () => {
    shells++
    const process = Object.assign(new EventEmitter(), { pid: 1, stdout: Object.assign(new EventEmitter(), { setEncoding() {}, destroy() {} }) })
    setTimeout(() => process.stdout.emit('data', '__DAILYWORKMATE_PATH__\n/opt/homebrew/bin:/usr/bin\n__DAILYWORKMATE_PATH__\n'), 10)
    return process
  } }
  const module = await loadMain('src/main/companion/loginPath.ts', { 'node:child_process': child, 'node:fs': { existsSync: () => true }, 'node:os': { userInfo: () => ({ shell: '/bin/zsh' }) } })
  await withProcess({ platform: 'darwin', env: { ...process.env, SHELL: '/bin/zsh' } }, async () => {
    assert.equal(module.withLoginPath({ PATH: '/bin' }).PATH, '/bin', 'usable before the shell has answered')
    await Promise.all([module.loadLoginPath(), module.loadLoginPath()])
    await module.loadLoginPath()
    assert.equal(shells, 1)
    assert.deepEqual(module.withLoginPath({ PATH: '/usr/bin:/bin', HOME: '/Users/qa' }, ['/opt/claude']), { PATH: '/opt/homebrew/bin:/usr/bin:/bin:/opt/claude', HOME: '/Users/qa' })
  })
})

test('Claude Code waits for the login shell and starts with its folders, in chats and in Work tabs', async t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'dailyworkmate-claude-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  mkdirSync(path.join(directory, 'work'))
  let answered = false
  const spawned = []
  const child = () => Object.assign(new EventEmitter(), { pid: undefined, exitCode: 0, stdout: Object.assign(new EventEmitter(), { setEncoding() {} }), stderr: Object.assign(new EventEmitter(), { setEncoding() {} }), stdin: Object.assign(new EventEmitter(), { end() {} }) })
  const { ClaudeCodeAgent, ClaudeCodeTerminalService } = await loadMain('src/main/companion/claudeCode.ts', {
    'node:child_process': { spawn: (file, _args, options) => { spawned.push([file, options.env.PATH]); return child() } },
    './loginPath.ts': { loadLoginPath: async () => { await new Promise(resolve => setTimeout(resolve, 20)); answered = true },
      withLoginPath: (env, extra) => ({ ...env, PATH: ['/login/bin', ...extra].join(':') }) },
    './processRegistry.ts': { staleProcessesReaped: async () => {}, trackProcess() {} },
  })
  const storage = { home: directory, get: async () => ({ workspaces: [{ id: 'qa', name: 'qa', path: path.join(directory, 'work'), writable: false }] }) }
  const proxy = () => ({ proxyHost: '127.0.0.1', proxyPort: 1, enableApiKey: true, apiKeys: [{ key: 'k', enabled: true }] })
  const locate = () => answered ? { file: '/login/npm/claude', prefix: [], display: 'claude' } : null
  await new ClaudeCodeAgent(storage, proxy, locate).start({ workspaceId: '', model: 'm', prompt: 'hello' })
  answered = false
  const work = new ClaudeCodeTerminalService(storage, proxy, () => (file, _args, options) => { spawned.push([file, options.env.PATH]); return { write() {}, resize() {}, kill() {}, onData() {}, onExit() {} } }, locate)
  await work.open({ workspaceId: 'qa', model: 'm', cols: 80, rows: 24 })
  assert.deepEqual(spawned, [['/login/npm/claude', '/login/bin:/login/npm'], ['/login/npm/claude', '/login/bin:/login/npm']])
  await work.close()
})
