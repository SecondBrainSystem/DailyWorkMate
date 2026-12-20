import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// accounts.ts imports the Electron store, so the rule is read from the source and evaluated on its own.
const source = readFileSync(new URL('../../src/main/store/accounts.ts', import.meta.url), 'utf8')
const pattern = source.match(/export function isUnreachableCheck\(error: string \| undefined\): boolean \{\s*return (\/.*\/i)\.test\(error \|\| ''\)/)
assert.ok(pattern, 'isUnreachableCheck keeps its one-expression form')
const isUnreachableCheck = error => new Function('return ' + pattern[1])().test(error || '')

test('a check that never reached the provider does not count against the credentials', () => {
  for (const error of ['connect ECONNREFUSED 127.0.0.1:1234', 'getaddrinfo ENOTFOUND api.example.com', 'timeout of 15000ms exceeded', 'Request timed out', 'socket hang up',
    'fetch failed', 'Network Error', 'HTTP 502 from /v1/models', 'Request failed with status code 429', 'HTTP 503: overloaded']) assert.equal(isUnreachableCheck(error), true, error)
})

test('an answer about the credentials still marks the account', () => {
  for (const error of ['HTTP 401 from /v1/models: invalid api key', 'Token is invalid or expired', 'Authentication failed (HTTP 403)', 'Token cannot be empty', 'Provider not found',
    'Insufficient balance', 'model 5000 is not available', undefined, '']) assert.equal(isUnreachableCheck(error), false, String(error))
})

test('validation leaves the status alone after such a check, and a closed page stops the Claude Code chat turn', () => {
  assert.match(source, /\} else if \(provider\.upstreamKind === 'ollama' \|\| !isUnreachableCheck\(result\.error\)\) \{\s*this\.updateStatus\(id, 'error', result\.error\)/)
  const ipc = readFileSync(new URL('../../src/main/companion/ipc.ts', import.meta.url), 'utf8')
  const gone = ipc.slice(ipc.indexOf('const pageGone = () => {'), ipc.indexOf("window.webContents.on('render-process-gone', pageGone)"))
  assert.match(gone, /terminal\.close\(\)/); assert.match(gone, /claudeTerminal\.close\(\)/); assert.match(gone, /claudeAgent\.stop\(\)/)
  assert.match(ipc, /shouldCloseWorkTerminalsForNavigation\(isInPlace, isMainFrame\)\) pageGone\(\)/)
})
