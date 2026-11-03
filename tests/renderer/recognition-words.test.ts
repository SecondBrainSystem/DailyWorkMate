import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_RECOGNITION_WORDS, joinSpeech, parseRecognitionWords } from '../../src/shared/recognition.ts'
import { DEFAULT_COMPANION_SETTINGS, validateSettings } from '../../src/shared/companion.ts'

test('the words to recognize are read one per line or comma-separated, deduplicated and bounded', () => {
  assert.deepEqual(parseRecognitionWords(' DailyToDo \n张三、李四\nKubernetes, DailyToDo\n\n'), ['DailyToDo', '张三', '李四', 'Kubernetes'])
  assert.deepEqual(parseRecognitionWords('a/b:c'), ['a b c'], 'hot word separators are not part of a word')
  assert.deepEqual(parseRecognitionWords('x'.repeat(41)), [])
  assert.equal(parseRecognitionWords(Array.from({ length: 150 }, (_, index) => 'w' + index).join('\n')).length, 100)
  assert.deepEqual(parseRecognitionWords(undefined), [])
  assert.ok(DEFAULT_RECOGNITION_WORDS.includes('Codex') && DEFAULT_RECOGNITION_WORDS.includes('终端'))
})

test('settings keep the words and older settings without them stay valid', () => {
  const { recognitionWords: _, ...older } = DEFAULT_COMPANION_SETTINGS
  assert.equal(validateSettings(older as typeof DEFAULT_COMPANION_SETTINGS).recognitionWords, '')
  assert.equal(validateSettings({ ...DEFAULT_COMPANION_SETTINGS, recognitionWords: 'DailyToDo\n张三' }).recognitionWords, 'DailyToDo\n张三')
  assert.throws(() => validateSettings({ ...DEFAULT_COMPANION_SETTINGS, recognitionWords: 'x'.repeat(4001) }), /recognition words/)
})

test('recognized pieces join without spaces next to Chinese and with one space between other words', () => {
  assert.equal(joinSpeech('当前有哪些终端', '发送'), '当前有哪些终端发送')
  assert.equal(joinSpeech('run the tests', 'and tell me'), 'run the tests and tell me')
  assert.equal(joinSpeech('看一下 log，', 'then send'), '看一下 log，then send')
  assert.equal(joinSpeech('', 'x'), 'x')
})
