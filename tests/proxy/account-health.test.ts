import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { AccountHealth, RATE_BASE_MS, RATE_MAX_MS, RATE_RESET_MS, SOFT_FAIL_THRESHOLD, SOFT_RECOVERY_MS } from '../../src/main/proxy/accountHealth.ts'
import { classifyFailure, type FailureInfo } from '../../src/main/proxy/failureClass.ts'

const clock = (start = Date.parse('2026-10-30T12:00:00Z')) => {
  let now = start
  return { now: () => now, advance: (ms: number) => { now += ms } }
}
const SERVER: FailureInfo = { kind: 'server', scope: 'account', retryable: true, hard: false }
const RATE: FailureInfo = { kind: 'rate', scope: 'account', retryable: true, hard: false }

test('hard rests exclude the account (or only its model) until they end', () => {
  const time = clock()
  const health = new AccountHealth({ now: time.now })
  health.markFailure('a', 'm1', classifyFailure({ status: 401, error: 'Unauthorized' }, time.now()))
  assert.equal(health.isHardResting('a'), true)
  assert.equal(health.isHardResting('a', 'other'), true)
  assert.equal(health.restingUntil('a'), time.now() + 10 * 60_000)
  time.advance(10 * 60_000 + 1)
  assert.equal(health.isHardResting('a'), false)

  const cline = classifyFailure({ status: 429, error: 'Daily free limit reached on model x/y. Try again in 2h' }, time.now())
  health.markFailure('a', 'cline-free/x', cline)
  assert.equal(health.isHardResting('a', 'cline-free/x'), true)
  assert.equal(health.isHardResting('a', 'CLINE-FREE/X'), true)
  assert.equal(health.isHardResting('a', 'cline-free/z'), false)
  assert.equal(health.isHardResting('a'), false)
  assert.equal(health.restingUntil('a', 'cline-free/x'), time.now() + 2 * 3_600_000)

  // A success on another model keeps the rested model resting; a bare clear lifts everything.
  health.markSuccess('a', 'cline-free/z')
  assert.equal(health.isHardResting('a', 'cline-free/x'), true)
  health.markSuccess('a')
  assert.equal(health.isHardResting('a', 'cline-free/x'), false)
})

test('soft failures count toward the threshold and expire after the recovery time', () => {
  const time = clock()
  const health = new AccountHealth({ now: time.now })
  for (let i = 1; i < SOFT_FAIL_THRESHOLD; i += 1) health.markFailure('a', undefined, SERVER)
  assert.equal(health.isSoftResting('a'), false)
  assert.equal(health.failureCount('a'), SOFT_FAIL_THRESHOLD - 1)
  health.markFailure('a', undefined, SERVER)
  assert.equal(health.isSoftResting('a'), true)
  assert.equal(health.isHardResting('a'), false)
  time.advance(SOFT_RECOVERY_MS + 1)
  assert.equal(health.isSoftResting('a'), false)
  assert.equal(health.failureCount('a'), 0)

  health.markFailure('b', undefined, SERVER, true)
  assert.equal(health.isSoftResting('b'), true)
  health.markSuccess('b')
  assert.equal(health.failureCount('b'), 0)
})

test('rate limits back off from one minute, doubling to thirty, and reset after thirty quiet minutes', () => {
  const time = clock()
  const health = new AccountHealth({ now: time.now })
  const expected = [1, 2, 4, 8, 16, 30, 30].map(minutes => minutes * 60_000)
  for (const ms of expected) {
    health.markFailure('a', undefined, RATE)
    assert.equal(health.restingUntil('a')! - time.now(), ms)
    assert.equal(health.isSoftResting('a'), true)
    time.advance(1000)
  }
  assert.equal(Math.min(RATE_MAX_MS, RATE_BASE_MS * 2 ** 10), RATE_MAX_MS)
  time.advance(RATE_RESET_MS + 1)
  assert.equal(health.isSoftResting('a'), false)
  health.markFailure('a', undefined, RATE)
  assert.equal(health.restingUntil('a')! - time.now(), RATE_BASE_MS)
  // A longer Retry-After wins over the backoff.
  health.markFailure('a', undefined, { ...RATE, restMs: 10 * 60_000 })
  assert.equal(health.restingUntil('a')! - time.now(), 10 * 60_000)
})

