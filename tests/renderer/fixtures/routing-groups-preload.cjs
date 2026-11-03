// Mock IPC for scripts/check-routing-groups-ui.cjs (Models page, routing groups tab).
const { contextBridge } = require('electron')
localStorage.setItem('i18nextLng', 'en-US')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
let failSave = false
let failFree = false
let saves = []
let groups = [{ id: 'coding', name: 'Coding', members: ['deepseek-chat', 'kilo-free/qa/free'], strategy: 'order', enabled: true }]
let config = {
  proxyHost: '127.0.0.1', proxyPort: 11434, apiKeys: [], enableApiKey: false, theme: 'light', language: 'en-US',
  loadBalanceStrategy: 'round-robin', modelMappings: {}, modelFeatureDefaults: { vision: 'auto', thinking: 'auto' },
  ollamaRouting: { forceModel: false, model: '', autoSelectUrl: false, providerId: '' },
}
contextBridge.exposeInMainWorld('electronAPI', {
  config: { get: async () => config, update: async updates => { config = { ...config, ...updates }; return true }, onConfigChanged: () => () => {} },
  store: { get: async key => key === 'config' ? config : [], set: async () => {} },
  proxy: {
    getStatus: async () => ({ isRunning: true, port: 11434, host: '127.0.0.1' }), onStatusChanged: () => () => {},
    start: async () => true, stop: async () => true,
    getModels: async () => [{ id: 'deepseek-chat' }, { id: 'glm-4.6' }, { id: 'organization/a-very-long-model-name-for-wrapping-checks-128k' }],
  },
  ollama: {
    routingModels: async () => {
      await delay(60)
      if (failFree) throw new Error('QA free catalogue offline')
      return { models: [{ id: 'kilo-free/qa/free', name: 'Kilo QA' }, { id: 'opencode-free/qa-free', name: 'OpenCode QA' }], sources: [] }
    },
  },
  routingGroups: {
    get: async () => { await delay(40); return groups },
    save: async next => {
      saves = [...saves, next]
      await delay(200)
      if (failSave) throw new Error("Error invoking remote method 'routingGroups:save': RoutingGroupError: QA disk write failed")
      groups = next
      return groups
    },
  },
  statistics: { get: async () => ({ dailyStats: {}, accountUsage: {} }) },
})
contextBridge.exposeInMainWorld('routingGroupsQA', {
  failSave: value => { failSave = value },
  failFree: value => { failFree = value },
  state: () => ({ groups, saves }),
})
