const test = require('node:test')
const assert = require('node:assert/strict')
const { fork } = require('node:child_process')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')
const packageCompanion = require('../../scripts/package-companion.cjs')

const arches = ['ia32', 'x64', 'armv7l', 'arm64', 'universal']
function packageFor(t, platform, arch) {
  const appOutDir = fs.mkdtempSync(path.join(tmpdir(), 'dailyworkmate-package-'))
  t.after(() => fs.rmSync(appOutDir, { recursive: true, force: true }))
  t.mock.method(console, 'warn', () => {})
  const resources = platform === 'darwin' ? path.join(appOutDir, 'DailyWorkMate.app', 'Contents', 'Resources') : path.join(appOutDir, 'resources')
  return { pty: path.join(resources, 'companion-terminal', 'node-pty'),
    run: () => packageCompanion({ electronPlatformName: platform, arch: arches.indexOf(arch), appOutDir, packager: { appInfo: { productFilename: 'DailyWorkMate' } } }) }
}

for (const arch of ['arm64', 'x64']) test(`macOS ${arch} packages make node-pty's spawn helper executable`, async t => {
  // Windows has no executable bit, so the request itself is checked here. Copying sets the published mode first.
  const chmod = t.mock.method(fs, 'chmodSync', () => {})
  const { pty, run } = packageFor(t, 'darwin', arch)
  await run()
  const helper = path.join(pty, 'prebuilds', 'darwin-' + arch, 'spawn-helper')
  assert.equal(fs.existsSync(helper), true)
  assert.equal(chmod.mock.calls.map(call => call.arguments).filter(([file]) => file === helper).at(-1)?.[1], 0o755)
})

test('packaging stops when node-pty was not built for the target, instead of shipping another architecture', async t => {
  // Linux has no prebuild, and build/Release only ever fits the computer that compiled it.
  const other = process.arch === 'arm64' ? 'x64' : 'arm64'
  await assert.rejects(packageFor(t, 'linux', other).run(), new RegExp('Build node-pty for linux-' + other))
  await assert.rejects(packageFor(t, 'win32', 'ia32').run(), /Build node-pty for win32-ia32/)
})

test('Windows packages still contain the prebuilt terminal binding', async t => {
  const { pty, run } = packageFor(t, 'win32', 'x64')
  await run()
  for (const file of ['conpty.node', 'pty.node', 'conpty/conpty.dll']) assert.equal(fs.existsSync(path.join(pty, 'prebuilds/win32-x64', file)), true, file)
})

test('each release job builds exactly its own architecture', () => {
  const { build } = JSON.parse(fs.readFileSync('package.json', 'utf8'))
  // An "arch" list here is added to the one on the command line, so two jobs would build and upload the same file.
  for (const system of ['mac', 'linux']) assert.equal(build[system].target.some(target => target.arch), false, system)
  const { normalizeOptions } = require('electron-builder/out/builder')
  const { Platform } = require('electron-builder')
  const { computeArchToTargetNamesMap } = require('app-builder-lib/out/targets/targetFactory')
  const built = (platform, options) => Object.fromEntries([...computeArchToTargetNamesMap(normalizeOptions(options).targets.get(platform), { platformSpecificBuildOptions: build[platform.buildConfigurationKey], defaultTarget: [] }, platform)]
    .map(([arch, targets]) => [arches[arch], [...targets].sort()]))
  assert.deepEqual(built(Platform.MAC, { mac: [], x64: true }), { x64: ['dmg'] })
  assert.deepEqual(built(Platform.MAC, { mac: [], arm64: true }), { arm64: ['dmg'] })
  assert.deepEqual(built(Platform.LINUX, { linux: ['AppImage', 'deb', 'tar.gz'], x64: true }), { x64: ['AppImage', 'deb', 'tar.gz'] })
  assert.deepEqual(built(Platform.LINUX, { linux: ['AppImage'], arm64: true }), { arm64: ['AppImage'] })
  const workflow = fs.readFileSync('.github/workflows/release.yml', 'utf8').replace(/\r/g, '')
  assert.match(workflow, /- os: ubuntu-24\.04-arm\n\s+arch: arm64\n\s+targets: AppImage\n/)
})

test('a source run on macOS makes the spawn helper executable before the first terminal starts', async t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'dailyworkmate-pty-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const module = path.join(root, 'node-pty'), helper = path.join(module, 'prebuilds', 'darwin-' + process.arch, 'spawn-helper')
  fs.mkdirSync(path.join(module, 'lib'), { recursive: true }); fs.mkdirSync(path.dirname(helper), { recursive: true })
  fs.writeFileSync(helper, '')
  fs.writeFileSync(path.join(module, 'package.json'), JSON.stringify({ name: 'node-pty', main: './lib/index.js' }))
  fs.writeFileSync(path.join(module, 'lib/index.js'), "exports.spawn = () => { process.send({ order: 'spawn' }); return { pid: 1, onData() {}, onExit() {}, kill() {} } }")
  // The helper process believes it runs on macOS and reports the permission change it asks for.
  const preload = path.join(root, 'macos.cjs')
  fs.writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'darwin' }); require('node:fs').chmodSync = (file, mode) => process.send({ order: 'chmod', file, mode })")
  const child = fork(path.resolve('scripts/companion-pty-host.cjs'), [], { execArgv: ['--require', preload], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  t.after(() => child.kill())
  const messages = []
  await new Promise((resolve, reject) => {
    child.on('message', message => { messages.push(message); if (message.type === 'ready') resolve(); if (message.type === 'data') reject(new Error(message.data)) })
    child.once('error', reject); child.once('exit', code => reject(new Error('exited with ' + code)))
    child.send({ type: 'open', module, file: 'zsh', args: [], options: {} })
  })
  assert.deepEqual(messages.filter(message => message.order).map(message => message.order), ['chmod', 'spawn'])
  assert.deepEqual([fs.realpathSync(messages[0].file), messages[0].mode], [fs.realpathSync(helper), 0o755])
})
