import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createRequire } from 'node:module'
import { loadMain } from '../startup/load-main.mjs'

// The bundle requires the CommonJS build of axios; `import` would configure another copy of it.
const axios = createRequire(import.meta.url)('axios')
let status = 200, server, provider, account
const storeManager = {
  getAccountById: () => account, getProviderById: () => provider, addLog() {},
  updateAccount: (_id, updates) => { account = { ...account, ...updates }; return account },
}
const { AccountManager } = await loadMain('src/main/store/accounts.ts', {
  electron: { app: { getLocale: () => 'en', isPackaged: false }, safeStorage: {}, BrowserWindow: class {} }, './store': { storeManager },
})
before(async () => {
  server = http.createServer((_request, response) => { response.statusCode = status; response.end('{}') })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
})
after(() => server.close())
const custom = () => ({ id: 'p', name: 'P', type: 'custom', authType: 'token', headers: {}, apiEndpoint: 'http://127.0.0.1:' + server.address().port })
const check = async () => { account = { id: 'a', providerId: 'p', status: 'active', credentials: { token: 't' } }; return AccountManager.validate('a') }

test('only an answer about the credentials changes an account; outages and rate limits keep it in use', async () => {
  provider = custom()
  for (const code of [500, 503, 429, 408]) {
    status = code
    const result = await check()
    assert.deepEqual([result.valid, result.inconclusive, account.status, account.lastValidatedAt], [false, true, 'active', undefined], String(code))
  }
  for (const code of [401, 403]) {
    status = code
    assert.equal((await check()).inconclusive, undefined)
    assert.equal(account.status, 'error', String(code))
  }
  status = 200
  assert.equal((await check()).valid, true)
  assert.equal(account.status, 'active')
})

test('a computer without a connection does not take accounts out of the rotation', async t => {
  provider = { ...custom(), apiEndpoint: 'http://127.0.0.1:1' }
  assert.equal((await check()).inconclusive, true)
  assert.equal(account.status, 'active')

  // Built-in providers are checked by providers/checker.ts, which returns only the error's text.
  const adapter = axios.defaults.adapter
  let answered = 0
  t.after(() => { axios.defaults.adapter = adapter })
  provider = { ...custom(), id: 'deepseek', type: 'builtin' }
  for (const [message, code] of [['getaddrinfo ENOTFOUND chat.deepseek.com', 'ENOTFOUND'], ['timeout of 15000ms exceeded', 'ECONNABORTED'], ['', 'ETIMEDOUT']]) {
    axios.defaults.adapter = async config => { answered++; throw new axios.AxiosError(message, code, config) }
    assert.equal((await check()).inconclusive, true, message)
    assert.equal(account.status, 'active')
  }
  assert.equal(answered, 3, 'the checks must use these answers, never the network')
  axios.defaults.adapter = async config => ({ status: 200, data: { code: 40003, msg: 'invalid token' }, headers: {}, config, statusText: 'OK' })
  assert.equal((await check()).inconclusive, undefined)
  assert.equal(account.status, 'error')
})

test('an unreachable Ollama node is still marked, because reachability is what its check answers', async () => {
  provider = { ...custom(), upstreamKind: 'ollama', apiEndpoint: 'http://127.0.0.1:1' }
  assert.equal((await check()).inconclusive, undefined)
  assert.equal(account.status, 'error')
})
