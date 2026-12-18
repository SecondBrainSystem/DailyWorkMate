import test from 'node:test'
import assert from 'node:assert/strict'
import { loadMain } from './load-main.mjs'

test('requests that start together share one loaded module, and a failed load is retried', async () => {
  const app = { isPackaged: false, getAppPath: () => 'missing-folder' }
  const { getDeepSeekHash } = await loadMain('src/main/lib/challenge.ts', { electron: { app } })
  const failed = await Promise.allSettled([getDeepSeekHash(), getDeepSeekHash()])
  assert.deepEqual(failed.map(result => result.status), ['rejected', 'rejected'])

  app.getAppPath = () => process.cwd()
  const solve = async () => (await getDeepSeekHash()).calculateHash('DeepSeekHashV1', 'a'.repeat(64), 'salt', 10, 1)
  // Before, the second request received an instance whose module was still loading.
  assert.deepEqual(await Promise.all([solve(), solve()]), [undefined, undefined])
  assert.equal(await getDeepSeekHash(), await getDeepSeekHash())
})
