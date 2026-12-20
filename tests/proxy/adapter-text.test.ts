import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { utf8Decoder } from '../../src/main/proxy/adapters/utf8.ts'
import { stripCitations, stripCitationsWithBuffer } from '../../src/main/proxy/adapters/mimoText.ts'

test('a character split across two stream chunks is decoded whole', () => {
  const text = '北京明天多云，气温 18℃ 🙂 done'
  const bytes = Buffer.from(text)
  // Every possible cut, as read boundaries fall anywhere.
  for (let cut = 0; cut <= bytes.length; cut++) {
    const decode = utf8Decoder()
    assert.equal(decode(bytes.subarray(0, cut)) + decode(bytes.subarray(cut)), text, 'cut at byte ' + cut)
  }
  // What the adapters did before: the same cut through a character gives replacement characters.
  assert.ok((bytes.subarray(0, 1).toString() + bytes.subarray(1).toString()).includes('\uFFFD'))
  assert.equal(utf8Decoder()('already text'), 'already text')
})

test('no web adapter decodes its stream chunk by chunk any more', () => {
  const directory = new URL('../../src/main/proxy/adapters/', import.meta.url)
  for (const name of ['deepseek-stream.ts', 'mimo.ts', 'perplexity-stream.ts', 'qwen.ts', 'glm.ts', 'qwen-ai.ts', 'zai.ts']) {
    const source = readFileSync(new URL(name, directory), 'utf8')
    assert.doesNotMatch(source, /buffer \+= \w+\.toString\(\)|parser\.feed\(buffer\.toString\(\)\)|const chunkStr = chunk\.toString\(\)/, name)
    assert.match(source, /utf8Decoder\(\)/, name)
  }
  // Credentials and request headers are not written to the console.
  for (const name of readdirSync(directory).filter(file => file.endsWith('.ts'))) {
    assert.doesNotMatch(readFileSync(new URL(name, directory), 'utf8'), /Console\.log\([^\n]*(?:account\.credentials|this\.getHeaders\()/, name)
  }
})

test('MiMo streamed text keeps its spaces, line breaks, indentation and array indexes', () => {
  const pieces = ['Hello', ' world', '.\n\n', 'Code:\n', '```js\n', 'const a = arr[0]\n', '  return a\n', '```']
  const buffer = { value: '' }
  assert.equal(pieces.map(piece => stripCitationsWithBuffer(piece, buffer)).join(''), pieces.join(''))
  assert.equal(buffer.value, '')
})

test('MiMo citation markers are removed, also when one arrives in two pieces', () => {
  const buffer = { value: '' }
  assert.equal(stripCitationsWithBuffer('The sky is blue (citation:3) today.', buffer), 'The sky is blue  today.')
  assert.equal(stripCitationsWithBuffer('Rain is likely (citation:1', buffer), 'Rain is likely ')
  assert.equal(buffer.value, '(citation:1')
  assert.equal(stripCitationsWithBuffer('2).\nNext line', buffer), '.\nNext line')
  assert.equal(buffer.value, '')
  assert.equal(stripCitations('  第一段（citation:1, citation:2）。\n\n第二段 list[2]\n'), '第一段。\n\n第二段 list[2]')
})
