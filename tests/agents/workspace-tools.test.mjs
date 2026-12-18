import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { globMatcher, privateFile, workspaceTools } from '../../src/main/agents/workspaceTools.ts'
import { Repository } from '../../src/main/agents/repository.ts'

const signal = () => new AbortController().signal
const temporary = async t => { const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'dwm-agents-'))); t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })); return folder }
const caller = tools => (name, args = {}) => { const tool = tools.find(item => item.name === name); assert.ok(tool, name); return tool.run(args, signal()) }

test('globs match names without a slash anywhere and respect folders otherwise', () => {
  assert.ok(globMatcher('*.ts')('src/deep/a.ts')); assert.ok(!globMatcher('*.ts')('a.tsx'))
  assert.ok(globMatcher('src/**/*.ts')('src/a.ts')); assert.ok(globMatcher('src/**/*.ts')('src/x/y/a.ts')); assert.ok(!globMatcher('src/*.ts')('src/x/a.ts'))
  assert.ok(globMatcher('**/*.{ts,tsx}')('a/b.tsx')); assert.ok(!globMatcher('a+b.ts')('aab.ts')); assert.ok(globMatcher('file?.md')('file1.md'))
})

test('keys and passwords are kept from agents', () => {
  for (const file of ['.env', 'app/.env.local', 'prod.env', 'server.pem', '.ssh/config', 'x/credentials.json', 'id_ed25519']) assert.ok(privateFile(file), file)
  for (const file of ['.env.example', 'environment.ts', 'src/keys.ts', 'readme.md']) assert.ok(!privateFile(file), file)
})

test('files stay inside the project, read-only projects cannot change and edits are exact', async t => {
  const root = await temporary(t), outside = await temporary(t), project = path.join(root, 'app')
  await mkdir(path.join(project, 'src'), { recursive: true }); await writeFile(path.join(project, 'src', 'a.txt'), 'one\r\ntwo\r\none\r\n'); await writeFile(path.join(project, '.env'), 'KEY=1'); await writeFile(path.join(outside, 'secret.txt'), 'x')
  let linked = true
  await symlink(outside, path.join(project, 'link'), process.platform === 'win32' ? 'junction' : 'dir').catch(() => { linked = false })
  const call = caller(workspaceTools([{ key: 'app', path: project, writable: true }]))
  assert.match(await call('list_files'), /^src\/$/m)
  assert.equal(await call('read_file', { path: 'src/a.txt', limit: 2 }), '1\tone\n2\ttwo\n(lines 1–2 of 4)')
  for (const target of ['../app2/x', path.join(outside, 'secret.txt'), ...(linked ? ['link/secret.txt'] : [])]) await assert.rejects(call('read_file', { path: target }), /outside/)
  if (linked) await assert.rejects(call('write_file', { path: 'link/new.txt', content: 'x' }), /outside/)
  await assert.rejects(call('read_file', { path: '.env' }), /credentials/); await assert.rejects(call('write_file', { path: '.env', content: '' }), /credentials/)
  await assert.rejects(call('edit_file', { path: 'src/a.txt', old_text: 'one', new_text: 'x' }), /2 times/)
  await assert.rejects(call('edit_file', { path: 'src/a.txt', old_text: 'three', new_text: 'x' }), /not found/)
  await call('edit_file', { path: 'src/a.txt', old_text: 'one\ntwo', new_text: '1\n2' })
  assert.equal(await readFile(path.join(project, 'src', 'a.txt'), 'utf8'), '1\r\n2\r\none\r\n', 'line ends are kept')
  await call('write_file', { path: 'new/deep/b.ts', content: 'export const b = 1\n' })
  assert.match(await call('find_files', { pattern: '**/*.ts' }), /^new\/deep\/b\.ts$/m)
  assert.equal(await call('search_text', { pattern: 'const \\w' }), 'new/deep/b.ts:1: export const b = 1')
  await assert.rejects(call('search_text', { pattern: '(' }), /Invalid regular expression/)
  assert.equal(await call('search_text', { pattern: 'KEY' }), 'No matches')
  const reading = workspaceTools([{ key: 'app', path: project, writable: false }])
  assert.deepEqual(reading.map(tool => tool.name), ['list_files', 'find_files', 'search_text', 'read_file'])
  const both = caller(workspaceTools([{ key: 'app', path: project, writable: false }, { key: 'other', path: outside, writable: true }]))
  await assert.rejects(both('write_file', { project: 'app', path: 'x', content: '' }), /read only/); await assert.rejects(both('read_file', { path: 'x' }), /project/)
  assert.equal(await both('read_file', { project: 'other', path: 'secret.txt' }), '1\tx\n')
})

