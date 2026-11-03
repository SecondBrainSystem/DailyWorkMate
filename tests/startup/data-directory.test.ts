import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { dataDirectory, isolatedProfile } from '../../src/main/dataDirectory.ts'

test('debug_demo isolated profiles move the data directory; otherwise ~/.dailyworkmate is used', t => {
  const previous = process.env.DAILYWORKMATE_DATA_DIR
  t.after(() => { if (previous === undefined) delete process.env.DAILYWORKMATE_DATA_DIR; else process.env.DAILYWORKMATE_DATA_DIR = previous })
  delete process.env.DAILYWORKMATE_DATA_DIR
  assert.equal(dataDirectory(), path.join(os.homedir(), '.dailyworkmate'))
  assert.equal(isolatedProfile(), false)
  const demo = path.join(os.tmpdir(), 'dailyworkmate-demo', 'profile')
  process.env.DAILYWORKMATE_DATA_DIR = demo
  assert.equal(dataDirectory(), demo)
  assert.equal(isolatedProfile(), true)
  process.env.DAILYWORKMATE_DATA_DIR = 'relative\\path'
  assert.equal(dataDirectory(), path.join(os.homedir(), '.dailyworkmate'), 'a relative override is ignored')
})
