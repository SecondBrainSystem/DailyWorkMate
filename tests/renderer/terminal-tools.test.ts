import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import type { Terminal } from '@xterm/xterm'
import { appearanceOptions, DEFAULT_APPEARANCE, FONT_SIZE, fontStack, normalizeAppearance, schemeTheme, schemeVariables, TERMINAL_SCHEMES } from '../../src/renderer/src/lib/terminalAppearance.ts'
import { addToHistory, cleanCommand, searchHistory, watchCommands } from '../../src/renderer/src/lib/terminalHistory.ts'
import { highlightMatches } from '../../src/renderer/src/lib/terminalHighlight.ts'
import { pastesOnWindows, runsWhenPasted } from '../../src/renderer/src/lib/terminalPaste.ts'
import { typedText, validateSnippet } from '../../src/renderer/src/lib/terminalSnippets.ts'
import { fileSize, modeText } from '../../src/renderer/src/lib/fileFormat.ts'

const { Terminal: Headless } = createRequire(import.meta.url)('@xterm/headless') as { Terminal: new (options: object) => Terminal }

test('saved appearance is repaired field by field', () => {
  assert.deepEqual(normalizeAppearance(undefined), DEFAULT_APPEARANCE)
  const repaired = normalizeAppearance({ scheme: 'gone', fontSize: 400, lineHeight: 'x', cursorStyle: 'block', copyOnSelect: true, confirmPaste: 'no', fontFamily: 'Fira Code;}body{color:red' })
  assert.equal(repaired.scheme, 'default'); assert.equal(repaired.fontSize, FONT_SIZE.max); assert.equal(repaired.lineHeight, DEFAULT_APPEARANCE.lineHeight)
  assert.equal(repaired.cursorStyle, 'block'); assert.equal(repaired.copyOnSelect, true); assert.equal(repaired.confirmPaste, true)
  assert.doesNotMatch(repaired.fontFamily, /[;{}]/)
  assert.match(fontStack('JetBrains Mono'), /^JetBrains Mono, Consolas/)
})

