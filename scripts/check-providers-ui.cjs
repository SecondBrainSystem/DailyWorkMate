// Providers page: web accounts and official APIs in separate tabs, adding an official API key, the preset picker
// (groups, notes, search), regions and plans, request headers, key-optional local servers and API provider settings,
// in light and dark themes and at narrow widths. Isolated fixture; the presets are the real ones.
// Run after `npm run build`: node_modules/electron/dist/electron.exe scripts/check-providers-ui.cjs
const { app, BrowserWindow, ipcMain } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const esbuild = require('esbuild')
const root = path.resolve(__dirname, '..')
const output = path.join(root, 'tmp', 'qa')
fs.mkdirSync(output, { recursive: true })
app.setPath('userData', fs.mkdtempSync(path.join(root, 'tmp', 'providers-ui-')))

// The fixture's API mock and the assertions below read the presets from the real source.
function loadPresets() {
  const { outputFiles } = esbuild.buildSync({ entryPoints: [path.join(root, 'src/shared/apiProviders.ts')], bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent' })
  const module = { exports: {} }
  new Function('module', 'exports', 'require', outputFiles[0].text)(module, module.exports, require)
  return { presets: JSON.parse(JSON.stringify(module.exports.API_PRESETS)), custom: module.exports.CUSTOM_API_PRESET }
}
const { presets, custom: CUSTOM } = loadPresets()
ipcMain.on('providers-qa:presets', event => { event.returnValue = presets })
const preset = id => { const found = presets.find(item => item.id === id); assert.ok(found, 'preset ' + id); return found }

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let window
const errors = []
const results = []
const js = code => window.webContents.executeJavaScript(code, true)
async function waitFor(code, label, timeout = 15000) {
  const end = Date.now() + timeout
  while (!(await js(code))) { if (Date.now() > end) throw new Error('Timed out: ' + label); await sleep(80) }
}
const button = text => `[...document.querySelectorAll('button')].find(el => el.textContent.trim().startsWith(${JSON.stringify(text)}))`
const dialog = `document.querySelector('[role="dialog"]')`
const inDialog = selector => `${dialog}?.querySelector(${JSON.stringify(selector)})`
// Radix tabs switch on mousedown, as a real click does; a synthetic click() alone does not.
async function tab(id) { await waitFor(`!!document.querySelector('[data-provider-section="${id}"]')`, 'tab ' + id); await js(`document.querySelector('[data-provider-section="${id}"]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`); await sleep(150) }
async function click(code) { await waitFor(`!!(${code}) && !(${code}).disabled`, 'clickable ' + code.slice(0, 80)); await js(`(${code}).click()`); await sleep(120) }
async function type(selector, value) {
  await waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, 'input ' + selector)
  await js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  await sleep(60)
}
async function shot(name) { await sleep(300); fs.writeFileSync(path.join(output, name), (await window.webContents.capturePage(undefined, { stayHidden: true })).toPNG()) }
const cards = `[...document.querySelectorAll('h3')].map(el => el.textContent.trim())`
const calls = 'window.providersQA.calls()'
const lastCall = async operation => (await js(calls)).filter(call => call.operation === operation).at(-1)
const submitDisabled = `${dialog}.querySelector('button[type="submit"]').disabled`
const dialogClosed = `!document.querySelector('[role="dialog"]')`

async function openPicker() {
  await click(button('Add official API'))
  await waitFor(`!!document.querySelector('[data-api-kind]')`, 'preset groups')
}
async function openPreset(id) {
  await openPicker()
  await click(`document.querySelector('[data-api-preset="${id}"]')`)
  await waitFor(`!!document.querySelector('#api-key')`, 'key form of ' + id)
}
async function openAdvanced() { await js(`document.querySelector('[data-api-advanced]').open = true`); await sleep(120) }
/** The dialog's own close (X) button. */
async function closeDialog() { await click(`[...${dialog}.querySelectorAll('button')].find(el => el.textContent.trim() === 'Close')`); await waitFor(dialogClosed, 'dialog closed') }
async function cancelDialog() { await click(`[...${dialog}.querySelectorAll('button')].find(el => el.textContent.trim() === 'Cancel')`); await waitFor(dialogClosed, 'dialog closed') }
/** Opens a provider card's menu (Radix opens it on pointerdown) and its settings dialog. */
async function openSettingsFromCard(name, id) {
  await js(`(() => {
    let el = [...document.querySelectorAll('h3')].find(item => item.textContent.trim() === ${JSON.stringify(name)})
    while (el && !el.querySelector('button[aria-label="Actions"]')) el = el.parentElement
    el.querySelector('button[aria-label="Actions"]').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }))
  })()`)
  await click(`document.querySelector('[data-api-settings-open="${id}"]')`)
  await waitFor(`!!document.querySelector('[data-api-settings="${id}"]')`, 'settings of ' + id)
}
/** The dialog stays inside the window and nothing in it scrolls sideways. */
async function assertFits(label) {
  const box = await js(`(() => {
    const el = ${dialog}; const rect = el.getBoundingClientRect()
    const wide = [el, ...el.querySelectorAll('*')].filter(item => item.scrollWidth > item.clientWidth + 1 && ['auto', 'scroll'].includes(getComputedStyle(item).overflowX)).map(item => item.className)
    return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: innerWidth, height: innerHeight, wide }
  })()`)
  assert.ok(box.left >= -1 && box.right <= box.width + 1 && box.top >= -1 && box.bottom <= box.height + 1, label + ' fits the window ' + JSON.stringify(box))
  assert.deepEqual(box.wide, [], label + ' has no sideways scrolling')
}

app.whenReady().then(async () => {
  window = new BrowserWindow({ show: false, width: 1360, height: 900, webPreferences: { offscreen: true, preload: path.join(root, 'tests/renderer/fixtures/providers-preload.cjs'), contextIsolation: true, backgroundThrottling: false, additionalArguments: process.argv.filter(arg => arg.startsWith('--providers-qa')) } })
  window.webContents.on('console-message', (_event, level, message) => { if (level >= 3 && !message.includes('Content Security Policy')) errors.push(message) })
  await window.loadFile(path.join(root, 'out/renderer/index.html'), { hash: '/providers' })
  await waitFor(`!!document.querySelector('[data-provider-section="web"]')`, 'provider tabs')
  await js(`localStorage.removeItem('dailyworkmate.providers.section')`)
  assert.deepEqual(await js(cards), ['DeepSeek'], 'web tab lists web providers only; Ollama nodes stay on their page')
  assert.match(await js(`document.querySelector('[data-provider-section="api"]').textContent`), /Official APIs · 0/)

  await tab('api')
  await waitFor(`document.body.textContent.includes('No official APIs yet')`, 'API empty state')
  await shot('providers-api-empty.png')
  await click(button('Add official API'))
  await waitFor(`!!document.querySelector('[data-api-preset="deepseek"]')`, 'preset grid')
  for (const id of ['openai', 'anthropic', 'gemini', 'deepseek', 'zhipu', 'moonshot', 'qwen', 'minimax', 'xai', 'openai-compatible']) assert.ok(await js(`!!document.querySelector('[data-api-preset="${id}"]')`), id)
  await shot('providers-api-presets.png')

  // A rejected key keeps the form open with the vendor's message.
  await click(`document.querySelector('[data-api-preset="deepseek"]')`)
  await waitFor(`!!document.querySelector('#api-key')`, 'key form')
  assert.ok(await js(`!!${inDialog('[data-required-mark]')} && document.querySelector('#api-key').required`), 'a vendor key is marked required')
  await click(button('Get an API key'))
  assert.equal((await js(calls)).at(-1).url, 'https://platform.deepseek.com/api_keys')
  await type('#api-key', 'sk-bad')
  await click(button('Verify and add'))
  await waitFor(`!!document.querySelector('[role="dialog"] [role="alert"]')`, 'key error')
  assert.match(await js(`document.querySelector('[role="dialog"] [role="alert"]').textContent`), /^The API key was rejected \(HTTP 401\): Authentication Fails/)

  await type('#api-key', 'sk-good-1234')
  await shot('providers-api-key.png')
  await click(button('Verify and add'))
  await waitFor(`!document.querySelector('[role="dialog"]') && ${cards}.includes('DeepSeek')`, 'API provider added')
  assert.deepEqual((await lastCall('addApiProvider')).input, { presetId: 'deepseek', regionId: 'global', apiKey: 'sk-good-1234' })
  await waitFor(`document.body.textContent.includes('Added DeepSeek') && document.body.textContent.includes('3 models available') && document.body.textContent.includes('deepseek-v4-flash')`, 'added toast names models shared with the web provider')
  assert.match(await js(`document.querySelector('[data-provider-section="api"]').textContent`), /Official APIs · 1/)
  assert.ok(await js(`[...document.querySelectorAll('h3')].some(el => el.textContent.trim() === 'DeepSeek' && el.parentElement.textContent.includes('API'))`), 'card shows the API badge')
  assert.ok(await js(`document.body.textContent.includes('API Key') && document.body.textContent.includes('api.deepseek.com')`))
  await shot('providers-api-list.png')

  // The vendor already set up: the dialog says so and adds the key to it.
  await click(button('Add official API'))
  await waitFor(`!!document.querySelector('[data-api-preset="deepseek"]')`, 'preset grid again')
  assert.match(await js(`document.querySelector('[data-api-preset="deepseek"]').textContent`), /Added/)
  await click(`document.querySelector('[data-api-preset="deepseek"]')`)
  await waitFor(`document.querySelector('[role="dialog"]').textContent.includes('Already set up')`, 'existing vendor notice')
  await type('#api-key', 'sk-second')
  await click(button('Verify and add'))
  await waitFor(`document.body.textContent.includes('Added another API key to DeepSeek')`, 'second key added')
  await waitFor(dialogClosed, 'dialog closed after second key')
  results.push('web/API tabs, rejected key message, add and add-another-key with shared-model notice')

  // Picker: every preset, grouped by kind in data order with the custom entry last; notes in the UI language; search.
  await openPicker()
  const kinds = [...new Set(['vendor', 'relay', 'local', ...presets.map(item => item.kind)])]
  const expectedGroups = [
    ...kinds.map(kind => ({ kind, ids: presets.filter(item => item.kind === kind && item.id !== CUSTOM).map(item => item.id) })),
    { kind: 'custom', ids: presets.filter(item => item.id === CUSTOM).map(item => item.id) },
  ].filter(group => group.ids.length)
  const shownGroups = await js(`[...document.querySelectorAll('[data-api-kind]')].map(section => ({ kind: section.dataset.apiKind, ids: [...section.querySelectorAll('[data-api-preset]')].map(el => el.dataset.apiPreset) }))`)
  assert.deepEqual(shownGroups, expectedGroups, 'presets grouped by kind, straight from the data')
  assert.deepEqual(await js(`[...document.querySelectorAll('[data-api-kind] h3')].map(el => el.textContent.replace(/\\s*·.*$/, '').trim())`),
    expectedGroups.map(group => ({ vendor: 'Model makers', relay: 'Relays and aggregators', local: 'Local servers', custom: 'Custom' })[group.kind] ?? group.kind))
  const noted = presets.filter(item => item.note)
  for (const item of noted) assert.ok(await js(`document.querySelector('[data-api-preset="${item.id}"]').textContent.includes(${JSON.stringify(item.note.en)})`), 'English note of ' + item.id)
  // Presets with a display name show it in the UI language and are found by either name.
  const named = presets.filter(item => item.displayName)
  for (const item of named) assert.equal(await js(`document.querySelector('[data-api-preset="${item.id}"] .font-medium').textContent`), item.displayName.en, 'English name of ' + item.id)
  for (const item of named) for (const query of [item.displayName.en, item.displayName.zh]) {
    await type('[data-api-search]', query)
    await waitFor(`!!document.querySelector('[data-api-preset="${item.id}"]')`, 'search by ' + query)
  }
  await type('[data-api-search]', '')
  const searchText = item => [item.name, item.id, item.note?.zh, item.note?.en, ...item.regions.flatMap(region => [region.label, new URL(region.baseUrl).host])].filter(Boolean).join('\n').toLowerCase()
  await type('[data-api-search]', 'Token Plan')
  const expectedFound = expectedGroups.flatMap(group => group.ids).filter(id => id !== CUSTOM && ['token', 'plan'].every(word => searchText(preset(id)).includes(word)))
  assert.ok(expectedFound.length > 1)
  await waitFor(`[...document.querySelectorAll('[data-api-preset]')].length === ${expectedFound.length}`, 'search narrows the picker')
  assert.deepEqual(await js(`[...document.querySelectorAll('[data-api-preset]')].map(el => el.dataset.apiPreset)`), expectedFound)
  await type('[data-api-search]', 'no-such-provider')
  await waitFor(`!!${inDialog('[data-api-no-match]')}`, 'no-match message')
  assert.match(await js(`${inDialog('[data-api-no-match]')}.textContent`), /No provider matches “no-such-provider”/)
  await type('[data-api-search]', '')
  await waitFor(`[...document.querySelectorAll('[data-api-preset]')].length === ${presets.length}`, 'search cleared')
  await closeDialog()
  results.push(`picker shows all ${presets.length} presets in ${expectedGroups.length} groups with ${noted.length} notes${presets.some(item => item.id === 'cline') ? ' (Cline included)' : ''}; search and no-match; display names (${named.map(item => item.id).join(', ') || 'none'}) in both languages`)

  // Regions: a plan region gets its own provider (api-<preset>-<region>), the default region then gets api-<preset>.
  const zhipu = preset('zhipu')
  const plan = zhipu.regions.find(region => region.plan)
  await openPreset('zhipu')
  assert.deepEqual(await js(`[...document.querySelectorAll('[data-api-region]')].map(el => [el.value, el.checked])`), zhipu.regions.map((region, index) => [region.id, index === 0]))
  assert.equal(await js(`${inDialog('[data-api-regions] legend')}.textContent`), 'Region')
  assert.equal(await js(`!!${inDialog('[data-api-plan-hint]')}`), false, 'no plan hint on a pay-as-you-go region')
  await click(`document.querySelector('[data-api-region="${plan.id}"]')`)
  await waitFor(`!!${inDialog('[data-api-plan-hint]')}`, 'plan hint')
  assert.equal(await js(`${inDialog('[data-api-plan-hint]')}.textContent`), 'Plan keys only work at plan endpoints.')
  await openAdvanced()
  assert.equal(await js(`document.querySelector('#api-base-override').value`), plan.baseUrl)
  assert.equal(await js(`document.querySelector('#api-anthropic-url').value`), plan.anthropicBaseUrl ?? '')
  assert.equal(await js(`document.querySelector('#api-responses-url').value`), plan.responsesBaseUrl ?? '')
  await type('#api-key', 'sk-zhipu-plan')
  await shot('providers-api-region.png')
  await click(button('Verify and add'))
  const planName = `${zhipu.name} · ${plan.label}`
  await waitFor(`${dialogClosed} && ${cards}.includes(${JSON.stringify(planName)})`, 'plan provider added')
  assert.deepEqual((await lastCall('addApiProvider')).input, { presetId: 'zhipu', regionId: plan.id, apiKey: 'sk-zhipu-plan' })
  assert.ok(await js(`!!providersQA.provider('api-zhipu-${plan.id}')`), 'the main process chose the plan provider id')
  assert.ok(await js(`document.body.textContent.includes(${JSON.stringify('Added ' + planName)})`), 'toast names the plan')

  // Default region of the same preset, with request headers checked as the main process does.
  await openPreset('zhipu')
  assert.ok(await js(`document.querySelector('[data-api-region="${plan.id}"]').closest('label').textContent.includes('Added')`), 'the plan region is marked as added')
  assert.ok(await js(`document.querySelector('[data-api-region="${zhipu.regions[0].id}"]').checked && !${dialog}.textContent.includes('Already set up')`), 'the default region is a new provider')
  await openAdvanced()
  await click(`${inDialog('[data-header-add]')}`)
  await type('[data-header-row="0"] [data-header-name]', 'bad header')
  await waitFor(`${inDialog('[data-header-problem]')}?.textContent.startsWith('Header names can only contain')`, 'invalid name rejected')
  await type('#api-key', 'sk-zhipu-cn')
  assert.ok(await js(submitDisabled), 'an invalid header blocks the submit')
  await type('[data-header-row="0"] [data-header-name]', 'Host')
  await waitFor(`${inDialog('[data-header-problem]')}?.textContent === 'Host is set automatically and cannot be changed'`, 'Host rejected')
  await type('[data-header-row="0"] [data-header-name]', 'X-Team')
  await type('[data-header-row="0"] [data-header-value]', 'alpha')
  await click(`${inDialog('[data-header-add]')}`)
  await type('[data-header-row="1"] [data-header-name]', 'x-team')
  await waitFor(`${inDialog('[data-header-row="1"] [data-header-problem]')}?.textContent === 'x-team appears more than once'`, 'duplicate rejected')
  await click(`${inDialog('[data-header-row="1"] button[aria-label^="Remove header"]')}`)
  await waitFor(`!${inDialog('[data-header-problem]')} && !${submitDisabled}`, 'valid headers')
  await shot('providers-api-headers.png')
  await click(button('Verify and add'))
  await waitFor(`${dialogClosed} && ${cards}.includes(${JSON.stringify(zhipu.name)})`, 'default region provider added')
  assert.deepEqual((await lastCall('addApiProvider')).input, { presetId: 'zhipu', regionId: zhipu.regions[0].id, apiKey: 'sk-zhipu-cn', headers: { 'X-Team': 'alpha' } })
  assert.deepEqual(await js(`providersQA.provider('api-zhipu').headers`), { 'X-Team': 'alpha' })
  assert.equal(await lastCall('updateApiProvider'), undefined, 'preset addresses need no update')
  assert.ok(await js(`document.body.textContent.includes('Official APIs · 3')`))
  results.push('region switch with plan hint; plan and default regions become two providers; header name, Host, duplicate and removal checks')

  // Documented headers are one click away; an address that differs from the preset is saved after the key.
  const openrouter = preset('openrouter')
  assert.ok(openrouter.headerHints?.length, 'openrouter documents headers')
  await openPreset('openrouter')
  await openAdvanced()
  const hint = openrouter.headerHints[0]
  await click(`${inDialog(`[data-header-hint="${hint}"]`)}`)
  assert.equal(await js(`document.querySelector('[data-header-row="0"] [data-header-name]').value`), hint)
  assert.equal(await js(`document.activeElement === document.querySelector('[data-header-row="0"] [data-header-value]')`), true, 'the value of a suggested header gets the focus')
  assert.equal(await js(`!!${inDialog(`[data-header-hint="${hint}"]`)}`), false, 'a suggested header is offered once')
  await type('[data-header-row="0"] [data-header-value]', 'https://chat2api.test')
  assert.equal(await js(`document.querySelector('#api-anthropic-url').value`), openrouter.regions[0].anthropicBaseUrl ?? '')
  await type('#api-responses-url', 'ftp://example.test')
  await waitFor(`${dialog}.textContent.includes('Enter an address that starts with https:// or http://')`, 'bad address rejected')
  await type('#api-responses-url', 'https://openrouter.ai/api/v1')
  await type('#api-key', 'sk-or-1')
  await click(button('Verify and add'))
  await waitFor(`${dialogClosed} && ${cards}.includes('OpenRouter')`, 'openrouter added')
  assert.deepEqual((await lastCall('addApiProvider')).input.headers, { [hint]: 'https://chat2api.test' })
  assert.deepEqual((await lastCall('updateApiProvider')).update, { providerId: 'api-openrouter', responsesBaseUrl: 'https://openrouter.ai/api/v1' })
  assert.equal(await js(`providersQA.provider('api-openrouter').apiResponsesEndpoint`), 'https://openrouter.ai/api/v1')
  results.push('suggested header, address override saved through updateApiProvider')

  // Local servers: the key may be left empty, once per provider.
  const local = presets.find(item => item.keyOptional)
  await openPreset(local.id)
  assert.ok(await js(`!${inDialog('[data-required-mark]')} && !!${inDialog('[data-key-optional]')} && !document.querySelector('#api-key').required && !${submitDisabled}`), 'no required mark, empty key allowed')
  assert.ok(await js(`${dialog}.textContent.includes(${JSON.stringify(local.note.en)})`), 'note under the name')
  assert.ok(await js(`!!${button('Open website')}`))
  await shot('providers-api-local.png')
  await click(button('Verify and add'))
  await waitFor(`${dialogClosed} && ${cards}.includes(${JSON.stringify(local.name)})`, 'local server added')
  assert.deepEqual(await js(`providersQA.accounts('api-${local.id}').map(account => account.apiKey)`), [''])
  await openPreset(local.id)
  assert.ok(await js(`${dialog}.textContent.includes('Already set up')`))
  await click(button('Verify and add'))
  await waitFor(`!!${inDialog('[role="alert"]')}`, 'second keyless account refused')
  assert.equal(await js(`${inDialog('[role="alert"]')}.textContent`), 'An account without a key has already been added')
  await cancelDialog()
  results.push(`key-optional ${local.name}: no required mark, keyless account added once`)

  // A provider added elsewhere (the page list is stale): the main process refuses other headers, and the page says so.
  const groq = preset('groq')
  await js(`providersQA.seedProvider(${JSON.stringify({ id: 'api-groq', name: groq.name, type: 'custom', authType: 'token', apiEndpoint: groq.regions[0].baseUrl, headers: { 'X-Org': 'a' }, enabled: true, createdAt: 1, updatedAt: 1, supportedModels: ['groq-chat'], upstreamKind: 'api', apiPreset: 'groq', apiProtocol: 'openai', apiRegion: groq.regions[0].id })})`)
  await openPreset('groq')
  assert.ok(await js(`!${dialog}.textContent.includes('Already set up')`))
  await openAdvanced()
  await click(`${inDialog('[data-header-add]')}`)
  await type('[data-header-row="0"] [data-header-name]', 'X-Org')
  await type('[data-header-row="0"] [data-header-value]', 'b')
  await type('#api-key', 'gsk-2')
  await click(button('Verify and add'))
  await waitFor(`!!${inDialog('[role="alert"]')}`, 'header conflict reported')
  assert.equal(await js(`${inDialog('[role="alert"]')}.textContent`), 'This provider is already set up. Change its request headers in the provider settings.')
  await cancelDialog()

  // A known provider: the add dialog sends no headers and links to its settings instead.
  await openPreset('deepseek')
  await openAdvanced()
  assert.ok(await js(`!!${inDialog('[data-api-existing-settings]')} && !${inDialog('[data-header-editor]')}`), 'settings link instead of the header editor')
  await click(`${inDialog('[data-api-existing-settings] button')}`)
  await waitFor(`!!document.querySelector('[data-api-settings="api-deepseek"]') && !document.querySelector('[data-api-dialog]')`, 'add dialog hands over to the settings')
  await cancelDialog()
  results.push('header conflict from the main process shown; existing provider links to its settings')

  // Settings from the card menu: headers and addresses, checked before saving.
  const deepseek = preset('deepseek').regions[0]
  await openSettingsFromCard('DeepSeek', 'api-deepseek')
  assert.ok(await js(`${dialog}.textContent.includes('https://api.deepseek.com')`), 'chat address shown')
  assert.equal(await js(`document.querySelector('#api-settings-anthropic').value`), deepseek.anthropicBaseUrl)
  assert.equal(await js(`document.querySelector('#api-settings-responses').value`), deepseek.responsesBaseUrl ?? '')
  assert.ok(await js(`${inDialog('[data-api-settings-save]')}.disabled`), 'nothing to save yet')
  await click(`${inDialog('[data-header-add]')}`)
  await type('[data-header-row="0"] [data-header-name]', 'Connection')
  await waitFor(`${inDialog('[data-header-problem]')}?.textContent === 'Connection is set automatically and cannot be changed'`, 'Connection rejected')
  assert.ok(await js(`${inDialog('[data-api-settings-save]')}.disabled`))
  await type('[data-header-row="0"] [data-header-name]', 'X-Trace')
  await type('[data-header-row="0"] [data-header-value]', '1')
  await type('#api-settings-anthropic', '')
  await waitFor(`!!document.querySelector('[data-address-restore="api-settings-anthropic"]')`, 'restore offered')
  await click(`document.querySelector('[data-address-restore="api-settings-anthropic"]')`)
  assert.equal(await js(`document.querySelector('#api-settings-anthropic').value`), deepseek.anthropicBaseUrl)
  await type('#api-settings-anthropic', '')
  await type('#api-settings-responses', 'not an address')
  await waitFor(`${inDialog('[data-api-settings-save]')}.disabled && ${dialog}.textContent.includes('Enter an address that starts with')`, 'bad address blocks saving')
  await type('#api-settings-responses', deepseek.responsesBaseUrl ?? '')
  await shot('providers-api-settings.png')
  await click(`${inDialog('[data-api-settings-save]')}`)
  await waitFor(`${dialogClosed} && document.body.textContent.includes('Saved DeepSeek settings')`, 'settings saved')
  assert.deepEqual((await lastCall('updateApiProvider')).update, { providerId: 'api-deepseek', headers: { 'X-Trace': '1' }, anthropicBaseUrl: null })
  assert.deepEqual(await js(`(() => { const provider = providersQA.provider('api-deepseek'); return [provider.headers, provider.apiAnthropicEndpoint ?? null] })()`), [{ 'X-Trace': '1' }, null])
  await openSettingsFromCard('DeepSeek', 'api-deepseek')
  assert.deepEqual(await js(`[document.querySelector('[data-header-row="0"] [data-header-name]').value, document.querySelector('[data-header-row="0"] [data-header-value]').value, document.querySelector('#api-settings-anthropic').value]`), ['X-Trace', '1', ''])
  await cancelDialog()
  results.push('settings opened from the card menu; header and address checks; update sent and shown again')

  // Light and dark themes, wide to narrow. A preset with long plan labels and no provider yet, so the full form shows.
  const stepfun = preset('stepfun')
  const stepPlan = stepfun.regions.find(region => region.plan)
  for (const theme of ['light', 'dark']) {
    await js(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`)
    for (const width of [1360, 760, 390]) {
      window.setSize(width, 900); await sleep(250)
      const page = await js(`(() => { const el = document.querySelector('.app-content'); return { scroll: el.scrollWidth, width: el.clientWidth } })()`)
      assert.ok(page.scroll <= page.width + 1, `page fits at ${theme} ${width} ` + JSON.stringify(page))
      // Card titles wrap instead of running under the status pill and switch.
      const overlaps = await js(`[...document.querySelectorAll('.app-content h3')].filter(title => { const card = title.closest('.rounded-xl, [class*="card"]') || title.parentElement; const pill = [...(card?.querySelectorAll('span.rounded-full') || [])].find(el => el.textContent.trim() && !title.contains(el)); if (!pill) return false; const a = title.getBoundingClientRect(), b = pill.getBoundingClientRect(); return a.right > b.left + 1 && a.left < b.right - 1 && a.bottom > b.top + 1 && a.top < b.bottom - 1 }).map(title => title.textContent.trim())`)
      assert.deepEqual(overlaps, [], `card titles clear of the status at ${theme} ${width}`)
      // Card statistics: every label and value is whole and apart from its neighbours and the Accounts button.
      const crowded = await js(`[...document.querySelectorAll('[data-provider-stats]')].flatMap(stats => {
        const items = [...stats.children]
        const button = stats.parentElement.querySelector(':scope > button')
        const boxes = [...items.flatMap(item => [...item.children]), ...(button ? [button] : [])]
        const cut = boxes.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => 'cut:' + el.textContent.trim())
        const hit = (a, b) => a.right > b.left + 1 && a.left < b.right - 1 && a.bottom > b.top + 1 && a.top < b.bottom - 1
        const clash = []
        const blocks = [...items, ...(button ? [button] : [])]
        blocks.forEach((a, i) => blocks.slice(i + 1).forEach(b => { if (hit(a.getBoundingClientRect(), b.getBoundingClientRect())) clash.push('overlap:' + a.textContent.trim() + '|' + b.textContent.trim()) }))
        const gaps = items.slice(1).filter((item, i) => Math.abs(item.getBoundingClientRect().top - items[i].getBoundingClientRect().top) < 1 && item.getBoundingClientRect().left - items[i].getBoundingClientRect().right < 8).map(item => 'tight:' + item.textContent.trim())
        return [...cut, ...clash, ...gaps]
      })`)
      assert.deepEqual(crowded, [], `card statistics readable at ${theme} ${width}`)
      await shot(`providers-api-${theme}-${width}-list.png`)
      await openPicker()
      await assertFits(`picker ${theme} ${width}`)
      await shot(`providers-api-${theme}-${width}-picker.png`)
      await click(`document.querySelector('[data-api-preset="stepfun"]')`)
      await waitFor(`!!document.querySelector('#api-key')`, 'stepfun form')
      await click(`document.querySelector('[data-api-region="${stepPlan.id}"]')`)
      await openAdvanced()
      await click(`${inDialog('[data-header-add]')}`)
      await assertFits(`form ${theme} ${width}`)
      await shot(`providers-api-${theme}-${width}-form.png`)
      await cancelDialog()
      await openSettingsFromCard('DeepSeek', 'api-deepseek')
      await assertFits(`settings ${theme} ${width}`)
      await shot(`providers-api-${theme}-${width}-settings.png`)
      await cancelDialog()
    }
  }
  window.setSize(1360, 900); await sleep(200)
  results.push('light and dark at 1360, 760 and 390 px: page, list, picker, form and settings fit without sideways scrolling; card titles clear of the status')

  await tab('web')
  await waitFor(`${cards}.length === 1`, 'back to web tab')
  await window.reload()
  await waitFor(`!!document.querySelector('[data-provider-section="api"][data-state="inactive"]')`, 'tab choice survives reload')

  // Chinese UI: group names, notes, plan wording and the optional key follow the language.
  await js(`sessionStorage.setItem('providersQA.language', 'zh-CN')`)
  await window.reload()
  await waitFor(`!!document.querySelector('[data-provider-section="api"]')`, 'provider tabs (zh)')
  await tab('api')
  await click(button('添加官方 API'))
  await waitFor(`!!document.querySelector('[data-api-kind]')`, 'preset groups (zh)')
  assert.deepEqual(await js(`[...document.querySelectorAll('[data-api-kind] h3')].map(el => el.textContent.replace(/\\s*·.*$/, '').trim())`),
    expectedGroups.map(group => ({ vendor: '模型厂商', relay: '中转与聚合', local: '本地服务', custom: '自定义' })[group.kind] ?? group.kind))
  for (const item of noted) assert.ok(await js(`document.querySelector('[data-api-preset="${item.id}"]').textContent.includes(${JSON.stringify(item.note.zh)})`), 'Chinese note of ' + item.id)
  for (const item of named) assert.equal(await js(`document.querySelector('[data-api-preset="${item.id}"] .font-medium').textContent`), item.displayName.zh, 'Chinese name of ' + item.id)
  const planPreset = presets.find(item => item.regionLabel === 'plan' && item.regions[0]?.plan)
  await click(`document.querySelector('[data-api-preset="${planPreset.id}"]')`)
  await waitFor(`!!document.querySelector('#api-key')`, 'plan preset form (zh)')
  assert.equal(await js(`${inDialog('[data-api-regions] legend')}.textContent`), '套餐')
  assert.equal(await js(`${inDialog('[data-api-plan-hint]')}.textContent`), '套餐 Key 只能用于套餐地址。')
  if (planPreset.note) assert.ok(await js(`${dialog}.textContent.includes(${JSON.stringify(planPreset.note.zh)})`))
  await shot('providers-api-zh-plan.png')
  await click(`[...${dialog}.querySelectorAll('button')].find(el => el.getAttribute('aria-label') === '返回')`)
  await waitFor(`!!document.querySelector('[data-api-kind]')`, 'back to the picker (zh)')
  await js(`sessionStorage.removeItem('providersQA.language')`)
  results.push(`Chinese: group names, notes, “套餐” label and plan hint (${planPreset.id})`)

  assert.deepEqual(errors, [])
  console.log('PASS: ' + results.join('; '))
}).catch(async error => { console.error(error); if (window) await shot('providers-ui-failure.png').catch(() => {}); process.exitCode = 1 }).finally(() => app.exit(process.exitCode || 0))
