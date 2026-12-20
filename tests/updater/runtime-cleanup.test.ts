import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { OpenCodeRuntimeUpdates, managedRuntimeExecutable, rollbackManagedRuntime, runtimeAssetName } from '../../src/main/companion/runtimeUpdates.ts'

const payload = Buffer.from('a trusted archive for runtime cleanup tests')
function io(version: string) {
  const name = runtimeAssetName()
  return {
    release: async () => ({ manifest: { version, channel: 'latest', name: 'cli', distribution: 'npm', active: true, metadata: { package: '@opencode/cli' } },
      package: { name: '@opencode/' + name, version, os: [process.platform], cpu: [process.arch], dist: {
        tarball: `https://registry.npmjs.org/@opencode/${name}/-/${name}-${version}.tgz`,
        integrity: 'sha512-' + createHash('sha512').update(payload).digest('base64') } } }),
    download: async (_release: unknown, archive: string) => { await writeFile(archive, payload) },
    extract: async (_archive: string, directory: string, executable: string) => { await writeFile(path.join(directory, executable), version) },
    probe: async () => version, now: () => 1_800_000_000_000,
  }
}

test('updates keep the active and the previous runtime, remove older ones and leave other systems alone', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dailyworkmate-runtimes-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = path.join(home, 'runtime', 'managed-opencode-v2')
  const foreign = 'v2.0.1-otheros-x64-00000000-0000-0000-0000-000000000000'
  await mkdir(path.join(root, foreign), { recursive: true })
  await mkdir(path.join(root, 'notes'))
  const install = async (version: string) => {
    const status = await new OpenCodeRuntimeUpdates({ home }, io(version)).install()
    assert.equal(status.error, '')
    assert.equal(status.currentVersion, version)
  }
  const versions = async () => (await readdir(root)).filter(name => name.startsWith('v') && name !== foreign).map(name => name.split('-')[0]).sort()

  await install('2.0.24')
  await install('2.0.25')
  assert.deepEqual(await versions(), ['v2.0.24', 'v2.0.25'])
  await install('2.0.26')
  assert.deepEqual(await versions(), ['v2.0.25', 'v2.0.26'])
  assert.deepEqual((await readdir(root)).filter(name => name === foreign || name === 'notes').sort(), ['notes', foreign])

  // The kept previous runtime is exactly what a failed start falls back to.
  await rollbackManagedRuntime(home)
  assert.equal(await readFile(managedRuntimeExecutable(home)!, 'utf8'), '2.0.25')
})
