import test, { before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const output = path.resolve('tmp/qa/config-stores.mjs')
let module, config, writes, fail, values
before(async () => {
  values = new Map()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) } })
  globalThis.window = { localStorage: globalThis.localStorage }
  await mkdir(path.dirname(output), { recursive: true })
  await build({
    stdin: { contents: "export { useProxyStore } from './src/renderer/src/stores/proxyStore.ts'; export { useSettingsStore, syncThemeAcrossWindows, syncThemeToMain, themeFromPersistedSettings } from './src/renderer/src/stores/settingsStore.ts'; export { DEFAULT_CONFIG } from './src/main/store/types.ts'", resolveDir: process.cwd() },
    outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external',
    plugins: [{ name: 'isolate-ui', setup(builder) {
      builder.onResolve({ filter: /^@\/(i18n|hooks\/use-toast)$/ }, args => ({ path: args.path, namespace: 'qa' }))
      builder.onLoad({ filter: /.*/, namespace: 'qa' }, () => ({ contents: "export default { changeLanguage: async value => { globalThis.qaLanguage = value }, t: value => value }; export const toast = () => {}" }))
    } }],
  })
  module = await import(pathToFileURL(output))
})
after(async () => { delete globalThis.window; delete globalThis.localStorage; await rm(output, { force: true }) })
beforeEach(() => {
  config = structuredClone(module.DEFAULT_CONFIG)
  writes = []; fail = false; values.clear()
  globalThis.window = { localStorage: globalThis.localStorage, electronAPI: {
    config: { get: async () => structuredClone(config), update: async updates => {
      if (fail) throw new Error('Disk write failed')
      writes.push(structuredClone(updates)); config = { ...config, ...updates }; return true
    } },
    store: { get: async () => structuredClone(config), set: async (_key, value) => {
      if (fail) throw new Error('Disk write failed')
      writes.push(structuredClone(value)); config = structuredClone(value)
    } },
  } }
  module.useProxyStore.setState({ appConfig: null, isLoading: false, error: null })
  module.useSettingsStore.setState({ config: null })
})

test('proxy save patches the authoritative config without overwriting newer API keys', async () => {
  await module.useProxyStore.getState().fetchAppConfig()
  config = { ...config, enableApiKey: true, apiKeys: [{ id: 'new', key: 'new-secret', enabled: true }] }
  assert.equal(await module.useProxyStore.getState().saveAppConfig({ retryCount: 1 }), true)
  assert.deepEqual(writes, [{ retryCount: 1 }])
  assert.equal(config.enableApiKey, true)
  assert.equal(config.apiKeys[0].id, 'new')
  assert.equal(module.useProxyStore.getState().appConfig.apiKeys[0].id, 'new')
})

test('settings save before initial fetch persists and reports success', async () => {
  assert.equal(await module.useSettingsStore.getState().updateConfig({ enableApiKey: true }), true)
  assert.equal(config.enableApiKey, true)
  assert.equal(module.useSettingsStore.getState().config.enableApiKey, true)
})

test('settings reports failure and retains the last confirmed configuration', async () => {
  await module.useSettingsStore.getState().fetchConfig()
  fail = true
  assert.equal(await module.useSettingsStore.getState().updateConfig({ enableApiKey: true }), false)
  assert.equal(module.useSettingsStore.getState().config.enableApiKey, false)
})

test('tray and logging settings reach the main process and are restored from it', async () => {
  await module.useSettingsStore.getState().fetchConfig()
  await module.useSettingsStore.getState().setMinimizeToTray(false)
  await module.useSettingsStore.getState().setLogLevel('error')
  await module.useSettingsStore.getState().setLogRetentionDays(7)
  assert.equal(config.minimizeToTray, false)
  assert.equal(config.logLevel, 'error')
  assert.equal(config.logRetentionDays, 7)
  module.useSettingsStore.getState().setConfig({ ...config, minimizeToTray: true, logLevel: 'warn' })
  assert.equal(module.useSettingsStore.getState().minimizeToTray, true)
  assert.equal(module.useSettingsStore.getState().logLevel, 'warn')
})
test('queued settings writes recover from failure without rolling back a later save', async () => {
  const update = window.electronAPI.config.update
  let active = 0, peak = 0
  window.electronAPI.config.update = async updates => {
    active++; peak = Math.max(peak, active)
    try {
      await new Promise(resolve => setTimeout(resolve, 15))
      if (updates.logLevel === 'debug') throw new Error('First write failed')
      return await update(updates)
    } finally { active-- }
  }
  await module.useSettingsStore.getState().fetchConfig()
  const first = module.useSettingsStore.getState().updateConfig({ logLevel: 'debug' })
  const second = module.useSettingsStore.getState().updateConfig({ minimizeToTray: false })
  assert.equal(module.useSettingsStore.getState().isSaving, true)
  assert.deepEqual(await Promise.all([first, second]), [false, true])
  assert.equal(peak, 1)
  assert.equal(config.logLevel, 'info')
  assert.equal(module.useSettingsStore.getState().config.minimizeToTray, false)
  assert.equal(module.useSettingsStore.getState().isSaving, false)
})

