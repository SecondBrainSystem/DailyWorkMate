import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isPlaintextStore } from '../../src/main/store/storeFormat.ts'

/** The layout electron-store writes when it encrypts: 16 random bytes, a colon, the ciphertext. */
const encrypted = (start: number[]) => Buffer.concat([Buffer.from(start), randomBytes(16 - start.length), Buffer.from(':'), randomBytes(4096)])

test('a legacy plaintext store is recognized by its content', () => {
  for (const text of ['{}', '{"providers":[],"accounts":[]}', '  \n\t{"config":{"language":"zh-CN"}}\n', '\uFEFF{"a":1}']) assert.equal(isPlaintextStore(Buffer.from(text)), true, JSON.stringify(text))
})

test('an encrypted store is never taken for plaintext, whatever its random first bytes are', () => {
  // The case that kept the application from starting: the random bytes begin with "{", or with whitespace and "{".
  for (const start of [[0x7b], [0x20, 0x7b], [0x0a, 0x09, 0x7b], [0x7b, 0x7d], [0x7b, 0x22]]) {
    for (let round = 0; round < 2000; round++) assert.equal(isPlaintextStore(encrypted(start)), false)
  }
  for (let round = 0; round < 2000; round++) assert.equal(isPlaintextStore(encrypted([])), false)
})

test('text that is not a JSON object is not a plaintext store', () => {
  for (const text of ['', '[]', '[{"a":1}]', '42', 'null', '"{}"', '{"providers":[', '{not json}']) assert.equal(isPlaintextStore(Buffer.from(text)), false, JSON.stringify(text))
})

test('the store decides its key with that check, and the minute timer writes only a change', () => {
  const source = readFileSync(new URL('../../src/main/store/store.ts', import.meta.url), 'utf8')
  assert.match(source, /existsSync\(file\) && isPlaintextStore\(readFileSync\(file\)\)\) return undefined/)
  assert.doesNotMatch(source, /trimStart\(\)\.startsWith\('\{'\)/)
  assert.match(source, /if \(removedCount > 0\) this\.store!\.set\('sessions', remainingSessions\)/)
})
