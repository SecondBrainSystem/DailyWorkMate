import test from 'node:test'
import assert from 'node:assert/strict'
import { voiceSend } from '../../src/renderer/src/lib/voiceSend.ts'

const sends = (transcript: string, text: string) => { const { send, text: result } = voiceSend(transcript); assert.deepEqual({ send, text: result }, { send: true, text }, transcript) }
const waits = (transcript: string) => assert.deepEqual(voiceSend(transcript), { send: false, text: transcript.trim() }, transcript)

test('live recognition sends on an ending at once and on a leading word after the utterance', () => {
  for (const transcript of ['发送', '帮我总结今天的待办，发送', '当前都有哪些打开的终端发送', '帮我把这段话发送', 'Which terminals are open, send?']) assert.equal(voiceSend(transcript).at, 'end', transcript)
  for (const transcript of ['运行测试并告诉我结果', '发送到 T2 的 Codex：跑一下测试', '发送：把今天的待办列出来。', 'Run the tests in T2']) assert.equal(voiceSend(transcript).at, 'start', transcript)
  assert.equal(voiceSend('今天有什么安排').at, undefined)
})

test('a send word after a question word or a connective is the command and is dropped', () => {
  // X-ASR gives the reported sentence without any punctuation.
  sends('当前都有哪些打开的终端发送', '当前都有哪些打开的终端')
  sends('帮我总结一下今天的待办事项， 然后发送', '帮我总结一下今天的待办事项')
  sends('整理成表格接着发送', '整理成表格')
  sends('What is on my list today send', 'What is on my list today')
  sends('Summarize my todo and then send', 'Summarize my todo')
  sends('Summarize this and send', 'Summarize this')
  // Without a question or connective the send word may belong to the sentence and stays.
  sends('帮我把这段话发送', '帮我把这段话发送')
  sends('请再发送', '请再发送')
})

test('a transcript that is only the command sends what the composer holds', () => {
  for (const command of ['发送', '发送。', '发出去', '运行', '执行吧', '提交', '请发送', '运行一下', '好的，发送。', '那就发送', '嗯，可以发送', '我要发送',
    'Send.', 'send it', 'Run it.', 'OK, send it.', 'Please send', 'Go ahead and submit', 'execute']) sends(command, '')
})

test('a send word set off by punctuation is dropped from the text', () => {
  sends('帮我总结今天的待办，发送。', '帮我总结今天的待办')
  sends('帮我总结今天的待办，发送吧！', '帮我总结今天的待办')
  sends('发送：把今天的待办列出来。', '把今天的待办列出来。')
  sends('总结一下 发送', '总结一下')
  sends('总结一下 send', '总结一下')
  sends("Summarize today's todo, send.", "Summarize today's todo")
  sends('Send: what is on my list today?', 'what is on my list today?')
})

test('a send word after a question is dropped and the question mark kept, however the recognizer punctuated it', () => {
  // The reported transcript: SenseVoice put the question mark after the whole utterance, command included.
  sends('当前都有哪些打开的终端发送？', '当前都有哪些打开的终端？')
  sends('当前开启了哪些终端，发送？', '当前开启了哪些终端？')
  sends('Which terminals are open, send?', 'Which terminals are open?')
  sends('Which terminals are open send?', 'Which terminals are open?')
  sends('发送？', '')
})

test('run words and send words that belong to the sentence are kept', () => {
  sends('运行测试', '运行测试')
  sends('运行 npm test', '运行 npm test')
  sends('发送到 T2 的 Codex：跑一下测试', '发送到 T2 的 Codex：跑一下测试')
  sends('帮我把这段话发送', '帮我把这段话发送')
  sends('在 T1 里跑单元测试，运行。', '在 T1 里跑单元测试，运行。')
  sends('Run the tests in T2', 'Run the tests in T2')
  sends('summarize today send', 'summarize today send')
})

test('negations, modals, subjects and questions keep the text in the composer', () => {
  for (const transcript of ['不要发送', '先别发送', '程序正在运行', '代码已经提交', '这个脚本怎么运行？', '能运行', '代码可以运行', '它不会执行',
    "Don't send", 'how do I run', 'I want to send', 'it does not run', 'Can you send', 'Should I submit?', 'Will this run?']) waits(transcript)
})

test('ordinary sentences and words that merely contain a command word wait', () => {
  for (const transcript of ['今天有什么安排', '帮我看看发送失败的原因在哪', 'The sender is unknown', 'I like running', 'Runtime errors again', '当前都有哪些大牌的终端？']) waits(transcript)
})

test('punctuation alone is not speech, so nothing is added to the composer', () => {
  for (const transcript of ['.', '。', '  。 ', '', '？']) assert.deepEqual(voiceSend(transcript), { send: false, text: '' }, JSON.stringify(transcript))
})
