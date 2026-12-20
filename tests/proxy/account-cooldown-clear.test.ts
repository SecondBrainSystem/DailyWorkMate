// Plan 1.4 E3: fixing an account (new credentials, a successful re-check, re-enabling it) clears
// all of its cooldowns at once, including the hard rests persisted to account-health.json.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { AccountHealth } from '../../src/main/proxy/accountHealth.ts'
import { classifyFailure } from '../../src/main/proxy/failureClass.ts'

const AUTH = classifyFailure({ status: 401, error: 'Invalid API key' })
const MODEL_LIMIT = classifyFailure({ status: 429, error: 'Daily free limit reached on model x/y. Try again in 2h' })

test('clearAccount lifts account, model and soft rests and writes the cooldown file at once', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wp12-health-'))
  const file = path.join(dir, 'account-health.json')
  try {
    const health = new AccountHealth({ persistPath: file })
    health.markFailure('a', 'm', AUTH)
    health.markFailure('a', 'cline-free/x', MODEL_LIMIT)
    health.markFailure('b', 'm', AUTH)
    for (let i = 0; i < 3; i += 1) health.markFailure('a', 'm', { kind: 'server', scope: 'account', retryable: true, hard: false })
    health.flush()
    assert.equal(JSON.parse(readFileSync(file, 'utf-8')).entries.length, 3)

    health.clearAccount('a')
    assert.equal(health.isHardResting('a'), false)
    assert.equal(health.isHardResting('a', 'cline-free/x'), false, 'model-specific rests are cleared too')
    assert.equal(health.isSoftResting('a'), false)
    assert.equal(health.failureCount('a'), 0)
    assert.equal(health.isHardResting('b'), true, 'other accounts keep their rests')
    // Written without waiting for the debounce: a restart right now cannot bring the rest back.
    const saved = JSON.parse(readFileSync(file, 'utf-8')).entries
    assert.deepEqual(saved.map((entry: { accountId: string }) => entry.accountId), ['b'])
    const restarted = new AccountHealth({ persistPath: file })
    assert.equal(restarted.isHardResting('a'), false)
    assert.equal(restarted.isHardResting('a', 'cline-free/x'), false)
    assert.equal(restarted.isHardResting('b'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a success on one model keeps other model rests; only clearAccount lifts them all', () => {
  const health = new AccountHealth()
  health.markFailure('a', 'cline-free/x', MODEL_LIMIT)
  // This is what a successful request does (loadBalancer.clearAccountFailure with its model).
  health.markSuccess('a', 'other-model')
  assert.equal(health.isHardResting('a', 'cline-free/x'), true)
  health.clearAccount('a')
  assert.equal(health.isHardResting('a', 'cline-free/x'), false)
  health.clearAccount('never-seen')
})

test('deleting an account clears its cooldowns (accounts:delete handler)', async () => {
  const { readFileSync: read } = await import('node:fs')
  const source = read(path.resolve('src/main/ipc/handlers.ts'), 'utf-8')
  const handler = /IpcChannels\.ACCOUNTS_DELETE,[\s\S]*?\n {2}\}\)/.exec(source)?.[0] ?? ''
  assert.match(handler, /const deleted = AccountManager\.delete\(id\)/)
  assert.match(handler, /if \(deleted\) clearAccountCooldowns\(id, 'account deleted'\)/)
  assert.match(handler, /return deleted/)
})

test('accounts:health and accounts:clearHealth are wired through channels, handlers and preload', async () => {
  const { readFileSync: read } = await import('node:fs')
  const channels = read(path.resolve('src/main/ipc/channels.ts'), 'utf-8')
  const handlers = read(path.resolve('src/main/ipc/handlers.ts'), 'utf-8')
  const preload = read(path.resolve('src/preload/index.ts'), 'utf-8')
  assert.match(channels, /ACCOUNTS_HEALTH: 'accounts:health'/)
  assert.match(channels, /ACCOUNTS_CLEAR_HEALTH: 'accounts:clearHealth'/)
  assert.match(handlers, /IpcChannels\.ACCOUNTS_HEALTH, async \(\): Promise<AccountRest\[\]> => loadBalancer\.healthSnapshot\(\)/)
  const clear = /IpcChannels\.ACCOUNTS_CLEAR_HEALTH,[\s\S]*?\n {2}\}\)/.exec(handlers)?.[0] ?? ''
  assert.match(clear, /typeof accountId !== 'string'/, 'the account ID is validated at the IPC boundary')
  assert.match(clear, /storeManager\.getAccountById\(accountId\)/)
  assert.match(clear, /loadBalancer\.clearAccountCooldowns\(accountId\)/)
  assert.match(preload, /health: \(\): Promise<AccountRest\[\]> =>\s*ipcRenderer\.invoke\(IpcChannels\.ACCOUNTS_HEALTH\)/)
  assert.match(preload, /clearHealth: \(accountId: string\): Promise<boolean> =>\s*ipcRenderer\.invoke\(IpcChannels\.ACCOUNTS_CLEAR_HEALTH, accountId\)/)
})
