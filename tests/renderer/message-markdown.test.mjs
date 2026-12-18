import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { listLevel, parseInline, parseListItem } from '../../src/renderer/src/lib/markdown.ts'

const outfile = path.resolve('tmp/qa/message-markdown.mjs')
let MessageMarkdown
before(async () => {
  await mkdir(path.dirname(outfile), { recursive: true })
  await build({ entryPoints: ['src/renderer/src/components/chat/MessageMarkdown.tsx'], outfile, bundle: true, platform: 'node', format: 'esm', packages: 'external', alias: { '@': path.resolve('src/renderer/src') }, jsx: 'automatic' })
  ;({ MessageMarkdown } = await import(pathToFileURL(outfile)))
})
after(async () => { await rm(outfile, { force: true }) })

const render = text => renderToStaticMarkup(createElement(MessageMarkdown, { text }))
const plain = text => [{ kind: 'text', text }]

test('asterisks used as operators or wildcards stay in the text', () => {
  for (const text of ['5*3=15 and 4*2=8', 'x**2 + y**2', 'a * b * c', '*.ts and *.tsx', 'gpt-* and *-turbo', '5 * 3 = 15', '**', '* *', '**not closed', 'f(*args, **kwargs)']) assert.deepEqual(parseInline(text), plain(text), text)
})

test('closed emphasis is recognised, also next to Chinese text and punctuation', () => {
  assert.deepEqual(parseInline('这是**重点**内容，*注意*。'), [
    { kind: 'text', text: '这是' }, { kind: 'strong', text: '重点' }, { kind: 'text', text: '内容，' }, { kind: 'em', text: '注意' }, { kind: 'text', text: '。' },
  ])
  assert.deepEqual(parseInline('**Note**: 5*3=15'), [{ kind: 'strong', text: 'Note' }, { kind: 'text', text: ': 5*3=15' }])
  assert.deepEqual(parseInline('(*a*) ***b***'), [{ kind: 'text', text: '(' }, { kind: 'em', text: 'a' }, { kind: 'text', text: ') ' }, { kind: 'strongEm', text: 'b' }])
  assert.deepEqual(parseInline('**A**s'), [{ kind: 'strong', text: 'A' }, { kind: 'text', text: 's' }])
})

test('code, strike-through and web links keep their content; other links stay text', () => {
  assert.deepEqual(parseInline('`a*b*c` ~~old~~ [docs](https://example.com/a_b)'), [
    { kind: 'code', text: 'a*b*c' }, { kind: 'text', text: ' ' }, { kind: 'del', text: 'old' }, { kind: 'text', text: ' ' }, { kind: 'link', text: 'docs', href: 'https://example.com/a_b' },
  ])
  assert.deepEqual(parseInline('[x](javascript:alert)'), plain('[x](javascript:alert)'))
})

test('list items nest one level at a time for 2, 3 and 4 space indentation', () => {
  const levels = lines => { const open = []; return lines.map(line => listLevel(open, parseListItem(line).indent)) }
  assert.deepEqual(levels(['- a', '  - b', '    - c', '  - d', '- e']), [0, 1, 2, 1, 0])
  assert.deepEqual(levels(['1. a', '   - b', '   - c', '2. d']), [0, 1, 1, 0])
  assert.deepEqual(levels(['- a', '    - b', '  - c', '- d']), [0, 1, 1, 0])
  assert.deepEqual(levels(['- a', '\t- b']), [0, 1])
  assert.deepEqual(levels(['  - a', '- b', '  - c']), [0, 0, 1])
  assert.equal(parseListItem('not a list'), null)
})

test('a message shows its operators, nested lists and formatted bold text', () => {
  const html = render('5*3=15 and 4*2=8\n\n- one\n  - two\n- three\n\n**run `npm i`** <b>raw</b>')
  assert.match(html, /5\*3=15 and 4\*2=8/)
  assert.match(html, /padding-left:0\.75rem">• one/)
  assert.match(html, /padding-left:2rem">◦ two/)
  assert.match(html, /padding-left:0\.75rem">• three/)
  assert.match(html, /<strong>run <code[^>]*>npm i<\/code><\/strong>/)
  assert.match(html, /&lt;b&gt;raw/)
})

test('text between two lists starts the second one at the outermost level', () => {
  const html = render('- a\n  - b\n\nText\n  - c')
  assert.match(html, /padding-left:0\.75rem">• c/)
})
