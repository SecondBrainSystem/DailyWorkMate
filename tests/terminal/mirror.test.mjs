import test, { before } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

let TerminalMirror, screenWaitingFor
before(async () => {
  await mkdir('tmp/qa', { recursive: true })
  const output = path.resolve('tmp/qa/terminal-mirror-tests.mjs')
  await build({ stdin: { contents: "export { TerminalMirror } from './src/main/terminal/mirror'; export { screenWaitingFor } from './src/shared/agentScreenRules'", resolveDir: process.cwd(), loader: 'ts' },
    outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external' })
  ;({ TerminalMirror, screenWaitingFor } = await import(pathToFileURL(output).href))
})

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const PROMPT = '\x1b]133;A\x07PS C:\\work> '

test('reads plain text, joins wrapped lines and collapses blank runs', async () => {
  const mirror = new TerminalMirror({ cols: 20, rows: 6, shellPrompts: true })
  await mirror.write('\x1b[31mred\x1b[0m text\r\n\r\n\r\n\r\n' + 'x'.repeat(30) + '\r\n中文宽字符测试\r\n')
  const read = mirror.read({ mode: 'tail', lines: 80, maxChars: 12000 })
  assert.deepEqual(read.text.split('\n'), ['red text', '', 'x'.repeat(30), '中文宽字符测试'])
  assert.equal(read.truncated, false)
  mirror.dispose()
})

test('"new" reads return only output after the previous read', async () => {
  const mirror = new TerminalMirror({ cols: 40, rows: 5, shellPrompts: true })
  await mirror.write('one\r\ntwo\r\n')
  assert.match(mirror.read({ mode: 'new', lines: 80, maxChars: 12000, markerKey: 'g:1' }).text, /one\ntwo/)
  await mirror.write('three\r\nfour\r\n')
  const next = mirror.read({ mode: 'new', lines: 80, maxChars: 12000, markerKey: 'g:1' })
  assert.deepEqual(next.text.split('\n'), ['two', 'three', 'four'], 'the last line read is repeated as context')
  assert.equal(mirror.read({ mode: 'new', lines: 80, maxChars: 12000, markerKey: 'g:2' }).text.split('\n').length, 4, 'other grants keep their own position')
  mirror.dispose()
})

test('a read position scrolled out of the buffer is reported as dropped', async () => {
  const mirror = new TerminalMirror({ cols: 40, rows: 4, shellPrompts: true, scrollback: 10 })
  await mirror.write('start\r\n')
  mirror.read({ mode: 'new', lines: 80, maxChars: 12000, markerKey: 'k' })
  for (let index = 0; index < 40; index++) await mirror.write('line ' + index + '\r\n')
  const read = mirror.read({ mode: 'new', lines: 5, maxChars: 12000, markerKey: 'k' })
  assert.equal(read.dropped, true)
  assert.equal(read.text.split('\n').at(-1), 'line 39')
  mirror.dispose()
})

test('shell commands are recorded and finish at the next prompt', async () => {
  const states = []
  const mirror = new TerminalMirror({ cols: 60, rows: 8, shellPrompts: true, onChange: info => states.push(info.activity) })
  await mirror.write(PROMPT)
  assert.equal(mirror.info().atPrompt, true)
  for (const key of 'npm test') { mirror.input(key, 'user'); await mirror.write(key) }
  mirror.input('\r', 'user')
  await mirror.write('\r\nrunning\r\n')
  assert.equal(mirror.info().lastCommand.text, 'npm test')
  assert.equal(mirror.info().atPrompt, false)
  await sleep(2100)
  await mirror.write('more\r\n')
  assert.equal(mirror.info().activity, 'working')
  await mirror.write(PROMPT)
  const info = mirror.info()
  assert.equal(info.activity, 'done')
  assert.ok(info.lastCommand.endedAt >= info.lastCommand.startedAt)
  assert.deepEqual(states.filter((state, index) => state !== 'idle' && state !== states[index - 1]), ['working', 'done'])
  mirror.dispose()
})

test('a command that arrives together with Enter is recorded before the shell shows it', async () => {
  const mirror = new TerminalMirror({ cols: 60, rows: 8, shellPrompts: true })
  await mirror.write(PROMPT)
  mirror.input('cla', 'user'); await mirror.write('cla')
  mirror.input('ude\r', 'user')
  assert.equal(mirror.info().lastCommand.text, 'claude')
  await mirror.write('\r\n' + PROMPT)
  mirror.input('\x1b[200~codex\x1b[201~\r', 'user')
  assert.equal(mirror.info().lastCommand.text, 'codex')
  mirror.dispose()
})

test('commands typed by the supervisor are recorded verbatim', async () => {
  const mirror = new TerminalMirror({ cols: 60, rows: 8, shellPrompts: true })
  await mirror.write(PROMPT)
  mirror.input('git status\r', 'brain', 'git status')
  assert.deepEqual({ text: mirror.info().lastCommand.text, source: mirror.info().lastCommand.source }, { text: 'git status', source: 'brain' })
  assert.equal(mirror.info().lastUserInputAt, 0, 'supervisor input is not user typing')
  mirror.dispose()
})

test('recognises agents and full-screen programs in a shell pane', async () => {
  const mirror = new TerminalMirror({ cols: 60, rows: 8, shellPrompts: true })
  await mirror.write(PROMPT)
  mirror.input('claude\r', 'user', 'claude')
  await mirror.write('\x1b]0;✳ Claude Code\x07\x1b[?2004h')
  assert.equal(mirror.info().program, 'claude')
  await mirror.write(PROMPT)
  assert.equal(mirror.info().program, 'shell')
  mirror.input('codex\r', 'user', 'codex')
  await mirror.write('\x1b]7501;state=working:app=codex\x07')
  assert.equal(mirror.info().program, 'codex')
  await mirror.write('\x1b]7501;state=blocked:app=codex:kind=permission\x07')
  await sleep(300)
  assert.deepEqual([mirror.info().activity, mirror.info().waitingFor], ['waiting', 'approval'])
  await mirror.write(PROMPT)
  mirror.input('vim\r', 'user', 'vim')
  await mirror.write('\x1b[?1049h\x1b[H~\r\n~')
  assert.equal(mirror.info().program, 'interactive')
  assert.equal(mirror.info().altScreen, true)
  assert.equal(mirror.read({ mode: 'tail', lines: 80, maxChars: 12000 }).text, '~\n~', 'full-screen programs only have their screen')
  mirror.dispose()
})

test('Claude permission menus and password prompts count as waiting', async () => {
  const mirror = new TerminalMirror({ cols: 70, rows: 12, shellPrompts: false, program: 'claude' })
  await mirror.write('Bash command\r\n  rm -rf build\r\nDo you want to proceed?\r\n❯ 1. Yes\r\n  2. No\r\n')
  await sleep(300)
  assert.deepEqual([mirror.info().activity, mirror.info().waitingFor], ['waiting', 'approval'])
  assert.equal(screenWaitingFor('Enter passphrase for key:', 'shell'), 'password')
  assert.equal(screenWaitingFor('Do you want to proceed?\n❯ 1. Yes\n✻ Working… (esc to interrupt)', 'claude'), undefined, 'still working')
  assert.equal(screenWaitingFor('Do you want to proceed?\n❯ 1. Yes', 'shell'), undefined, 'agent rules need an agent')
  mirror.dispose()
})

test('the tail of an agent screen leaves out its input box and hint rows', async () => {
  const mirror = new TerminalMirror({ cols: 100, rows: 12 })
  await mirror.write('● All 12 tests pass.\r\n\r\n' + '─'.repeat(100) + '\r\n> \r\n' + '─'.repeat(100) + '\r\n  ? for shortcuts\r\n')
  assert.deepEqual(mirror.info().tail, ['● All 12 tests pass.'])
})

test('a Codex screen: its reply, without the composer, the status row and the hints under it', async () => {
  // Codex keeps its input box at the bottom of the screen, blank rows above it.
  const mirror = new TerminalMirror({ cols: 120, rows: 30 })
  await mirror.write('• Built-in agent a1 started.\r\n\r\n• PAPAYA\r\n' + '\r\n'.repeat(16) + '› Ask Codex to do anything\r\n\r\n  GPT-6.3-Astra medium · ~\\Desktop\\Tools\\vibecoding · Start the agent\r\n  ← for agents · ? for shortcuts\r\n')
  assert.deepEqual(mirror.info().tail, ['• Built-in agent a1 started.', '• PAPAYA'])
})
