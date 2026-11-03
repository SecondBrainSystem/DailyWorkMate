import test from 'node:test'
import assert from 'node:assert/strict'
import { safeEqual } from '../../src/main/lib/safeEqual.ts'
import { authorizeApiKey } from '../../src/main/proxy/apiKeyAuth.ts'

test('safeEqual matches identical strings, including unicode', () => {
  assert.equal(safeEqual('sk-abc123', 'sk-abc123'), true)
  assert.equal(safeEqual('密钥-ключ-🔑', '密钥-ключ-🔑'), true)
})

test('safeEqual rejects different strings of the same length', () => {
  assert.equal(safeEqual('sk-abc123', 'sk-abc124'), false)
  assert.equal(safeEqual('SK-ABC123', 'sk-abc123'), false)
})

test('safeEqual rejects strings of different lengths without throwing', () => {
  assert.equal(safeEqual('sk-abc', 'sk-abc123'), false)
  assert.equal(safeEqual('sk-abc123', 'sk-abc'), false)
  assert.equal(safeEqual('sk-abc123', 'sk-abc123 '), false)
})

test('safeEqual handles empty strings', () => {
  assert.equal(safeEqual('', ''), true)
  assert.equal(safeEqual('', 'sk-abc123'), false)
  assert.equal(safeEqual('sk-abc123', ''), false)
})

test('safeEqual returns false for non-string input', () => {
  const values: unknown[] = [undefined, null, 123, {}, ['a'], Buffer.from('a')]
  for (const value of values) {
    assert.equal(safeEqual(value as string, 'a'), false)
    assert.equal(safeEqual('a', value as string), false)
  }
  assert.equal(safeEqual(undefined as unknown as string, undefined as unknown as string), false)
  assert.equal(safeEqual(null as unknown as string, null as unknown as string), false)
})

test('authorizeApiKey still picks the first enabled matching key', () => {
  const apiKeys = [
    { id: 'disabled', key: 'sk-same', enabled: false },
    { id: 'empty', key: '', enabled: true },
    { id: 'first', key: 'sk-same', enabled: true },
    { id: 'second', key: 'sk-same', enabled: true },
  ]
  assert.deepEqual(authorizeApiKey({ enableApiKey: true, apiKeys, providedKey: 'sk-same', localAddress: '127.0.0.1', remoteAddress: '127.0.0.1' }), { ok: true, keyId: 'first' })
  assert.equal(authorizeApiKey({ enableApiKey: true, apiKeys, providedKey: 'sk-sam', localAddress: '127.0.0.1', remoteAddress: '127.0.0.1' }).ok, false)
  assert.equal(authorizeApiKey({ enableApiKey: true, apiKeys, providedKey: '', localAddress: '127.0.0.1', remoteAddress: '127.0.0.1' }).ok, false)
})
