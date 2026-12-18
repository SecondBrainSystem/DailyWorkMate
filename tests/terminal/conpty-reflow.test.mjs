import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { terminalSpawner } from '../../src/main/companion/terminalProcess.ts'
import { conptyCursorRow, resizeLikeConpty } from '../../src/renderer/src/lib/terminalReflow.ts'

const require = createRequire(import.meta.url)
const { Terminal } = require('@xterm/headless')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const create = (cols, rows) => { const terminal = new Terminal({ cols, rows, scrollback: 1000, allowProposedApi: true, windowsPty: { backend: 'conpty', buildNumber: 26100 } }); terminal.refresh ??= () => {}; return terminal }
const write = (terminal, data) => new Promise(resolve => terminal.write(data, resolve))
const text = terminal => { const buffer = terminal.buffer.active; return Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row).translateToString(true)) }

test('after widening, the screen starts at the top like ConPTY\'s and nothing is lost', async () => {
  const terminal = create(20, 6)
  await write(terminal, Array.from({ length: 8 }, (_, n) => 'line ' + n + ' ' + 'x'.repeat(22)).join('\r\n') + '\r\n> ')
  // Five rows of wrapped text and the prompt: widened, they take three lines and the prompt is the fourth.
  assert.equal(conptyCursorRow(terminal, 40, 6), 3)
  resizeLikeConpty(terminal, 40, 6); await write(terminal, '')
  assert.equal(terminal.buffer.active.cursorY, 3); assert.equal(terminal.buffer.active.cursorX, 2)
  await write(terminal, 'typed')
  assert.deepEqual(text(terminal).filter(Boolean), [...Array.from({ length: 8 }, (_, n) => 'line ' + n + ' ' + 'x'.repeat(22)), '> typed'])
  // Narrowed again, wrapped lines fill the empty rows first.
  resizeLikeConpty(terminal, 20, 6); await write(terminal, '')
  assert.equal(terminal.buffer.active.cursorY, 5)
  assert.equal(text(terminal).join('').split('line ').length - 1, 8)
})

test('full-screen programs are only resized, and wide characters wrap whole', async () => {
  const terminal = create(10, 5)
  await write(terminal, '\x1b[?1049h\x1b[5;3H'); resizeLikeConpty(terminal, 20, 8); await write(terminal, '')
  assert.deepEqual([terminal.cols, terminal.rows, terminal.buffer.active.cursorY], [20, 8, 4])
  const wide = create(9, 5)
  await write(wide, '终端终端\r\n> ')
  assert.equal(conptyCursorRow(wide, 5, 5), 2); assert.equal(conptyCursorRow(wide, 3, 5), 4)
})

test('a real Windows shell keeps its prompt on the right row through repeated resizes', { skip: process.platform !== 'win32' && 'ConPTY is part of Windows', timeout: 30000 }, async () => {
  const terminal = create(100, 24)
  const shell = terminalSpawner()(process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe', ['/D', '/Q'], { cols: 100, rows: 24, cwd: 'C:\\', useConptyDll: true, env: { ...process.env, PROMPT: '$P$G' } })
  let output = 0
  shell.onData(data => { output++; terminal.write(data) }); terminal.onData(data => shell.write(data))
  const settle = async () => { for (let seen = -1; seen !== output;) { seen = output; await sleep(150) } await write(terminal, '') }
  const until = async check => { for (const end = Date.now() + 8000; !check();) { assert.ok(Date.now() < end, text(terminal).slice(-30).join('\n')); await sleep(30) } await settle() }
  try {
    await until(() => text(terminal).some(line => line.startsWith('C:\\>')))
    shell.write('for /L %i in (1,1,40) do @echo row %i ' + 'a'.repeat(60) + ' ' + 'b'.repeat(20) + ' end\r')
    await until(() => text(terminal).join('\n').includes('row 40 a'))
    for (const [index, [cols, rows]] of [[60, 24], [140, 40], [45, 20], [100, 24], [80, 12], [132, 30]].entries()) {
      resizeLikeConpty(terminal, cols, rows); shell.resize(cols, rows); await settle()
      shell.write('echo M' + index); await settle()
      const buffer = terminal.buffer.active
      assert.equal(buffer.getLine(buffer.baseY + buffer.cursorY).translateToString(true), 'C:\\>echo M' + index, cols + 'x' + rows)
      shell.write('\r'); await settle()
      assert.ok(text(terminal).includes('M' + index), 'output after ' + cols + 'x' + rows)
    }
    const buffer = terminal.buffer.active, lines = []
    for (let row = 0; row < buffer.length; row++) { const line = buffer.getLine(row); if (line.isWrapped) lines[lines.length - 1] += line.translateToString(false); else lines.push(line.translateToString(false)) }
    assert.equal(lines.filter(line => /^row \d+ a{60} b{20} end\s*$/.test(line)).length, 40, 'no line was overwritten')
  } finally { await shell.close() }
})
