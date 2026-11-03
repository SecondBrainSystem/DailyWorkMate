// Hidden Electron QA for the routing group editor (Models page) using mock IPC and a separate
// profile. Run after npm run build with node_modules/electron/dist/electron.exe.
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const root = path.resolve(__dirname, '..')
const output = path.join(root, 'tmp/qa')
const en = require('../src/renderer/src/i18n/locales/en-US.json').routingGroups
const zh = require('../src/renderer/src/i18n/locales/zh-CN.json').routingGroups
fs.mkdirSync(output, { recursive: true })
app.setPath('userData', path.join(output, `routing-groups-ui-profile-${process.pid}`))
app.disableHardwareAcceleration()
let window
const errors = []
const results = []
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const js = async code => {
  try { return await window.webContents.executeJavaScript(code, true) }
  catch (error) { throw new Error(`${error.message}\nRenderer code: ${code}`) }
}
const button = text => `[...document.querySelectorAll('button')].find(el=>el.textContent.trim()===${JSON.stringify(text)})`
const labelled = label => `document.querySelector(${JSON.stringify(`[aria-label="${label}"]`)})`
const newGroup = `document.querySelector('[data-routing-group="group-2"]')`
async function waitFor(code, label) {
  for (let i = 0; i < 100; i++) { if (await js(code)) return; await delay(40) }
  throw new Error(`Timed out: ${label}`)
}
async function click(selector) {
  await js(`(${selector}).scrollIntoView({block:'center',behavior:'instant'})`)
  await delay(120)
  const point = await js(`(()=>{const el=(${selector});if(!el)throw new Error('Missing control');const r=el.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`)
  const hit = await js(`(()=>{const el=(${selector});const hit=document.elementFromPoint(${point.x},${point.y});return el===hit||el.contains(hit)?null:{target:el.outerHTML.slice(0,300),hit:hit?.outerHTML.slice(0,300)}})()`)
  assert.equal(hit, null, JSON.stringify(hit))
  window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
  window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point })
  await delay(80)
}
async function type(selector, value) {
  await js(`(()=>{const el=(${selector});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true}))})()`)
  await delay(60)
}
async function enter(selector) {
  await js(`(${selector}).focus()`)
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
  window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
  await delay(80)
}
const members = group => js(`[...(${group}).querySelectorAll('[data-member]')].map(el=>el.dataset.member)`)
async function screenshot(name) {
  await delay(400)
  await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))')
  if (!window.webContents.debugger.isAttached()) window.webContents.debugger.attach('1.3')
  const { data } = await window.webContents.debugger.sendCommand('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
  fs.writeFileSync(path.join(output, name), Buffer.from(data, 'base64'))
}
const timeout = setTimeout(() => { console.error('Routing groups QA timeout'); app.exit(1) }, 90000)

