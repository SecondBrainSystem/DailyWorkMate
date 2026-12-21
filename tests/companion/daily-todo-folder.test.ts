import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createDailyTodoFolder } from '../../src/main/companion/dailyTodo.ts'
import { DAILY_TODO_FOLDER, LEGACY_DAILY_TODO_FOLDER, isDailyTodoName } from '../../src/shared/todoMarkdown.ts'

const scratch = async () => realpath(await mkdtemp(path.join(path.resolve('tmp'), 'dtf-')))
const day = new Date(2026, 10, 4, 9, 30)

test('the created folder name is one the Daily Todo discovery recognises', () => {
  assert.equal(DAILY_TODO_FOLDER, 'DailyNote')
  assert.equal(isDailyTodoName(DAILY_TODO_FOLDER), true)
  assert.equal(isDailyTodoName(LEGACY_DAILY_TODO_FOLDER), true, 'folders made by earlier versions are still found')
  assert.equal(isDailyTodoName('dailyto'), false, 'a half word would never be discovered')
})

test('creates DailyNote inside the chosen folder with an empty note for today', async () => {
  const parent = await scratch()
  const folder = await createDailyTodoFolder(parent, day)
  assert.equal(folder, path.join(parent, DAILY_TODO_FOLDER))
  assert.deepEqual(await readdir(folder), ['todo-2026-11-04.md'])
  assert.equal(await readFile(path.join(folder, 'todo-2026-11-04.md'), 'utf8'), '# 2026-11-04\n\n')
})

test('a chosen folder that already is a Daily Todo folder is used as it is, and its notes are kept', async () => {
  const parent = await scratch()
  const existing = path.join(parent, 'Daily Notes')
  await mkdir(existing)
  await writeFile(path.join(existing, 'plan.md'), '- [ ] keep me\n')
  assert.equal(await createDailyTodoFolder(existing, day), existing)
  assert.deepEqual(await readdir(existing), ['plan.md'], 'no extra note when one exists')
  assert.equal(await readFile(path.join(existing, 'plan.md'), 'utf8'), '- [ ] keep me\n')
})

test('running it twice keeps the first note and creates nothing new', async () => {
  const parent = await scratch()
  const folder = await createDailyTodoFolder(parent, day)
  await writeFile(path.join(folder, 'todo-2026-11-04.md'), '- [x] edited\n')
  assert.equal(await createDailyTodoFolder(parent, new Date(2026, 10, 5)), folder)
  assert.deepEqual(await readdir(folder), ['todo-2026-11-04.md'])
  assert.equal(await readFile(path.join(folder, 'todo-2026-11-04.md'), 'utf8'), '- [x] edited\n')
})

test('a DailyTodo folder made by an earlier version is used again instead of a second folder', async () => {
  const parent = await scratch()
  const earlier = path.join(parent, LEGACY_DAILY_TODO_FOLDER)
  await mkdir(earlier)
  await writeFile(path.join(earlier, 'todo-2026-10-01.md'), '- [ ] carried over\n')
  assert.equal(await createDailyTodoFolder(parent, day), earlier)
  assert.deepEqual(await readdir(parent), [LEGACY_DAILY_TODO_FOLDER])
  assert.deepEqual(await readdir(earlier), ['todo-2026-10-01.md'])
})

test('a missing location or a file is refused', async () => {
  const parent = await scratch()
  await writeFile(path.join(parent, 'file.txt'), 'x')
  await assert.rejects(createDailyTodoFolder(path.join(parent, 'missing'), day))
  await assert.rejects(createDailyTodoFolder(path.join(parent, 'file.txt'), day), /Choose a folder|选择一个文件夹/)
  await assert.rejects(createDailyTodoFolder('', day), /Invalid Daily Todo location/)
})
