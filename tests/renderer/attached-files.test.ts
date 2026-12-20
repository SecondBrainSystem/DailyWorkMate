import test from 'node:test'
import assert from 'node:assert/strict'
import { attachedFileBlock, showAttachedFiles, splitAttachedFiles } from '../../src/renderer/src/lib/attachedFiles.ts'

const message = 'Summarize these' + attachedFileBlock({ name: 'notes.txt', content: 'line one\nline two' }) + attachedFileBlock({ name: 'a "quoted" > name.md', content: '' })

test('a sent message shows each attached file by its plain name, without its content', () => {
  assert.equal(showAttachedFiles(message), 'Summarize these\n📎 notes.txt\n📎 a "quoted" > name.md')
  assert.equal(showAttachedFiles('No files here'), 'No files here')
})

test('a sent message splits back into the typed text and its files', () => {
  assert.deepEqual(splitAttachedFiles(message), {
    text: 'Summarize these',
    files: [{ name: 'notes.txt', content: 'line one\nline two' }, { name: 'a "quoted" > name.md', content: '' }],
  })
})

test('a file block at the very start and the format of older messages are recognised', () => {
  const leading = attachedFileBlock({ name: 'only.txt', content: 'x' }).slice(2)
  assert.equal(showAttachedFiles(leading), '📎 only.txt')
  assert.deepEqual(splitAttachedFiles(leading), { text: '', files: [{ name: 'only.txt', content: 'x' }] })
  // Messages saved before this helper existed used the same block, built inline in the Companion page.
  const older = 'Read' + '\n\n<attached-file name=' + JSON.stringify('old.txt') + '>\n' + 'ATTACHMENT_QA' + '\n</attached-file>'
  assert.equal(showAttachedFiles(older), 'Read\n📎 old.txt')
})
