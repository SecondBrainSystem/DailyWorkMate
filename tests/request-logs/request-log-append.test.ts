import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { RequestLogEntry } from '../../src/main/store/types.ts'
import type { RequestLogConfig } from '../../src/main/requestLogs/types.ts'
import { RequestLogManager } from '../../src/main/requestLogs/manager.ts'
import { sanitizeRequestLogEntry } from '../../src/main/requestLogs/sanitizer.ts'

const config = (overrides: Partial<RequestLogConfig> = {}): RequestLogConfig => ({
  enabled: true, maxEntries: 100, includeBodies: true, maxBodyChars: 50, redactSensitiveData: true, ...overrides,
})
const input = (model: string): Omit<RequestLogEntry, 'id'> => ({
  timestamp: Date.now(), status: 'success', statusCode: 200, method: 'POST', url: '/v1/chat/completions', model,
  responseStatus: 200, latency: 1, isStream: true, requestBody: JSON.stringify({ prompt: 'x'.repeat(200) }),
})
const setup = async (t: { after: (fn: () => void) => void }, overrides?: Partial<RequestLogConfig>) => {
  const root = mkdtempSync(join(tmpdir(), 'request-log-append-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const open = async () => { const manager = new RequestLogManager({ storageDir: root, config: config(overrides) }); await manager.initialize(); return manager }
  return { file: join(root, 'request-logs.ndjson'), open }
}
const lines = (file: string) => readFileSync(file, 'utf-8').split('\n').filter(Boolean)

test('a stream update is appended instead of rewriting every saved request', async (t) => {
  const { file, open } = await setup(t)
  const manager = await open()
  const first = manager.addRequestLog(input('a'))
  manager.addRequestLog(input('b'))
  manager.flushSync()
  assert.equal(lines(file).length, 2)
  const before = readFileSync(file, 'utf-8')
  manager.updateRequestLog(first.id, { status: 'error', responseBody: 'done' })
  manager.flushSync()
  const after = readFileSync(file, 'utf-8')
  assert.ok(after.startsWith(before), 'earlier lines are untouched')
  assert.equal(lines(file).length, 3)
  const reopened = await open()
  assert.deepEqual(reopened.getRequestLogs().map(entry => [entry.model, entry.status]), [['b', 'success'], ['a', 'error']], 'the update wins on load, in its original place')
})

test('loading an unchanged file never rewrites it, even with truncated bodies', async (t) => {
  const { file, open } = await setup(t)
  const manager = await open()
  const entry = manager.addRequestLog(input('a'))
  manager.flushSync()
  assert.match(readFileSync(file, 'utf-8'), /\[truncated \d+ chars\]/)
  // A superseded line is kept until compaction; a rewrite at startup would drop it.
  appendFileSync(file, JSON.stringify({ ...entry, model: 'old' }) + '\n')
  appendFileSync(file, JSON.stringify(entry) + '\n')
  const before = readFileSync(file, 'utf-8')
  const reopened = await open()
  reopened.flushSync()
  assert.equal(readFileSync(file, 'utf-8'), before)
  assert.equal(reopened.getRequestLogs()[0].requestBody, entry.requestBody, 'the truncation marker is not stacked again')
})

test('clearing, a lower limit and stricter redaction rewrite the file at once', async (t) => {
  const { file, open } = await setup(t)
  const manager = await open()
  for (const model of ['a', 'b', 'c']) manager.addRequestLog(input(model))
  manager.flushSync()
  manager.setConfig(config({ maxEntries: 1 }))
  manager.flushSync()
  assert.deepEqual(lines(file).map(text => JSON.parse(text).model), ['c'], 'entries over the new limit leave the disk')
  manager.setConfig(config({ maxEntries: 1 }))
  const unchanged = readFileSync(file, 'utf-8')
  manager.flushSync()
  assert.equal(readFileSync(file, 'utf-8'), unchanged, 'saving the same limit writes nothing')
  // Bodies kept with a larger limit are cut to the current one on the next start.
  appendFileSync(file, JSON.stringify({ ...JSON.parse(lines(file)[0]), id: 'long', requestBody: 'y'.repeat(500) }) + '\n')
  const scrubbed = await open()
  scrubbed.flushSync()
  assert.ok(!readFileSync(file, 'utf-8').includes('y'.repeat(100)))
  scrubbed.clearRequestLogs()
  scrubbed.flushSync()
  assert.equal(readFileSync(file, 'utf-8'), '')
})

test('sanitizing a sanitized entry changes nothing', () => {
  const settings = config({ maxBodyChars: 20 })
  const once = sanitizeRequestLogEntry({ ...input('a'), userInput: 'u'.repeat(800), responsePreview: 'p'.repeat(1500) }, settings)
  assert.deepEqual(sanitizeRequestLogEntry(once, settings), once)
})