test('every colour scheme is complete and readable', () => {
  const luminance = (color: string) => [1, 3, 5].map(at => parseInt(color.slice(at, at + 2), 16) / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0)
  assert.ok(TERMINAL_SCHEMES.length >= 12)
  assert.equal(new Set(TERMINAL_SCHEMES.map(item => item.id)).size, TERMINAL_SCHEMES.length)
  for (const { id, light, theme } of TERMINAL_SCHEMES) {
    const [a, b] = [luminance(theme.background!), luminance(theme.foreground!)].sort((x, y) => y - x)
    // Solarized keeps its authors' deliberately soft contrast.
    assert.ok((a + 0.05) / (b + 0.05) >= (id.startsWith('solarized') ? 4 : 4.5), id + ' contrast')
    assert.equal(luminance(theme.background!) > luminance(theme.foreground!), light, id)
    if (id !== 'default') for (const name of ['black', 'brightWhite', 'cyan'] as const) assert.match(theme[name]!, /^#[0-9a-f]{6}$/, id + ' ' + name)
  }
  assert.notEqual(schemeTheme('nord'), schemeTheme('nord'), 'each terminal gets its own theme object')
  assert.deepEqual(schemeVariables('default'), {})
  assert.equal(schemeVariables('dracula')['--terminal-bg'], appearanceOptions({ ...DEFAULT_APPEARANCE, scheme: 'dracula' }).theme.background)
})

test('several lines are confirmed only where each would run at once', () => {
  assert.equal(runsWhenPasted('ls\nrm -r x', false), true)
  assert.equal(runsWhenPasted('rm -r x\n', false), true, 'one line with its Enter runs as well')
  assert.equal(runsWhenPasted('ls -la', false), false)
  assert.equal(runsWhenPasted('ls\nrm -r x', true), false, 'bracketed paste only fills the text in')
  const key = { key: 'v', code: 'KeyV', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false }
  assert.equal(pastesOnWindows(key, true), true); assert.equal(pastesOnWindows(key, false), false)
  assert.equal(pastesOnWindows({ ...key, altKey: true }, true), false)
})

test('secrets never reach the command history', () => {
  for (const command of ['export API_KEY=abc', 'mysql -uroot -phunter2 app', 'curl -H "Authorization: Bearer x" https://a', 'git clone https://me:pw@example.com/a.git', 'sshpass -p x ssh a', 'tool --password hunter2', 'AUTH=x run', 'oauth2=x', 'auth_key=x', 'run --set authKey=x', ' ls', 'a\u0007b', '', 'x'.repeat(2001)]) assert.equal(cleanCommand(command), undefined, command)
  assert.equal(cleanCommand('hunter2', 'user@host password:'), undefined)
  assert.equal(cleanCommand('hunter2', '请输入密码：'), undefined)
  for (const command of ['ls -la', 'git commit -m "token bucket"', 'mysql -u root -p app', 'npm test', 'git log --author=me', 'curl "https://a/?authority=b"']) assert.equal(cleanCommand(command), command)
})

test('history counts repeats per place and puts the best match first', () => {
  let entries = addToHistory([], 'git status', 'local', 1)
  entries = addToHistory(entries, 'npm test', 'local', 2)
  entries = addToHistory(entries, 'git status', 'server', 3)
  entries = addToHistory(entries, 'git status', 'local', 4)
  assert.equal(entries.length, 3); assert.equal(entries[0].count, 2)
  entries = addToHistory(entries, 'echo git', 'local', 5)
  assert.deepEqual(searchHistory(entries, 'git', 'local').map(item => item.command), ['git status', 'echo git'])
  assert.equal(searchHistory(entries, '').length, 4)
})

function watched(cols = 40) {
  const terminal = new Headless({ cols, rows: 6, allowProposedApi: true }), recorded: string[] = []
  const watcher = watchCommands(terminal, command => recorded.push(command))
  return { terminal, recorded, watcher, show: (data: string) => new Promise<void>(resolve => terminal.write(data, resolve)) }
}
test('a command is read once its line was left, also when the screen lags behind fast typing', async () => {
  const { recorded, watcher, show } = watched()
  await show('PS C:\\> '); watcher.prompt()
  for (const key of 'npm test') watcher.input(key)
  await show('npm'); watcher.input('\r')
  await show(' test'); assert.deepEqual(recorded, [], 'the line is still being echoed')
  await show('\r\nok\r\nPS C:\\> '); watcher.prompt()
  assert.deepEqual(recorded, ['npm test'])
  watcher.input('g'); await show('git status'); watcher.input('\r'); await show('\r\nclean\r\nPS C:\\> '); watcher.prompt()
  assert.deepEqual(recorded, ['npm test', 'git status'])
})

test('wrapped commands are joined; passwords, unfinished and cleared lines are left out', async () => {
  const { terminal, recorded, watcher, show } = watched(20)
  await show('$ '); watcher.prompt()
  watcher.input('e'); await show('echo 1234567890 1234567890'); watcher.input('\r'); await show('\r\nout\r\n$ '); watcher.prompt()
  assert.deepEqual(recorded, ['echo 1234567890 1234567890'])
  // sudo asks for a password before the next prompt: nothing typed there counts.
  watcher.input('s'); await show('sudo ls'); watcher.input('\r'); await show('\r\nPassword: ')
  for (const key of 'hunter2') watcher.input(key)
  watcher.input('\r'); await show('\r\n$ '); watcher.prompt()
  assert.deepEqual(recorded.slice(1), ['sudo ls'])
  // An unfinished command continues on a second line.
  watcher.input('f'); await show('for i in 1 2; do'); watcher.input('\r'); await show('\r\n> ')
  await show('done\r\n$ '); watcher.prompt()
  // Ctrl+C abandons the line.
  watcher.input('r'); await show('rm -r x'); watcher.input('\x03'); await show('^C\r\n$ '); watcher.prompt()
  assert.equal(recorded.length, 2)
  // clear wipes the line it was typed on.
  watcher.input('c'); await show('clear'); watcher.input('\r'); await show('\x1b[H\x1b[2J\x1b[3J$ '); watcher.prompt()
  assert.equal(recorded.length, 2)
  // A full-screen program hides the line, which is still there afterwards.
  watcher.input('v'); await show('vim a.txt'); watcher.input('\r'); await show('\r\n\x1b[?1049h\x1b[2JEDITOR'); await show('\x1b[?1049l$ '); watcher.prompt()
  assert.deepEqual(recorded.slice(2), ['vim a.txt'])
  watcher.dispose(); terminal.dispose()
})

test('highlighting finds words and addresses without overlaps', () => {
  const kinds = (line: string) => highlightMatches(line).map(item => [item.kind, line.slice(item.start, item.end)])
  assert.deepEqual(kinds('12:00 ERROR connection refused by 10.0.0.1:8080'), [['error', 'ERROR'], ['error', 'refused'], ['address', '10.0.0.1:8080']])
  assert.deepEqual(kinds('see https://example.com/error now'), [['address', 'https://example.com/error']])
  assert.deepEqual(kinds('terror 999.1.1.1 okay'), [])
})

test('snippets are typed the way the Enter key would', () => {
  assert.equal(typedText('a\nb', true), 'a\rb\r'); assert.equal(typedText('a', false), 'a')
  const snippet = validateSnippet({ command: 'ls\r\npwd\r\n' })
  assert.equal(snippet.command, 'ls\npwd'); assert.equal(snippet.name, 'ls'); assert.equal(snippet.run, true); assert.ok(snippet.id)
  assert.throws(() => validateSnippet({ command: '  ' }))
})

test('sizes and Unix permissions are shown like ls does', () => {
  assert.equal(fileSize(0), '0 B'); assert.equal(fileSize(1536), '1.5 KB'); assert.equal(fileSize(20 * 1024 * 1024), '20 MB')
  assert.equal(modeText(0o755), 'rwxr-xr-x'); assert.equal(modeText(0o100640), 'rw-r-----')
})
