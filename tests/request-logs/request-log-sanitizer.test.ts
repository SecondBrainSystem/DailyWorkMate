import test from 'node:test'
import assert from 'node:assert/strict'

import type { RequestLogEntry } from '../../src/main/store/types.ts'
import type { RequestLogConfig } from '../../src/main/requestLogs/types.ts'
import {
  sanitizeRequestLogEntry,
  sanitizeRequestLogUpdates,
  trimRequestLogsToMaxEntries,
} from '../../src/main/requestLogs/sanitizer.ts'

function createEntry(overrides: Partial<RequestLogEntry> = {}): Omit<RequestLogEntry, 'id'> {
  return {
    timestamp: 1_746_000_000_000,
    status: 'success',
    statusCode: 200,
    method: 'POST',
    url: '/v1/chat/completions',
    model: 'gpt-test',
    responseStatus: 200,
    latency: 123,
    isStream: false,
    requestBody: JSON.stringify({
      authorization: 'Bearer secret-token',
      nested: { api_key: 'super-secret' },
    }),
    responseBody: 'x'.repeat(128),
    responsePreview: 'y'.repeat(64),
    userInput: 'z'.repeat(600),
    errorMessage: 'e'.repeat(80),
    errorStack: 'very long stack trace',
    ...overrides,
  }
}

function createConfig(overrides: Partial<RequestLogConfig> = {}): RequestLogConfig {
  return {
    enabled: true,
    maxEntries: 2,
    includeBodies: true,
    maxBodyChars: 32,
    redactSensitiveData: true,
    ...overrides,
  }
}

test('sanitizeRequestLogEntry redacts and truncates persisted fields', () => {
  const sanitized = sanitizeRequestLogEntry(createEntry(), createConfig())

  assert.equal(sanitized.errorStack, 'very long stack trace')
  assert.ok(sanitized.userInput?.includes('[truncated'))
  assert.ok(sanitized.requestBody?.includes('[REDACTED]'))
  assert.ok(sanitized.requestBody?.includes('[truncated'))
  assert.ok(sanitized.responseBody?.includes('[truncated'))
})

test('sanitizeRequestLogEntry drops request and response bodies when disabled', () => {
  const sanitized = sanitizeRequestLogEntry(
    createEntry(),
    createConfig({ includeBodies: false }),
  )

  assert.equal(sanitized.requestBody, undefined)
  assert.equal(sanitized.responseBody, undefined)
  assert.equal(sanitized.errorStack, 'very long stack trace')
})

test('sanitizeRequestLogUpdates applies the same persistence rules to updates', () => {
  const sanitized = sanitizeRequestLogUpdates(
    {
      requestBody: JSON.stringify({ token: 'secret-token' }),
      responseBody: 'x'.repeat(128),
      errorStack: 'stack',
    },
    createConfig(),
  )

  assert.equal(sanitized.errorStack, 'stack')
  assert.ok(sanitized.requestBody?.includes('[REDACTED]'))
  assert.ok(sanitized.responseBody?.includes('[truncated'))
})

test('trimRequestLogsToMaxEntries keeps the newest entries only', () => {
  const trimmed = trimRequestLogsToMaxEntries(
    [
      { id: '1', ...createEntry({ timestamp: 1 }) },
      { id: '2', ...createEntry({ timestamp: 2 }) },
      { id: '3', ...createEntry({ timestamp: 3 }) },
    ],
    createConfig({ maxEntries: 2 }),
  )

  assert.deepEqual(
    trimmed.map((entry) => entry.id),
    ['2', '3'],
  )
})

test('redaction covers error stacks and previews even when bodies are disabled', () => {
  const source = createEntry({
    userInput: 'Authorization: Bearer user-secret',
    errorStack: 'Upstream rejected Bearer stack-secret',
    errorMessage: 'api_key=error-secret',
    responsePreview: 'refresh_token=preview-secret',
  })
  const output = sanitizeRequestLogEntry(source, createConfig({ includeBodies: false }))
  for (const secret of ['user-secret', 'stack-secret', 'error-secret', 'preview-secret']) {
    assert.ok(!JSON.stringify(output).includes(secret))
  }
  assert.ok(source.userInput.includes('user-secret'))
})

test('attempts are bounded, redacted and only well-formed ones are kept', () => {
  const attempts = [
    { model: 'm', success: false, status: 401, failureKind: 'auth', error: 'Bearer sk-live-abcdef rejected ' + 'x'.repeat(900), durationMs: 12.6, accountId: 'a' },
    { model: '', success: true, durationMs: 1 },
    { model: 'm', success: 'yes', durationMs: 1 },
    'not an attempt',
    ...Array.from({ length: 30 }, () => ({ model: 'm', success: true, status: 200, durationMs: 3 })),
  ] as unknown as RequestLogEntry['attempts']
  const sanitized = sanitizeRequestLogEntry({ ...createEntry(), requestId: 'r'.repeat(300), attempts }, createConfig())
  assert.equal(sanitized.requestId?.length, 128)
  assert.equal(sanitized.attempts?.length, 17, 'malformed entries dropped, at most 20 inspected')
  const [first] = sanitized.attempts!
  assert.doesNotMatch(first.error!, /sk-live/)
  assert.match(first.error!, /truncated/)
  assert.equal(first.durationMs, 13)
  assert.equal(first.accountId, 'a')
  assert.equal(sanitizeRequestLogEntry(createEntry(), createConfig()).attempts, undefined)
  assert.deepEqual(Object.keys(sanitizeRequestLogUpdates({ status: 'error' }, createConfig())), ['status'], 'updates do not add attempts')
})
