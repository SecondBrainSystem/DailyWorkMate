import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { accountEnvironment, accountHomes, prepareAccountFolder, startLine, startTask, switchLine, withSetup } from '../../src/main/terminal/accounts.ts'
import { DEFAULT_ACCOUNTS, findAccount, type CliEnvironment } from '../../src/shared/cliEnvironments.ts'

const account = (extra: Partial<CliEnvironment> = {}): CliEnvironment => ({ id: 'account-side', kind: 'codex', name: 'side', variables: [{ name: 'CODEX_HOME', value: '$env:USERPROFILE\\.codex-side' }], ...extra })
const base = { USERPROFILE: 'C:\\Users\\me', Path: 'C:\\Windows' }
const [claude, codex] = DEFAULT_ACCOUNTS

test('an account sets its variables and names where its conversations are', () => {
  assert.equal(accountEnvironment(base, account(), 'win32').CODEX_HOME, 'C:\\Users\\me\\.codex-side')
  assert.equal(accountHomes(base, account(), 'win32').codex, 'C:\\Users\\me\\.codex-side')
  // Names ignore case on Windows, for the program and for this lookup.
  assert.equal(accountHomes(base, account({ variables: [{ name: 'codex_home', value: 'D:\\codex' }] }), 'win32').codex, 'D:\\codex')
  assert.equal(findAccount([account()], 'default-codex'), codex)
  assert.equal(findAccount([account()], 'account-side')?.name, 'side')
  assert.equal(findAccount([account()], undefined), undefined)
})

test('the start line runs the account\'s commands before its program, joined for each shell', () => {
  assert.equal(startLine(account(), 'powershell'), 'codex')
  assert.equal(startLine(claude, 'powershell'), 'claude')
  const full = account({ setup: 'conda activate ai\nUse-Proxy', command: 'codex --model x' })
  assert.equal(startLine(full, 'powershell'), 'conda activate ai; Use-Proxy; codex --model x')
  assert.equal(startLine(full, 'cmd'), 'conda activate ai & Use-Proxy & codex --model x')
  assert.equal(withSetup(full, 'bash', 'codex resume 1'), 'conda activate ai; Use-Proxy; codex resume 1')
  assert.equal(startLine(account({ kind: 'other', variables: [] , setup: 'x' }), 'bash'), 'x', 'an account without a program only sets things up')
  assert.deepEqual(startTask(full), { program: 'codex' })
  assert.equal(startTask(account({ kind: 'other', command: 'gemini' })), undefined)
})

test('a running shell is switched in its own syntax, and nothing of the account before stays', () => {
  const quote = account({ variables: [{ name: 'CODEX_HOME', value: "D:\\it's" }] })
  assert.equal(switchLine(base, undefined, quote, 'powershell', 'win32'), "$env:CODEX_HOME = 'D:\\it''s'; codex")
  assert.equal(switchLine(base, undefined, account(), 'cmd', 'win32'), 'set "CODEX_HOME=C:\\Users\\me\\.codex-side" & codex')
  assert.equal(switchLine({ HOME: '/home/me' }, undefined, account({ variables: [{ name: 'CODEX_HOME', value: "~/it's" }] }), 'zsh', 'linux'), "export CODEX_HOME='/home/me/it'\\''s'; codex")
  assert.equal(switchLine({ HOME: '/home/me' }, undefined, account({ variables: [{ name: 'CODEX_HOME', value: "~/it's" }] }), 'fish', 'linux'), "set -gx CODEX_HOME '/home/me/it\\'s'; codex")
  assert.equal(switchLine(base, undefined, account(), 'nu', 'win32'), '$env.CODEX_HOME = "C:\\\\Users\\\\me\\\\.codex-side"; codex')
  // Back to the usual account: what the terminal started with is put back, or the variable removed.
  const before = account({ variables: [{ name: 'CODEX_HOME', value: 'D:\\x' }, { name: 'HTTPS_PROXY', value: 'http://a' }] })
  assert.equal(switchLine({ ...base, HTTPS_PROXY: 'http://own' }, before, codex, 'powershell', 'win32'), "Remove-Item Env:CODEX_HOME -ErrorAction SilentlyContinue; $env:HTTPS_PROXY = 'http://own'; codex")
  assert.equal(switchLine(base, before, codex, 'cmd', 'win32'), 'set "CODEX_HOME=" & set "HTTPS_PROXY=" & codex')
  // Another program's account: only its own settings and the ones to undo.
  assert.equal(switchLine({ HOME: '/h' }, undefined, claude, 'bash', 'linux'), 'unset CLAUDE_CONFIG_DIR; claude')
})

test('keys and PATH are never typed into a running shell', () => {
  assert.throws(() => switchLine(base, undefined, account({ variables: [{ name: 'OPENAI_API_KEY', value: 'qa-secret' }] }), 'powershell', 'win32'), error => /密钥/.test(String(error)) && !/qa-secret/.test(String(error)))
  assert.throws(() => switchLine(base, undefined, account({ variables: [{ name: 'Path', value: 'C:\\x;$env:PATH' }] }), 'powershell', 'win32'), /PATH/)
  // Leaving an account with a key only removes it.
  assert.equal(switchLine(base, account({ variables: [{ name: 'OPENAI_API_KEY', value: 'qa-secret' }] }), codex, 'bash', 'linux'), 'unset CODEX_HOME; unset OPENAI_API_KEY; codex')
})

test('a new account gets its sign-in folder, a relative one does not', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dwm-account-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const folder = path.join(root, '.codex-new'), item = account({ variables: [{ name: 'CODEX_HOME', value: folder }] })
  prepareAccountFolder(accountEnvironment(process.env, item), item)
  assert.equal(existsSync(folder), true)
  const relative = account({ variables: [{ name: 'CODEX_HOME', value: 'dwm-relative-qa' }] })
  prepareAccountFolder(accountEnvironment(process.env, relative), relative)
  assert.equal(existsSync('dwm-relative-qa'), false)
})
