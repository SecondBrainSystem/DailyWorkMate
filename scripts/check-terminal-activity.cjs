// Exercise the real xterm parser, including OSC packets split across PTY polls.
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { build } = require('esbuild')
const root = path.resolve(__dirname, '..')
const output = path.join(root, 'tmp', 'qa', 'terminal-activity-' + process.pid)
fs.mkdirSync(output, { recursive: true })
app.setPath('userData', path.join(output, 'profile'))
app.disableHardwareAcceleration()
let win
app.whenReady().then(async () => {
  await build({
    stdin: { resolveDir: root, contents: `
      import { Terminal } from '@xterm/xterm'
      import { trackActivity } from './src/renderer/src/lib/terminalActivity'
      const terminal = new Terminal({ cols: 90, rows: 18, allowProposedApi: true })
      terminal.open(document.getElementById('terminal'))
      let replaying = false
      window.state = 'idle'
      window.states = []
      const tracker = trackActivity(terminal, {
        shellPrompts: true, ignore: () => replaying,
        onChange: value => { window.state = value; window.states.push(value) }
      })
      window.tracker = tracker
      window.replay = value => { replaying = value; if (!value) tracker.synchronize() }
      window.write = data => new Promise(resolve => terminal.write(data, () => { tracker.output(); resolve() }))
    ` },
    bundle: true, platform: 'browser', outfile: path.join(output, 'terminal.js')
  })
  const css = fs.readFileSync(path.join(root, 'node_modules/@xterm/xterm/css/xterm.css'), 'utf8')
  fs.writeFileSync(path.join(output, 'index.html'), '<html><head><meta charset="utf-8"><style>' + css + '</style></head><body><div id="terminal"></div><script src="terminal.js"></script></body></html>')
  win = new BrowserWindow({ show: false, width: 1000, height: 500, webPreferences: { offscreen: true, backgroundThrottling: false } })
  const errors = []
  win.webContents.on('console-message', (_event, level, message) => { if (level >= 3) errors.push(message) })
  await win.loadFile(path.join(output, 'index.html'))
  const js = code => win.webContents.executeJavaScript(code, true)
  const write = data => js('write(' + JSON.stringify(data) + ')')
  const osc = state => '\x1b]7501;state=' + state + (state === 'clear' ? '' : ':app=codex') + '\x1b\\'
  const results = []
  await write(osc('working'))
  assert.equal(await js('state'), 'working')
  await write('• Working (3s • esc to interrupt)\r\n› ')
  for (const state of ['done', 'error', 'blocked']) {
    // Every packet boundary must yield the same outcome, including inside ESC-backslash.
    const packet = osc(state)
    for (let index = 1; index < packet.length; index++) {
      await write(osc('working'))
      await write(packet.slice(0, index))
      // xterm terminates OSC at ESC, before consuming the final backslash of ST.
      if (index < packet.length - 1) assert.equal(await js('state'), 'working', state + ' split at ' + index)
      await write(packet.slice(index))
      assert.equal(await js('state'), state === 'blocked' ? 'waiting' : state)
    }
    results.push(state + ' parsed at every PTY chunk boundary')
  }
  await write(osc('working')); await write(osc('clear'))
  assert.equal(await js('state'), 'idle')
  await write(osc('working')); await write(osc('done'))
  await js("tracker.input('next')")
  await write('\x1b]0;⠙ Codex\x07'); await write(osc('done'))
  assert.equal(await js('state'), 'idle')
  results.push('clear releases work; stale spinner and duplicate completion cannot revive acknowledged activity')
  for (const [status, expected] of [['working', 'working'], ['blocked', 'waiting'], ['done', 'idle'], ['error', 'idle']]) {
    await js('tracker.prompt(); replay(true)')
    await write(osc('working')); await write(osc(status))
    await js('replay(false)')
    assert.equal(await js('state'), expected)
  }
  results.push('reattach restores live work or waiting without replaying historical results')
  await js('replay(true)')
  await write(osc('working')); await write('\x1b]133;A\x07')
  await write('• Working (3s • esc to interrupt)\r\n› \r\nPS C:\\work>')
  await js('replay(false)')
  assert.equal(await js('state'), 'idle', 'a shell prompt fences historical Codex status')
  results.push('replayed shell prompt prevents old interrupt text from becoming active')
  const capture = process.argv.find(value => value.startsWith('--codex-capture='))
  if (capture) {
    const events = JSON.parse(fs.readFileSync(capture.slice('--codex-capture='.length), 'utf8'))
    await js('tracker.prompt()')
    let working = false, samples = 0
    for (const event of events) {
      if (!event.data) continue
      await write(event.data)
      if (event.data.includes('state=working:app=codex')) working = true
      if (/state=(idle|done|error|blocked|clear)/.test(event.data)) working = false
      if (working) { assert.equal(await js('state'), 'working'); samples++ }
    }
    assert.ok(samples > 20)
    assert.equal(await js('state'), 'done')
    results.push('native Codex capture: ' + samples + ' working samples; final completion retained')
  }
  assert.deepEqual(errors, [])
  fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify({ results, errors }, null, 2))
  console.log(JSON.stringify({ output, results, errors }, null, 2))
  app.exit(0)
}).catch(error => { console.error(error.stack); app.exit(1) })