test('saving state is not persisted and stale saving flags are ignored on reload', async () => {
  module.useSettingsStore.setState({ isSaving: true })
  const stored = JSON.parse(values.get('dailyworkmate-settings'))
  assert.equal('isSaving' in stored.state, false)
  values.set('dailyworkmate-settings', JSON.stringify({ ...stored, state: { ...stored.state, isSaving: true } }))
  await module.useSettingsStore.persist.rehydrate()
  assert.equal(module.useSettingsStore.getState().isSaving, false)
})

test('a theme picked in the tray window is adopted live by the main window without resetting config', () => {
  const listeners = new Map()
  const target = { addEventListener: (type, listener) => listeners.set(type, listener), removeEventListener: type => listeners.delete(type) }
  const stop = module.syncThemeAcrossWindows(target)
  const config = { proxyPort: 1 }
  module.useSettingsStore.setState({ theme: 'light', config })
  listeners.get('storage')({ key: 'dailyworkmate-settings', newValue: JSON.stringify({ state: { theme: 'dark' }, version: 0 }) })
  assert.equal(module.useSettingsStore.getState().theme, 'dark')
  assert.equal(module.useSettingsStore.getState().config, config)
  listeners.get('storage')({ key: 'other', newValue: JSON.stringify({ state: { theme: 'light' } }) })
  listeners.get('storage')({ key: 'dailyworkmate-settings', newValue: '{broken' })
  listeners.get('storage')({ key: 'dailyworkmate-settings', newValue: JSON.stringify({ state: { theme: 'neon' } }) })
  assert.equal(module.useSettingsStore.getState().theme, 'dark')
  stop()
  assert.equal(listeners.has('storage'), false)
  assert.equal(module.themeFromPersistedSettings(null), undefined)
})

test('a language picked in the main window reaches the tray without putting back its older settings', () => {
  const listeners = new Map()
  const stop = module.syncThemeAcrossWindows({ addEventListener: (type, listener) => listeners.set(type, listener), removeEventListener: type => listeners.delete(type) })
  module.useSettingsStore.setState({ theme: 'light', language: 'zh-CN', sidebarCollapsed: false })
  const written = JSON.stringify({ state: { theme: 'light', language: 'en-US', sidebarCollapsed: true }, version: 0 })
  globalThis.qaLanguage = undefined
  listeners.get('storage')({ key: 'dailyworkmate-settings', newValue: written, storageArea: globalThis.localStorage })
  assert.equal(module.useSettingsStore.getState().language, 'en-US')
  assert.equal(globalThis.qaLanguage, 'en-US')
  assert.equal(values.get('dailyworkmate-settings'), written)
  listeners.get('storage')({ key: 'dailyworkmate-settings', newValue: JSON.stringify({ state: { language: 'xx' } }), storageArea: globalThis.localStorage })
  assert.equal(module.useSettingsStore.getState().language, 'en-US')
  stop(); delete globalThis.qaLanguage
})

test('the theme is copied to the main process only when it differs there', async () => {
  module.useSettingsStore.setState({ theme: 'dark' })
  await module.syncThemeToMain()
  await module.syncThemeToMain()
  assert.deepEqual(writes, [{ theme: 'dark' }])
  // Quick toggles are queued and read the theme when their turn comes, so they end on the last choice.
  module.useSettingsStore.setState({ theme: 'light' }); const first = module.syncThemeToMain()
  module.useSettingsStore.setState({ theme: 'dark' }); await Promise.all([first, module.syncThemeToMain()])
  assert.equal(config.theme, 'dark')
})

test('a missing bridge or a failed call leaves the theme as chosen', async () => {
  module.useSettingsStore.setState({ theme: 'dark' })
  fail = true
  await module.syncThemeToMain()
  delete globalThis.window.electronAPI
  await module.syncThemeToMain()
  assert.equal(module.useSettingsStore.getState().theme, 'dark')
})

test('a theme in an imported configuration is shown and not written back', async () => {
  module.useSettingsStore.setState({ theme: 'light' })
  assert.equal(await module.useSettingsStore.getState().updateConfig({ theme: 'dark' }), true)
  assert.equal(module.useSettingsStore.getState().theme, 'dark')
  await module.syncThemeToMain()
  assert.deepEqual(writes, [{ theme: 'dark' }])
})
