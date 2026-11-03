// Hidden Electron QA for the "Free" badges in the Models page model list (WP19), using mock IPC and a
// separate profile. Run after npm run build with node_modules/electron/dist/electron.exe.
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const root = path.resolve(__dirname, '..')
const output = path.join(root, 'tmp/qa')
const en = require('../src/renderer/src/i18n/locales/en-US.json').models.free
const zh = require('../src/renderer/src/i18n/locales/zh-CN.json').models.free
fs.mkdirSync(output, { recursive: true })
app.setPath('userData', path.join(output, `free-models-ui-profile-${process.pid}`))
app.disableHardwareAcceleration()
let window
const errors = []
const results = []
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const js = async code => {
  try { return await window.webContents.executeJavaScript(code, true) }
  catch (error) { throw new Error(`${error.message}\nRenderer code: ${code}`) }
}
async function waitFor(code, label) {
  for (let i = 0; i < 100; i++) { if (await js(code)) return; await delay(40) }
  throw new Error(`Timed out: ${label}`)
}
async function click(selector) {
  await js(`(${selector}).scrollIntoView({block:'center',behavior:'instant'})`)
  await delay(120)
  const point = await js(`(()=>{const el=(${selector});if(!el)throw new Error('Missing control');const r=el.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`)
  window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
  window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point })
  await delay(80)
}
/** Model names in the table whose row shows the Free badge. */
const badged = `[...document.querySelectorAll('tbody tr')].filter(tr=>tr.querySelector('[data-free-model-badge]')).map(tr=>tr.querySelector('code').textContent.trim()).sort()`
const rows = `document.querySelectorAll('tbody tr').length`
async function screenshot(name) {
  await delay(400)
  await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))')
  if (!window.webContents.debugger.isAttached()) window.webContents.debugger.attach('1.3')
  const { data } = await window.webContents.debugger.sendCommand('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
  fs.writeFileSync(path.join(output, name), Buffer.from(data, 'base64'))
}
const timeout = setTimeout(() => { console.error('Free models QA timeout'); app.exit(1) }, 90000)
const EXPECTED = ['alias-free', 'alias-suffix', 'cline-free/a', 'organization/a-very-long-model-name-for-wrapping-checks-128k:free', 'vendor/model:free', 'zero-cost']

app.whenReady().then(async () => {
  window = new BrowserWindow({ show: false, width: 1280, height: 1050, webPreferences: { preload: path.join(root, 'tests/renderer/fixtures/free-models-preload.cjs'), contextIsolation: true, sandbox: false, backgroundThrottling: false, offscreen: true } })
  window.webContents.on('console-message', (_event, level, message) => { if (level >= 3) errors.push(message) })
  await window.loadFile(path.join(root, 'out/renderer/index.html'), { hash: '/connections/models' })
  await waitFor(`${rows} === 10`, 'model rows')
  await waitFor(`document.querySelectorAll('[data-free-model-badge]').length === 6`, 'free badges')
  assert.deepEqual(await js(badged), EXPECTED)
  assert.ok(await js(`[...document.querySelectorAll('[data-free-model-badge]')].every(el=>el.textContent.trim()===${JSON.stringify(en.badge)} && el.title===${JSON.stringify(en.hint)})`))
  // No price is shown anywhere (D3).
  assert.equal(await js(`/\\$\\s?\\d|USD|\\/\\s?M tokens/i.test(document.querySelector('main').textContent)`), false)
  results.push('Free badges follow /v1/models for provider and mapping rows (:free ids, Cline free list, models.dev-free ids, mapped models); paid, web and paid-mapping rows have none; no prices')

  // Without the /v1/models flags, the provider list and :free ids still mark their models.
  await js('window.freeModelsQA.failCatalogue(true)')
  await js(`location.hash='/'`)
  await waitFor(`!document.querySelector('tbody tr')`, 'left the page')
  await js(`location.hash='/connections/models'`)
  await waitFor(`${rows} === 10`, 'model rows again')
  await delay(300)
  assert.deepEqual(await js(badged), EXPECTED.filter(id => id !== 'zero-cost' && id !== 'alias-free'))
  results.push('an unreadable /v1/models leaves the badges from the free list and :free ids (a mapping by its actual model)')
  await js('window.freeModelsQA.failCatalogue(false)')
  await js(`location.hash='/'`)
  await waitFor(`!document.querySelector('tbody tr')`, 'left the page')
  await js(`location.hash='/connections/models'`)
  await waitFor(`document.querySelectorAll('[data-free-model-badge]').length === 6`, 'free badges again')

  await window.webContents.insertCSS('*,*::before,*::after{transition:none!important;animation:none!important}')
  // The model list table already makes <main> about 9px wider than itself at 390px with or without
  // badges (it predates WP19), so the badges are checked against that baseline: they must add none.
  const widths = `(()=>{const m=document.querySelector('main');const b=[...document.querySelectorAll('[data-free-model-badge]')];const shown=m.scrollWidth;b.forEach(x=>x.style.display='none');const hidden=m.scrollWidth;b.forEach(x=>x.style.display='');return {shown,hidden,client:m.clientWidth,doc:document.documentElement.scrollWidth,inner:innerWidth}})()`
  const baseline = []
  for (const theme of ['light', 'dark']) {
    await js(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`)
    for (const width of [1280, 760, 390]) {
      window.setSize(width, 1050); await delay(350)
      const measured = await js(widths)
      assert.ok(measured.doc <= measured.inner + 1, `Document overflows at ${width}px ${theme}`)
      assert.ok(measured.shown <= measured.hidden + 1, `Free badges widen the page at ${width}px ${theme}: ${JSON.stringify(measured)}`)
      if (measured.hidden > measured.client + 1) baseline.push(`${theme} ${width}px: main ${measured.hidden} > ${measured.client} without badges`)
      await js(`document.querySelector('[data-free-model-badge]').scrollIntoView({block:'center',behavior:'instant'})`)
      await screenshot(`free-models-${theme}-${width}.png`)
    }
  }
  window.setSize(1280, 1050); await delay(200)
  results.push('light/dark at 1280, 760 and 390px: no document overflow, and the badges add no width')
  if (baseline.length) results.push('pre-existing model list overflow (not from the badges): ' + baseline.join('; '))

  await click(`document.querySelector('button[title="Switch to Chinese"]')`)
  await waitFor(`[...document.querySelectorAll('[data-free-model-badge]')].every(el=>el.textContent.trim()===${JSON.stringify(zh.badge)}) && document.querySelector('[data-free-model-badge]')?.title===${JSON.stringify(zh.hint)}`, 'Chinese badge')
  await js(`document.documentElement.dataset.theme='light'`)
  await screenshot('free-models-zh.png')
  results.push('Chinese badge and hint render')

  assert.deepEqual(errors, [])
  fs.writeFileSync(path.join(output, 'free-models-ui-results.json'), JSON.stringify({ results, errors }, null, 2))
  console.log(JSON.stringify({ results, errors }, null, 2))
  clearTimeout(timeout)
  app.quit()
}).catch(async error => {
  if (window && !window.isDestroyed()) await screenshot('free-models-ui-failure.png').catch(() => {})
  console.error(error)
  app.exit(1)
})
