import assert from 'node:assert/strict'
import test from 'node:test'
import { ColorQueryAnswerer, readTerminalColors, withoutTerminalReplies } from '../../src/shared/terminalReplies.ts'
import { TerminalMirror } from '../../src/main/terminal/mirror.ts'
import { AgentTerminals } from '../../src/main/agents/agentTerminals.ts'
import type { TerminalSpawn } from '../../src/main/companion/terminalProcess.ts'

test('colour queries are answered at once, each once, also when split across chunks; the view\'s late replies are dropped', () => {
  const answer = new ColorQueryAnswerer({ foreground: '#E4E4E7', background: '#16181d' })
  assert.equal(answer.replies('\x1b[?25l\x1b]10;?\x1b\\\x1b]11;?\x07rest'), '\x1b]10;rgb:e4e4/e4e4/e7e7\x1b\\\x1b]11;rgb:1616/1818/1d1d\x07')
  assert.equal(answer.replies('more output'), '', 'nothing twice')
  assert.equal(answer.replies('text \x1b]11'), '')
  assert.equal(answer.replies(';?\x1b\\'), '\x1b]11;rgb:1616/1818/1d1d\x1b\\', 'a query split across chunks')
  assert.equal(answer.replies('\x1b]12;?\x07 \x1b]10;rgb:1/2/3\x07'), '', 'other colours and replies are not queries')
  // What reached Codex's input box before: xterm's replies after the program stopped waiting.
  assert.equal(withoutTerminalReplies('\x1b]10;rgb:e4e4/e4e4/e7e7\x1b\\\x1b]11;rgb:1616/1818/1d1d\x1b\\/status\r'), '/status\r')
  assert.equal(withoutTerminalReplies('plain ]10;rgb:1/2/3 text'), 'plain ]10;rgb:1/2/3 text')
  assert.deepEqual([readTerminalColors({ foreground: '#fff', background: '#000000' }), readTerminalColors({ foreground: '#ffffff', background: '#000000', extra: 1 })], [undefined, { foreground: '#ffffff', background: '#000000' }])
})

test('the view\'s answers to other queries are dropped; keys, focus, mouse and pastes are kept', () => {
  // Device attributes (primary and secondary), status, mode reports, kitty keyboard flags, window size, XTVERSION, DECRQSS.
  const replies = ['\x1b[?62;22c', '\x1b[>0;276;0c', '\x1b[0n', '\x1b[?2026;2$y', '\x1b[12;1$y', '\x1b[?0u', '\x1b[8;32;120t', '\x1bP>|xterm.js(6.0.0)\x1b\\', '\x1bP1$r0m\x1b\\']
  assert.equal(withoutTerminalReplies(replies.join('') + 'hi'), 'hi')
  assert.equal(withoutTerminalReplies('\x1b[5;1R'), '', 'a lone cursor position report')
  assert.equal(withoutTerminalReplies('\x1b[5;1R\x1b[6;1R'), '')
  const keys = ['\x1b[A', '\x1b[1;5C', '\x1bOP', '\x1b[15~', '\x1b[I', '\x1b[O', '\x1b[<0;10;5M', '\x1b[200~text\x1b[201~', '\x1b', '\r', '\x7f', 'x']
  for (const key of keys) assert.equal(withoutTerminalReplies(key), key, JSON.stringify(key))
})

test('the headless copy answers the program\'s queries when given somewhere to send them', async () => {
  const sent: string[] = []
  const mirror = new TerminalMirror({ cols: 80, rows: 24, shellPrompts: false, onReply: data => sent.push(data) })
  await mirror.write('ab\x1b[6n\x1b[c')
  assert.ok(sent.join('').startsWith('\x1b[1;3R'), JSON.stringify(sent))
  assert.match(sent.join(''), /\x1b\[\?[\d;]+c/)
  mirror.dispose()
  const quiet = new TerminalMirror({ cols: 80, rows: 24, shellPrompts: false })
  await quiet.write('\x1b[6n')
  quiet.dispose()
})

test('a task terminal answers the agent\'s colour query before any view is attached and drops a view\'s late reply', async () => {
  const written: string[] = []
  let output: ((chunk: string) => void) | undefined
  const spawn: TerminalSpawn = () => ({ write: (data: string) => { written.push(data) }, resize: () => {}, kill: () => {},
    onData: (listener: (chunk: string) => void) => { output = listener; return { dispose: () => {} } }, onExit: () => ({ dispose: () => {} }) }) as unknown as ReturnType<TerminalSpawn>
  const terminals = new AgentTerminals(() => spawn)
  terminals.open({ id: 't1', agent: 'codex', file: 'codex', args: [], cwd: '.', env: {}, label: 'Task' })
  output!('\x1b]11;?\x1b\\')
  assert.deepEqual(written, ['\x1b]11;rgb:1616/1818/1d1d\x1b\\'])
  terminals.write('t1', '\x1b]11;rgb:1616/1818/1d1d\x1b\\')
  terminals.write('t1', 'y')
  assert.deepEqual(written.slice(1), ['y'])
  await terminals.closeAll()
})
