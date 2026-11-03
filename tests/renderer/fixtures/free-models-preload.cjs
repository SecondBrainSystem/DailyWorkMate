// Mock IPC for scripts/check-free-models-ui.cjs (Models page, model list "Free" badges).
const { contextBridge } = require('electron')
localStorage.setItem('i18nextLng', 'en-US')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
let failCatalogue = false
let config = {
  proxyHost: '127.0.0.1', proxyPort: 11434, apiKeys: [], enableApiKey: false, theme: 'light', language: 'en-US',
  loadBalanceStrategy: 'round-robin',
  // Mapping rows: alias-free is free only by /v1/models; alias-suffix also by its actual model's :free suffix.
  modelMappings: { 'alias-free': { requestModel: 'alias-free', actualModel: 'zero-cost' }, 'alias-suffix': { requestModel: 'alias-suffix', actualModel: 'vendor/model:free' }, 'alias-paid': { requestModel: 'alias-paid', actualModel: 'paid-model' } }, modelFeatureDefaults: { vision: 'auto', thinking: 'auto' },
  ollamaRouting: { forceModel: false, model: '', autoSelectUrl: false, providerId: '' },
}
const provider = (id, name, fields) => ({ id, name, type: 'custom', authType: 'token', apiEndpoint: 'https://example.test/v1', headers: {}, enabled: true, createdAt: 0, updatedAt: 0, status: 'online', ...fields })
const providers = [
  provider('api-openrouter', 'OpenRouter', { upstreamKind: 'api', apiPreset: 'openrouter', supportedModels: ['vendor/model:free', 'zero-cost', 'paid-model', 'organization/a-very-long-model-name-for-wrapping-checks-128k:free'] }),
  provider('api-cline', 'Cline Free Models', { upstreamKind: 'api', apiPreset: 'cline', supportedModels: ['cline-free/a', 'cline-paid/b'], apiFreeModels: ['cline-free/a'] }),
  provider('deepseek', 'DeepSeek', { type: 'builtin', supportedModels: ['deepseek-chat'] }),
]
const accounts = providers.map(item => ({ id: item.id + '-key', providerId: item.id, name: item.name + ' key', status: 'active', credentials: {} }))
contextBridge.exposeInMainWorld('electronAPI', {
  config: { get: async () => config, update: async updates => { config = { ...config, ...updates }; return true }, onConfigChanged: () => () => {} },
  store: { get: async key => key === 'config' ? config : [], set: async () => {} },
  proxy: {
    getStatus: async () => ({ isRunning: true, port: 11434, host: '127.0.0.1' }), onStatusChanged: () => () => {},
    start: async () => true, stop: async () => true, getModels: async () => [],
  },
  providers: {
    getAll: async () => providers,
    getEffectiveModels: async id => (providers.find(item => item.id === id)?.supportedModels || []).map(model => ({ displayName: model, actualModelId: model, isCustom: false })),
  },
  accounts: { getAll: async () => accounts },
  // /v1/models carries `free: true` for models.dev-free models, which the renderer cannot work out alone.
  inference: {
    onData: () => () => {},
    cancel: async () => {},
    request: async input => {
      await delay(60)
      if (input.path !== '/v1/models') throw new Error('Unexpected inference request: ' + input.path)
      if (failCatalogue) throw new Error('QA model catalogue offline')
      return { status: 200, headers: { 'content-type': 'application/json' }, body: { object: 'list', data: [
        { id: 'vendor/model:free', object: 'model', free: true }, { id: 'zero-cost', object: 'model', free: true },
        { id: 'paid-model', object: 'model' }, { id: 'cline-free/a', object: 'model', free: true }, { id: 'deepseek-chat', object: 'model' },
        { id: 'alias-free', object: 'model', free: true }, { id: 'alias-suffix', object: 'model', free: true }, { id: 'alias-paid', object: 'model' },
      ] } }
    },
  },
  statistics: { get: async () => ({ dailyStats: {}, accountUsage: {} }) },
})
contextBridge.exposeInMainWorld('freeModelsQA', { failCatalogue: value => { failCatalogue = value } })
