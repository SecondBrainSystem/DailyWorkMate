// The toolbar of every page, from a wide window down to the smallest one (800 px), with and without the sidebar and with
// larger text: no control may overlap another or leave the bar. Run after `npm run build`:
//   node node_modules/electron/cli.js scripts/check-toolbar-ui.cjs [--lang=zh-CN]
const { app, BrowserWindow, ipcMain } = require('electron'), path = require('node:path'), fs = require('node:fs')
const root = path.resolve(__dirname, '..'), language = process.argv.find(a => a.startsWith('--lang='))?.slice(7) || 'en-US'
app.setPath('userData', fs.mkdtempSync(path.join(root, 'tmp/toolbar-'))); app.disableHardwareAcceleration()
const sleep = ms => new Promise(r => setTimeout(r, ms)), CAPTION = 138
const pages = ['/', '/chat', '/monitor/usage', '/monitor/requests', '/monitor/events', '/connections/providers', '/connections/ollama', '/connections/models', '/api/service', '/api/keys', '/settings']
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, width: 1360, height: 860, webPreferences: { offscreen: true, preload: path.join(root, 'tests/renderer/fixtures/companion-preload.cjs'), contextIsolation: true, backgroundThrottling: false, additionalArguments: ['--companion-qa-port=11434', '--companion-qa-language=' + language, '--companion-qa-workspace=' + root] } })
  const js = code => window.webContents.executeJavaScript(code, true)
  await window.loadFile(path.join(root, 'out/renderer/index.html')); await sleep(1500)
  window.webContents.debugger.attach('1.3')
  await js(`document.documentElement.style.setProperty('--titlebar-controls-width','${CAPTION}px')`)
  const measure = () => js(`new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => {
    const bar = document.querySelector('.app-topbar'), box = bar.getBoundingClientRect(), end = box.right - ${CAPTION}
    const items = [...bar.querySelectorAll('button, a, .page-header-title, .proxy-pill, .forced-model-pill')].filter(el => el.getClientRects().length && !el.parentElement.closest('.proxy-pill')).map(el => ({ el, r: el.getBoundingClientRect() })).filter(i => i.r.width > 1).sort((a, b) => a.r.left - b.r.left)
    const name = i => (i.el.textContent.trim() || i.el.title || i.el.className).slice(0, 24)
    const out = []
    items.forEach((item, n) => { if (item.r.right > end + 1) out.push(name(item) + ' leaves the bar by ' + Math.round(item.r.right - end)); const next = items[n + 1]; if (next && !item.el.contains(next.el) && item.r.right > next.r.left + 1) out.push(name(item) + ' over ' + name(next) + ' by ' + Math.round(item.r.right - next.r.left)) })
    const shown = s => { const el = bar.querySelector(s); return el && el.getClientRects().length ? 1 : 0 }
    done({ out, bar: Math.round(box.width - ${CAPTION} - 24), state: 'address ' + shown('.proxy-pill-label') + ' actions ' + shown('.page-header-actions :is(button,a) > span') + ' tabs ' + shown('.section-navigation-link:not(.is-active) span') + ' switch ' + shown('.workspace-switch-tab span') })
  })))`)
  let bad = 0
  for (const page of pages) {
    await js(`location.hash = '#${page}'`); await sleep(350)
    for (const hidden of [false, true]) {
      if ((await js(`!!document.querySelector('.is-sidebar-hidden')`)) !== hidden) { await js(`document.querySelector('.topbar-leading button').click()`); await sleep(250) }
      const failures = [], states = []
      for (let width = 1720; width >= 800; width -= 40) {
        await window.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width, height: 860, deviceScaleFactor: 1, mobile: false })
        const result = await measure()
        if (result.out.length) failures.push(width + ' (bar ' + result.bar + '): ' + result.out.join('; '))
        if (states.at(-1)?.[1] !== result.state) states.push([result.bar, result.state])
      }
      // Larger text (Settings) needs a new fit although the bar keeps its width.
      await window.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: 1360, height: 860, deviceScaleFactor: 1, mobile: false })
      await js(`document.documentElement.style.fontSize = '18px'`)
      const large = await measure(); if (large.out.length) failures.push('18px text: ' + large.out.join('; '))
      await js(`document.documentElement.style.fontSize = ''`)
      if (failures.length) { bad += failures.length; console.log('FAIL', page, hidden ? 'no sidebar' : 'sidebar', failures.length + '\n   ' + failures.slice(0, 3).join('\n   ') + '\n   …' + failures.at(-1)) }
      else console.log('ok  ', page, hidden ? 'no sidebar' : 'sidebar', states.map(s => s[0] + ':' + s[1].replace(/[a-z ]+/g, '')).join('  '))
    }
  }
  console.log(bad ? 'BAD ' + bad : 'PASS toolbar ' + language); app.exit(bad ? 1 : 0)
}).catch(error => { console.error(error); app.exit(2) })
