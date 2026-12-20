// accounts:health shows every running cooldown with its reason: hard rests of accounts and of
// account + model (also after a restart), and soft rests (rate backoff, quarantine).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { AccountHealth, RATE_BASE_MS, SOFT_FAIL_THRESHOLD, SOFT_RECOVERY_MS } from '../../src/main/proxy/accountHealth.ts'
import { classifyFailure } from '../../src/main/proxy/failureClass.ts'

const AUTH = classifyFailure({ status: 401, error: 'Invalid API key' })
const MODEL_LIMIT = classifyFailure({ status: 429, error: 'Daily free limit reached on model x/y. Try again in 2h' })
const RATE = classifyFailure({ status: 429, error: 'Too many requests' })
const SERVER = classifyFailure({ status: 503, error: 'Service unavailable' })

test('hard rests appear with kind, end time and the redacted message, and survive a restart', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'health-snapshot-'))
  const file = path.join(dir, 'account-health.json')
  let now = 1_000_000
  try {
    const health = new AccountHealth({ persistPath: file, now: () => now })
    health.markFailure('a', 'm', AUTH, false, 'Invalid API key: Bearer sk-secret-123456 was rejected')
    health.markFailure('a', 'X/Y', MODEL_LIMIT, false, 'Daily free limit reached on model x/y')
    const snapshot = health.snapshot()
    assert.equal(snapshot.length, 2)
    const account = snapshot.find(rest => !rest.model)!
    assert.equal(account.accountId, 'a')
    assert.equal(account.kind, 'auth')
    assert.equal(account.hard, true)
    assert.equal(account.until, now + 10 * 60_000)
    assert.doesNotMatch(account.message!, /sk-secret/, 'secrets are redacted')
    assert.match(account.message!, /Bearer \[REDACTED\]/)
    const model = snapshot.find(rest => rest.model)!
    assert.equal(model.model, 'x/y', 'model rests are keyed in lower case')
    assert.equal(model.kind, 'quota')

    health.flush()
    const saved = JSON.parse(readFileSync(file, 'utf-8')).entries
    assert.ok(saved.every((entry: { message?: string }) => typeof entry.message === 'string'))
    const restarted = new AccountHealth({ persistPath: file, now: () => now })
    assert.deepEqual(restarted.snapshot().map(({ accountId, model: rested, kind, hard, message }) => ({ accountId, model: rested, kind, hard, message })),
      health.snapshot().map(({ accountId, model: rested, kind, hard, message }) => ({ accountId, model: rested, kind, hard, message })))

    now += 10 * 60_000 + 1
    assert.deepEqual(health.snapshot().map(rest => rest.kind), ['quota'], 'an expired rest is left out')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('soft rests: rate backoff and quarantine appear as soft, with the latest kind and message', () => {
  let now = 5_000_000
  const health = new AccountHealth({ now: () => now })
  health.markFailure('r', undefined, RATE, false, 'Too many requests')
  const [rate] = health.snapshot()
  assert.deepEqual({ accountId: rate.accountId, kind: rate.kind, hard: rate.hard, until: rate.until, message: rate.message },
    { accountId: 'r', kind: 'rate', hard: false, until: now + RATE_BASE_MS, message: 'Too many requests' })

  for (let index = 0; index < SOFT_FAIL_THRESHOLD - 1; index += 1) health.markFailure('s', undefined, SERVER, false, 'Service unavailable')
  assert.equal(health.snapshot().some(rest => rest.accountId === 's'), false, 'below the threshold nothing rests')
  health.markFailure('s', undefined, SERVER, false, 'Bad gateway')
  const quarantined = health.snapshot().find(rest => rest.accountId === 's')!
  assert.equal(quarantined.hard, false)
  assert.equal(quarantined.kind, 'server')
  assert.equal(quarantined.message, 'Bad gateway')
  assert.equal(quarantined.until, now + SOFT_RECOVERY_MS)

  health.markSuccess('s')
  assert.equal(health.snapshot().some(rest => rest.accountId === 's'), false, 'a success ends the quarantine')
  now += RATE_BASE_MS + 1
  assert.equal(health.snapshot().length, 0)
})

test('messages are shortened and an account without text still lists its rest', () => {
  const health = new AccountHealth()
  health.markFailure('long', undefined, AUTH, false, 'x'.repeat(1000))
  health.markFailure('plain', undefined, AUTH)
  const [long, plain] = ['long', 'plain'].map(id => health.snapshot().find(rest => rest.accountId === id)!)
  assert.ok(long.message!.length <= 301)
  assert.equal(plain.message, undefined)
  health.clearAccount('long')
  assert.deepEqual(health.snapshot().map(rest => rest.accountId), ['plain'])
})