test('commands report output and exit codes, and are stopped at the time limit', async t => {
  const project = await temporary(t), tools = workspaceTools([{ key: 'app', path: project, writable: true }]), call = caller(tools)
  assert.equal(await call('run_command', { command: 'echo "héllo 终端"' }), 'héllo 终端\n[exit code 0]')
  assert.match(await call('run_command', { command: 'node -e "process.exit(3)"' }), /\[exit code 3\]/)
  const started = Date.now()
  assert.match(await call('run_command', { command: 'node -e "setTimeout(()=>{},30000)"', timeout_seconds: 1 }), /time limit/)
  assert.ok(Date.now() - started < 20000)
})

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@localhost', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@localhost' } })
test('snapshots see new files without touching the index; a working copy starts from the current files and applies back', async t => {
  const root = await temporary(t), managed = await temporary(t), top = path.join(root, 'repo'), project = path.join(top, 'packages', 'a')
  await mkdir(project, { recursive: true }); git(top, 'init', '-q'); git(top, 'config', 'core.autocrlf', 'false')
  await writeFile(path.join(project, 'a.txt'), 'one\ntwo\nthree\n'); await writeFile(path.join(top, '.gitignore'), 'ignored\n'); git(top, 'add', '-A'); git(top, 'commit', '-qm', 'first')
  await writeFile(path.join(project, 'a.txt'), 'one\ntwo\nthree\nuncommitted\n')
  const status = git(top, 'status', '--porcelain'), repository = new Repository({ key: 'a', path: project, writable: true })
  const before = await repository.snapshot()
  await writeFile(path.join(project, 'new.txt'), 'new\n'); await writeFile(path.join(project, 'ignored'), 'x')
  const after = await repository.snapshot()
  assert.deepEqual(await repository.changes(before, after), { files: 1, additions: 1, deletions: 0 }); assert.match(await repository.patch(before, after), /\+new/)
  await rm(path.join(project, 'new.txt')); await rm(path.join(project, 'ignored'))
  assert.equal(git(top, 'status', '--porcelain'), status, 'the user\'s index is untouched')

  const apart = path.join(top, 'ignored'); await mkdir(apart); await writeFile(path.join(apart, 'x.txt'), 'x')
  assert.equal(await new Repository({ key: 'b', path: apart, writable: true }).snapshot(), '', 'a folder the repository around it ignores counts as none'); await rm(apart, { recursive: true })

  const folder = path.join(managed, 'copy'), copy = await repository.createWorktree(folder, 'dwm/test-1')
  assert.equal(copy.project, path.join(folder, 'packages', 'a')); assert.match(await readFile(path.join(copy.project, 'a.txt'), 'utf8'), /uncommitted/)
  await writeFile(path.join(copy.project, 'a.txt'), 'ONE\ntwo\nthree\nuncommitted\n'); await writeFile(path.join(copy.project, 'b.txt'), 'b\n')
  const patch = await repository.patch(copy.base, await repository.snapshot(copy.project))
  await repository.apply(patch)
  assert.equal(await readFile(path.join(project, 'a.txt'), 'utf8'), 'ONE\ntwo\nthree\nuncommitted\n'); assert.equal(await readFile(path.join(project, 'b.txt'), 'utf8'), 'b\n')
  await assert.rejects(repository.apply(patch), undefined, 'a patch that no longer fits changes nothing')
  for (const target of [managed, root, top]) await assert.rejects(repository.removeWorktree(target, 'dwm/test-1', managed), /working copy/)
  assert.ok(existsSync(top))
  await repository.removeWorktree(folder, 'dwm/test-1', managed)
  assert.ok(!existsSync(folder)); assert.equal(git(top, 'branch', '--list', 'dwm/*'), '')
  assert.equal(await new Repository({ key: 'x', path: managed, writable: true }).snapshot(), '', 'a folder outside a repository has no snapshot')
})