test('a success ends the current rate rest but keeps the backoff streak until thirty quiet minutes', () => {
  const time = clock()
  const health = new AccountHealth({ now: time.now })
  health.markFailure('a', undefined, RATE)
  assert.equal(health.restingUntil('a')! - time.now(), RATE_BASE_MS)
  time.advance(RATE_BASE_MS + 1000)
  health.markSuccess('a')
  assert.equal(health.isSoftResting('a'), false, 'the success ends the running rest')
  assert.equal(health.restingUntil('a'), undefined)
  assert.equal(health.failureCount('a'), 0)
  health.markFailure('a', undefined, RATE)
  assert.equal(health.restingUntil('a')! - time.now(), 2 * RATE_BASE_MS, 'the second rate limit doubles the rest')
  time.advance(2 * RATE_BASE_MS + 1000)
  health.markSuccess('a')
  health.markFailure('a', undefined, RATE)
  assert.equal(health.restingUntil('a')! - time.now(), 4 * RATE_BASE_MS, 'successes in between do not reset the streak')

  // Thirty minutes after the last rate limit, with successes in between, the streak starts again.
  time.advance(4 * RATE_BASE_MS + 1000)
  health.markSuccess('a')
  time.advance(RATE_RESET_MS)
  health.markSuccess('a')
  health.markFailure('a', undefined, RATE)
  assert.equal(health.restingUntil('a')! - time.now(), RATE_BASE_MS)

  // Server failures are cleared by a success; a success that started before a rate limit leaves it.
  const other = new AccountHealth({ now: time.now })
  other.markFailure('b', undefined, SERVER)
  other.markFailure('b', undefined, SERVER)
  time.advance(1000)
  other.markSuccess('b')
  assert.equal(other.failureCount('b'), 0, 'server failures are cleared by a success')
  const startedBefore = time.now()
  time.advance(1000)
  other.markFailure('b', undefined, RATE)
  time.advance(1000)
  other.markSuccess('b', undefined, startedBefore)
  assert.equal(other.isSoftResting('b'), true, 'a rate limit newer than the success keeps its rest')
})

test('hard rests persist across restarts; expired ones are dropped on load', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'account-health-'))
  const file = path.join(directory, 'nested', 'account-health.json')
  try {
    const time = clock()
    const first = new AccountHealth({ now: time.now, persistPath: file })
    first.markFailure('a', undefined, classifyFailure({ status: 402, error: 'insufficient balance' }, time.now()))
    first.markFailure('b', 'm', classifyFailure({ status: 404, error: 'model not found' }, time.now()))
    first.markFailure('c', undefined, classifyFailure({ status: 401, error: 'Unauthorized' }, time.now()))
    first.markFailure('d', undefined, SERVER)
    assert.equal(existsSync(file), false, 'writes are debounced')
    await first.flush()
    const saved = JSON.parse(readFileSync(file, 'utf-8'))
    assert.equal(saved.entries.length, 3, 'soft failures are not persisted')

    time.advance(20 * 60_000) // auth (10 min) expired; credit (30 min) and model (1 h) still running
    const second = new AccountHealth({ now: time.now, persistPath: file })
    assert.equal(second.isHardResting('a'), true)
    assert.equal(second.isHardResting('b', 'M'), true)
    assert.equal(second.isHardResting('b', 'other'), false)
    assert.equal(second.isHardResting('c'), false)
    await second.flush()
    const cleaned = JSON.parse(readFileSync(file, 'utf-8'))
    assert.deepEqual(cleaned.entries.map((entry: { accountId: string }) => entry.accountId).sort(), ['a', 'b'])

    // The debounce writes by itself, about a second later.
    second.markSuccess('a')
    await new Promise(resolve => setTimeout(resolve, 1300))
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf-8')).entries.map((entry: { accountId: string }) => entry.accountId), ['b'])

    writeFileSync(file, '{ not json')
    const third = new AccountHealth({ now: time.now, persistPath: file })
    assert.equal(third.isHardResting('b', 'm'), false, 'an unreadable file starts empty')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a success clears only rests recorded before it started; concurrent failures stay (also on disk)', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'account-health-'))
  const file = path.join(directory, 'account-health.json')
  try {
    const time = clock()
    const health = new AccountHealth({ now: time.now, persistPath: file })
    const credit = classifyFailure({ status: 402, error: 'insufficient balance' }, time.now())
    health.markFailure('old', undefined, credit)
    health.markFailure('soft', undefined, SERVER)
    time.advance(1000)
    const startedAt = time.now() // request 1 starts on 'a', 'old' and 'soft'
    time.advance(1000)
    // Request 2, started later on the same account, fails with a 402 while request 1 is still running.
    health.markFailure('a', 'm', credit)
    health.markFailure('a', undefined, RATE)
    time.advance(1000)
    health.markSuccess('a', 'm', startedAt) // request 1 ends well
    assert.equal(health.isHardResting('a', 'm'), true, 'the newer balance rest stays')
    assert.equal(health.isSoftResting('a'), true, 'the newer rate limit stays')
    health.markSuccess('old', undefined, startedAt)
    assert.equal(health.isHardResting('old'), false, 'a rest set before the request started is cleared')
    health.markSuccess('soft', undefined, startedAt)
    assert.equal(health.failureCount('soft'), 0)
    await health.flush()
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf-8')).entries.map((entry: { accountId: string }) => entry.accountId), ['a'])

    // A repeated failure that does not extend the rest still dates it: an older success keeps it.
    const second = time.now()
    time.advance(1000)
    health.markFailure('a', 'm', { ...credit, restMs: 1000 })
    health.markSuccess('a', 'm', second)
    assert.equal(health.isHardResting('a', 'm'), true)
    // Rests loaded from disk predate every request of this run.
    const restarted = new AccountHealth({ now: time.now, persistPath: file })
    restarted.markSuccess('a', 'm', time.now())
    assert.equal(restarted.isHardResting('a', 'm'), false)
    // Without startedAt, every matching rest is cleared as before.
    health.markSuccess('a', 'm')
    assert.equal(health.isHardResting('a', 'm'), false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