app.whenReady().then(async () => {
  window = new BrowserWindow({ show: false, width: 1280, height: 1050, webPreferences: { preload: path.join(root, 'tests/renderer/fixtures/routing-groups-preload.cjs'), contextIsolation: true, sandbox: false, backgroundThrottling: false, offscreen: true } })
  window.webContents.on('console-message', (_event, level, message) => { if (level >= 3) errors.push(message) })
  await window.loadFile(path.join(root, 'out/renderer/index.html'), { hash: '/connections/models?tab=groups' })
  await waitFor(`document.querySelector('[data-routing-groups-ready="true"]') && document.querySelector('[data-routing-group="coding"]')`, 'saved groups')
  assert.ok(await js(`document.body.textContent.includes('group/coding') && document.body.textContent.includes(${JSON.stringify(en.affinityHint.slice(0, 20))})`))
  assert.deepEqual(await members(`document.querySelector('[data-routing-group="coding"]')`), ['deepseek-chat', 'kilo-free/qa/free'])
  assert.equal(await js(`${button(en.save)}.disabled`), true, 'nothing to save yet')
  results.push('saved groups load with members, prefix and the affinity explanation')

  await click(button(en.add))
  await waitFor(newGroup, 'new group card')
  const input = `(${newGroup}).querySelector('input[aria-label="${en.memberCandidate}"]')`
  assert.ok(await js(`document.querySelectorAll('#routing-group-candidates option').length >= 4`), 'candidates from configured and free models')
  for (const model of ['glm-4.6', 'kilo-free/qa/free', 'opencode-free/qa-free']) { await type(input, model); await enter(input) }
  assert.deepEqual(await members(newGroup), ['glm-4.6', 'kilo-free/qa/free', 'opencode-free/qa-free'])
  await type(input, 'group/coding'); await enter(input)
  await waitFor(`document.body.textContent.includes(${JSON.stringify(en.noNesting)})`, 'nesting refused')
  assert.equal((await members(newGroup)).length, 3)
  await type(input, 'glm-4.6'); await click(`[...(${newGroup}).querySelectorAll('button')].find(el=>el.textContent.trim()===${JSON.stringify(en.addMember)})`)
  await waitFor(`document.body.textContent.includes(${JSON.stringify(en.duplicateMember)})`, 'duplicate refused')
  results.push('members come from configured and free model candidates; nesting and duplicates are refused')

  await click(labelled(en.moveDown.replace('{{model}}', 'glm-4.6')))
  assert.deepEqual(await members(newGroup), ['kilo-free/qa/free', 'glm-4.6', 'opencode-free/qa-free'])
  // HTML5 drag and drop: drag the last member onto the first row.
  await js(`(()=>{const rows=[...(${newGroup}).querySelectorAll('[data-member]')];const data=new DataTransfer();
    rows[2].dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:data}));
    rows[0].dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:data}));
    rows[0].dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data}))})()`)
  await delay(120)
  assert.deepEqual(await members(newGroup), ['opencode-free/qa-free', 'kilo-free/qa/free', 'glm-4.6'])
  await click(`(${newGroup}).querySelector('[aria-label="${en.removeMember.replace('{{model}}', 'kilo-free/qa/free')}"]')`)
  assert.deepEqual(await members(newGroup), ['opencode-free/qa-free', 'glm-4.6'])
  results.push('members reorder with arrow buttons and drag and drop, and can be removed')

  const strategy = `(${newGroup}).querySelector('[role="combobox"][aria-label="${en.strategy}"]')`
  await click(strategy)
  await waitFor(`document.querySelector('[role="option"]')`, 'strategy options')
  await click(`[...document.querySelectorAll('[role="option"]')].find(el=>el.textContent===${JSON.stringify(en.strategies.weighted)})`)
  await waitFor(`!document.querySelector('[role="listbox"]') && document.body.style.pointerEvents!=='none'`, 'strategy picker closed')
  const weight = labelled(en.weight.replace('{{model}}', 'glm-4.6'))
  await waitFor(weight, 'weight inputs')
  await type(weight, '3')
  assert.ok(await js(`document.body.textContent.includes(${JSON.stringify(en.strategyHints.weighted)})`))

  await type(`(${newGroup}).querySelector('input[id$="-id"]')`, 'Bad Id')
  await waitFor(`document.querySelector('[data-routing-group-error="validation"]')`, 'validation message')
  assert.equal(await js(`${button(en.save)}.disabled`), true, 'invalid groups cannot be saved')
  await js(`(()=>{const el=[...document.querySelectorAll('input[id$="-id"]')].find(el=>el.value==='bad id');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'mixed');el.dispatchEvent(new Event('input',{bubbles:true}))})()`)
  await waitFor(`document.querySelector('[data-routing-group="mixed"]') && !document.querySelector('[data-routing-group-error="validation"]')`, 'valid id')
  results.push('weighted strategy shows per-member weights; an invalid id blocks saving with a bilingual message')

  await js('window.routingGroupsQA.failSave(true)')
  await click(button(en.save))
  await waitFor(`document.querySelector('[data-routing-group-error="save"]')`, 'save failure')
  assert.ok(await js(`document.querySelector('[data-routing-group-error="save"]').textContent.includes('QA disk write failed')`))
  assert.ok(!(await js(`document.querySelector('[data-routing-group-error="save"]').textContent.includes('invoking remote method')`)))
  assert.deepEqual(await members(`document.querySelector('[data-routing-group="mixed"]')`), ['opencode-free/qa-free', 'glm-4.6'], 'drafts survive a failed save')
  await js('window.routingGroupsQA.failSave(false)')
  await click(button(en.save))
  await waitFor(`${button(en.save)} && ${button(en.save)}.disabled && !document.querySelector('[data-routing-group-error]')`, 'saved')
  const saved = (await js('window.routingGroupsQA.state()')).groups
  assert.deepEqual(saved.find(group => group.id === 'mixed'), { id: 'mixed', name: saved.find(group => group.id === 'mixed').name,
    members: ['opencode-free/qa-free', 'glm-4.6'], strategy: 'weighted', weights: [1, 3], enabled: true })
  results.push('a failed save keeps the drafts and shows the cause; a retry saves the weighted group')

  // Leaving with unsaved changes asks first.
  await click(`[...document.querySelectorAll('[data-routing-group="mixed"] [role="switch"]')][0]`)
  assert.equal(await js(`${button(en.save)}.disabled`), false)
  await click(`[...document.querySelectorAll('[data-routing-group="mixed"] button')].find(el=>el.getAttribute('aria-label')?.startsWith(${JSON.stringify(en.deleteGroup.split('{{')[0])}))`)
  assert.equal(await js(`document.querySelector('[data-routing-group="mixed"]')`), null)
  await click(button(en.save))
  await waitFor(`${button(en.save)}?.disabled && window.routingGroupsQA.state().groups.length===1`, 'deleted group saved')
  results.push('groups can be disabled and deleted')

  await js('window.routingGroupsQA.failFree(true)')
  await js(`location.hash='/'`)
  await waitFor(`!document.querySelector('[data-routing-groups-ready]')`, 'left the page')
  await js(`location.hash='/connections/models?tab=groups'`)
  await waitFor(`document.querySelector('[data-routing-groups-ready="true"]') && document.body.textContent.includes(${JSON.stringify(en.candidatesFailed)})`, 'candidate failure visible')
  assert.ok(await js(`document.querySelectorAll('#routing-group-candidates option').length === 3`), 'configured candidates survive an offline free catalogue')
  results.push('an offline free catalogue is reported and configured candidates remain')

  await click(button(en.add))
  await waitFor(newGroup, 'second new group')
  await type(`(${newGroup}).querySelector('input[aria-label="${en.memberCandidate}"]')`, 'organization/a-very-long-model-name-for-wrapping-checks-128k')
  await enter(`(${newGroup}).querySelector('input[aria-label="${en.memberCandidate}"]')`)
  await window.webContents.insertCSS('*,*::before,*::after{transition:none!important;animation:none!important}')
  for (const theme of ['light', 'dark']) {
    await js(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`)
    for (const width of [1280, 760, 390]) {
      window.setSize(width, 1050); await delay(350)
      const overflow = await js(`document.documentElement.scrollWidth > innerWidth + 1 || [...document.querySelectorAll('main')].some(el=>el.scrollWidth > el.clientWidth + 1)`)
      assert.equal(overflow, false, `Document overflows at ${width}px ${theme}`)
      const clipped = await js(`[...document.querySelectorAll('[data-routing-groups-ready] .glass-card button')].filter(el=>{const r=el.getBoundingClientRect();const p=el.closest('.glass-card').getBoundingClientRect();return r.width>0&&(r.left<p.left-1||r.right>p.right+1)}).map(el=>el.textContent.trim()||el.getAttribute('aria-label'))`)
      assert.deepEqual(clipped, [], `Clipped controls at ${width}px ${theme}`)
      await js(`(${newGroup}).scrollIntoView({block:'start',behavior:'instant'})`)
      await screenshot(`routing-groups-${theme}-${width}.png`)
    }
  }
  window.setSize(1280, 1050); await delay(200)
  const unnamed = await js(`[...document.querySelectorAll('[data-routing-groups-ready] input,[data-routing-groups-ready] [role=switch],[data-routing-groups-ready] [role=combobox],[data-routing-groups-ready] button')].filter(el=>!el.getAttribute('aria-label')&&!el.labels?.length&&!el.textContent.trim()).map(el=>el.outerHTML.slice(0,200))`)
  assert.deepEqual(unnamed, [])
  results.push('light/dark at 1280, 760 and 390px: no overflow or clipped controls; every control is named')

  await click(`document.querySelector('button[title="Switch to Chinese"]')`)
  await waitFor(`document.body.textContent.includes(${JSON.stringify(zh.title)}) && document.body.textContent.includes(${JSON.stringify(zh.addMember)})`, 'Chinese labels')
  await js(`document.documentElement.dataset.theme='light'`)
  await screenshot('routing-groups-zh.png')
  results.push('Chinese labels render')

  assert.deepEqual(errors, [])
  fs.writeFileSync(path.join(output, 'routing-groups-ui-results.json'), JSON.stringify({ results, errors }, null, 2))
  console.log(JSON.stringify({ results, errors }, null, 2))
  clearTimeout(timeout)
  app.quit()
}).catch(async error => {
  if (window && !window.isDestroyed()) await screenshot('routing-groups-ui-failure.png').catch(() => {})
  console.error(error)
  app.exit(1)
})
