import { ipcMain, app, BrowserWindow, nativeTheme, shell, session } from 'electron'
import { applyAutoStart } from '../store/autoStart'
import { registerCompanionHandlers, clearCompanionData } from '../companion/ipc'
import { registerInternalInferenceHandlers } from '../inference/ipc'
import axios from 'axios'
import { IpcChannels } from './channels'
import { storeManager } from '../store/store'
import { ProviderManager } from '../store/providers'
import { AccountManager } from '../store/accounts'
import { ProviderChecker } from '../providers/checker'
import { CustomProviderManager } from '../providers/custom'
import { getBuiltinProviders, getBuiltinProvider } from '../providers/builtin'
import { oauthManager } from '../oauth/manager'
import { proxyServer as sharedProxyServer } from '../proxy/server'
import { proxyStatusManager } from '../proxy/status'
import { internalProxyKey } from '../proxy/internalAuth'
import { listAvailableModels } from '../proxy/modelCatalog'
import { loadBalancer } from '../proxy/loadbalancer'
import { readRoutingGroups, validateRoutingGroups, type RoutingGroup } from '../../shared/routingGroups'
import { listFreeRoutingModels } from '../inference/modelListing'
import { sessionManager } from '../proxy/sessionManager'
import { ConfigManager } from '../store/config'
import { generateManagementSecret } from '../proxy/middleware/managementAuth'
import { UpdaterManager } from '../updater'
import { DeepSeekAdapter } from '../proxy/adapters/deepseek'
import { GLMAdapter } from '../proxy/adapters/glm'
import { KimiAdapter } from '../proxy/adapters/kimi'
import { MimoAdapter } from '../proxy/adapters/mimo'
import { MiniMaxAdapter } from '../proxy/adapters/minimax'
import { PerplexityAdapter } from '../proxy/adapters/perplexity'
import { QwenAdapter } from '../proxy/adapters/qwen'
import { QwenAiAdapter } from '../proxy/adapters/qwen-ai'
import { ZaiAdapter } from '../proxy/adapters/zai'
import { OllamaNodeManager } from '../ollama/manager'
import { testOllamaRouting } from '../ollama/routingTest'
import type { Provider, Account, ProxyStatus, ProviderCheckResult, OAuthResult, AuthType, CredentialField, LogLevel, LogEntry, ProviderVendor, AppConfig, OllamaAuthInput, AccountRest } from '../../shared/types'
import type { SystemPrompt, SessionConfig, SessionRecord, ManagementApiConfig, PersistentStatistics } from '../store/types'
import type { ProviderType } from '../oauth/types'
import { readStartupOptions, saveStartupOptions, type StartupOptions } from '../startupOptions'
import { addApiProvider, refreshApiModels, updateApiProvider } from '../providers/apiProviders'
import { apiProviderStore } from '../providers/apiProviderStore'
import type { ApiProviderInput, ApiProviderResult, ApiProviderUpdate, ApiProviderUpdateResult } from '../../shared/apiProviders'
import { TrayManager } from '../tray/TrayManager'

const updaterManager = UpdaterManager.getInstance()

async function ensureProxyRunning(port?: number, host?: string): Promise<boolean> {
  const config = storeManager.getConfig()
  // Start the requested public endpoint even when another API listener is already running.
  const success = await sharedProxyServer.start(port === undefined ? config.proxyPort : port, host === undefined ? config.proxyHost || '127.0.0.1' : host)
  if (!success) throw new Error(sharedProxyServer.getLastError() || 'Unable to start the local proxy service')
  return true
}

const clearChatsHandlers: Record<string, (provider: Provider, account: Account) => Promise<boolean>> = {
  kimi: async (provider, account) => new KimiAdapter(provider, account).deleteAllChats(),
  qwen: async (provider, account) => new QwenAdapter(provider, account).deleteAllChats(),
  'qwen-ai': async (provider, account) => new QwenAiAdapter(provider, account).deleteAllChats(),
  minimax: async (provider, account) => new MiniMaxAdapter(provider, account).deleteAllChats(),
  zai: async (provider, account) => new ZaiAdapter(provider, account).deleteAllChats(),
  perplexity: async (provider, account) => new PerplexityAdapter(provider, account).deleteAllChats(),
  deepseek: async (provider, account) => new DeepSeekAdapter(provider, account).deleteAllChats(),
  glm: async (provider, account) => new GLMAdapter(provider, account).deleteAllChats(),
  mimo: async (provider, account) => new MimoAdapter(provider, account).deleteAllChats(),
}

/** Plan 1.4 E3: once the user fixes an account, its cooldowns no longer apply. */
function clearAccountCooldowns(accountId: string, reason: string): void {
  try {
    loadBalancer.clearAccountCooldowns(accountId)
    storeManager.addLog('info', `Cleared account cooldowns: ${reason}`, { accountId })
  } catch (error) {
    // The account change itself succeeded; report the failed clear instead of failing the update.
    console.error('[IPC] Failed to clear account cooldowns:', error)
    storeManager.addLog('warn', `Failed to clear account cooldowns: ${error instanceof Error ? error.message : String(error)}`, { accountId })
  }
}

let stopRequestLogPush: (() => void) | undefined
let oauthProgress: ((event: unknown) => void) | undefined

/** Title bars, native dialogs and menus follow the theme chosen in the application, not only the system's. */
function applyNativeTheme(): void {
  const { theme } = storeManager.getConfig()
  // Electron throws for any other value, and an old or imported configuration may hold one.
  nativeTheme.themeSource = theme === 'light' || theme === 'dark' ? theme : 'system'
}

export async function registerIpcHandlers(mainWindow: BrowserWindow | null): Promise<void> {
  for (const channel of Object.values(IpcChannels)) if (typeof channel === 'string') ipcMain.removeHandler(channel)
  ipcMain.handle(IpcChannels.STORE_INIT_ERROR, () => ({ message: storeManager.getInitializationError()?.message || null }))
  try {
    await storeManager.initialize()
  } catch (error) {
    console.error('[IPC] Failed to initialize storage:', error)
    
    // Notify renderer about the initialization error
    mainWindow?.webContents.send(IpcChannels.STORE_INIT_ERROR, {
      message: error instanceof Error ? error.message : 'Failed to initialize storage',
    })
    
    // Still set mainWindow for potential recovery
    storeManager.setMainWindow(mainWindow)
    
    if (mainWindow) {
      oauthManager.setMainWindow(mainWindow)
    }
    
    // Register minimal IPC handlers for error recovery
    registerErrorRecoveryHandlers(mainWindow)
    return
  }
  
  storeManager.setMainWindow(mainWindow)
  applyNativeTheme()
  // Internal inference has an application lifetime, independent of public listeners.
  sessionManager.initialize()
  const inferenceConfig = storeManager.getConfig()
  proxyStatusManager.updateConfig({ timeout: inferenceConfig.requestTimeout, retryCount: inferenceConfig.retryCount })
  
  if (mainWindow) {
    OllamaNodeManager.startRecovery()
    app.once('will-quit', () => OllamaNodeManager.stopRecovery())
    registerInternalInferenceHandlers(mainWindow)
    registerCompanionHandlers(mainWindow)
    oauthManager.setMainWindow(mainWindow)
    updaterManager.initialize(mainWindow)
  }

  // Check if auto-start proxy is needed
  const config = storeManager.getConfig()
  applyAutoStart(config.autoStart)
  if (config.autoStartProxy) {
    console.log('[App] Auto-starting proxy service...')
    const endpoints = [{ port: config.proxyPort, host: config.proxyHost }, ...(config.additionalProxyListeners || [])]
    for (const endpoint of endpoints) {
      try { await ensureProxyRunning(endpoint.port, endpoint.host) }
      catch (error) { console.error('[App] Proxy auto-start failed:', error) }
    }
  }

  ipcMain.handle(IpcChannels.PROXY_START, (_, port?: number, host?: string): Promise<boolean> => ensureProxyRunning(port, host))

  ipcMain.handle(IpcChannels.PROXY_STOP, async (_, port?: number, host?: string): Promise<boolean> => {
    const success = await sharedProxyServer.stop(port, port === undefined ? undefined : host === undefined ? storeManager.getConfig().proxyHost : host)
    if (!success) throw new Error(sharedProxyServer.getLastError() || 'Unable to stop the local proxy service')
    return true
  })

  ipcMain.handle(IpcChannels.PROXY_GET_STATUS, (): ProxyStatus => getProxyStatus())

  ipcMain.handle(IpcChannels.PROXY_GET_MODELS, () => listAvailableModels())

  ipcMain.handle(IpcChannels.PROXY_GET_STATISTICS, async () => {
    const stats = proxyStatusManager.getStatistics()
    return {
      totalRequests: stats.totalRequests,
      successRequests: stats.successRequests,
      failedRequests: stats.failedRequests,
      avgLatency: stats.avgLatency,
      requestsPerMinute: stats.requestsPerMinute,
      activeConnections: stats.activeConnections,
      modelUsage: stats.modelUsage,
      providerUsage: stats.providerUsage,
      accountUsage: stats.accountUsage,
    }
  })

  ipcMain.handle(IpcChannels.CONFIG_GET, async () => {
    return { ...storeManager.getConfig(), internalProxyKey }
  })

  ipcMain.handle(IpcChannels.CONFIG_UPDATE, async (_, updates: Partial<AppConfig>) => {
    const newConfig = ConfigManager.update(updates)
    applyNativeTheme()
    
    BrowserWindow.getAllWindows().forEach((win) => {
      if (!win.isDestroyed()) {
        win.webContents.send(IpcChannels.CONFIG_CHANGED, { ...newConfig, internalProxyKey })
      }
    })
    
    return true
  })

  ipcMain.handle(IpcChannels.STORE_GET, async (_, key: string): Promise<unknown> => {
    if (key === 'config') return storeManager.getConfig()
    if (key === 'logs') {
      return storeManager.getLogs()
    }
    // Statistics live in statistics.json; data.json keeps only a placeholder.
    if (key === 'statistics') return storeManager.getStatistics()
    const store = storeManager.getStore()
    return store?.get(key)
  })

  ipcMain.handle(IpcChannels.STORE_SET, async (_, key: string, value: unknown): Promise<void> => {
    if (key === 'logs') {
      storeManager.replaceLogs(Array.isArray(value) ? value as LogEntry[] : [])
      return
    }
    if (key === 'config') {
      ConfigManager.update(value as Partial<AppConfig>)
      applyNativeTheme()
      const config = storeManager.getConfig()
      BrowserWindow.getAllWindows().forEach((win) => {
        if (!win.isDestroyed()) {
          win.webContents.send(IpcChannels.CONFIG_CHANGED, { ...config, internalProxyKey })
        }
      })
      return
    }
    if (key === 'statistics') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Statistics must be an object')
      storeManager.updateStatistics(value as Partial<PersistentStatistics>)
      return
    }
    const store = storeManager.getStore()
    store?.set(key as 'providers' | 'accounts' | 'logs', value as never)
  })

  ipcMain.handle(IpcChannels.STORE_DELETE, async (_, key: string): Promise<void> => {
    if (key === 'logs') {
      storeManager.clearLogs()
      return
    }
    const store = storeManager.getStore()
    store?.delete(key as 'providers' | 'accounts' | 'config' | 'logs')
  })

  ipcMain.handle(IpcChannels.STORE_CLEAR_ALL, async (): Promise<void> => {
    await sharedProxyServer.stop()
    await clearCompanionData()
    storeManager.clearAll()
    applyNativeTheme()
  })

  ipcMain.handle(IpcChannels.PROVIDERS_GET_ALL, async (): Promise<Provider[]> => {
    return ProviderManager.getAll()
  })

  ipcMain.handle(IpcChannels.PROVIDERS_GET_BUILTIN, async () => {
    return getBuiltinProviders()
  })

  ipcMain.handle(IpcChannels.PROVIDERS_ADD, async (_, data: {
    id?: string
    name: string
    type?: 'builtin' | 'custom'
    authType: AuthType
    apiEndpoint: string
    headers?: Record<string, string>
    description?: string
    supportedModels?: string[]
    credentialFields?: CredentialField[]
  }): Promise<Provider> => {
    return CustomProviderManager.create(data)
  })

  ipcMain.handle(IpcChannels.PROVIDERS_UPDATE, async (_, id: string, updates: Partial<Provider>): Promise<Provider | null> => {
    return ProviderManager.update(id, updates)
  })

  ipcMain.handle(IpcChannels.PROVIDERS_DELETE, async (_, id: string): Promise<boolean> => {
    return CustomProviderManager.delete(id)
  })

  ipcMain.handle(IpcChannels.PROVIDERS_CHECK_STATUS, async (_, providerId: string): Promise<ProviderCheckResult> => {
    const provider = ProviderManager.getById(providerId)

    if (!provider) {
      return {
        providerId,
        status: 'unknown',
        error: 'Provider not found',
      }
    }

    const result = await ProviderChecker.checkProviderStatus(provider)
    
    // Save status to provider
    ProviderManager.update(providerId, {
      status: result.status,
      lastStatusCheck: Date.now(),
    })
    
    return result
  })

  ipcMain.handle(IpcChannels.PROVIDERS_CHECK_ALL_STATUS, async (): Promise<Record<string, ProviderCheckResult>> => {
    const providers = ProviderManager.getAll()
    const results: Record<string, ProviderCheckResult> = {}
    
    await Promise.all(
      providers.map(async (provider) => {
        const result = await ProviderChecker.checkProviderStatus(provider)
        results[provider.id] = result
        
        // Save status to provider
        ProviderManager.update(provider.id, {
          status: result.status,
          lastStatusCheck: Date.now(),
        })
      })
    )
    
    return results
  })

  ipcMain.handle(IpcChannels.PROVIDERS_DUPLICATE, async (_, id: string): Promise<Provider> => {
    return CustomProviderManager.duplicate(id)
  })

  ipcMain.handle(IpcChannels.PROVIDERS_EXPORT, async (_, id: string): Promise<string> => {
    return CustomProviderManager.exportProvider(id)
  })

  ipcMain.handle(IpcChannels.PROVIDERS_IMPORT, async (_, jsonData: string): Promise<Provider> => {
    return CustomProviderManager.importProvider(jsonData)
  })

  ipcMain.handle(IpcChannels.PROVIDERS_UPDATE_MODELS, async (_, providerId: string): Promise<{
    success: boolean
    modelsCount?: number
    error?: string
  }> => {
    try {
      const provider = ProviderManager.getById(providerId)
      
      if (!provider) {
        return {
          success: false,
          error: 'Provider not found',
        }
      }

      if (provider.upstreamKind === 'api') {
        const models = await refreshApiModels(providerId, apiProviderStore)
        return { success: true, modelsCount: models.length }
      }

      let modelsApiEndpoint: string | undefined
      let modelsApiHeaders: Record<string, string> | undefined

      if (provider.type === 'builtin') {
        const builtinConfig = getBuiltinProvider(providerId)
        if (builtinConfig) {
          modelsApiEndpoint = builtinConfig.modelsApiEndpoint
          modelsApiHeaders = builtinConfig.modelsApiHeaders
        }
      }

      if (!modelsApiEndpoint) {
        return {
          success: false,
          error: 'This provider does not support dynamic model updates',
        }
      }

      const accounts = AccountManager.getByProviderId(providerId, true)
      const activeAccount = accounts.find(a => a.status === 'active')
      
      const requestHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...modelsApiHeaders,
      }
      
      if (activeAccount?.credentials?.token) {
        requestHeaders['Authorization'] = `Bearer ${activeAccount.credentials.token}`
      }
      
      if (activeAccount?.credentials?.cookies) {
        requestHeaders['Cookie'] = activeAccount.credentials.cookies
      }

      const response = await axios.get(modelsApiEndpoint, {
        headers: requestHeaders,
        timeout: 15000,
        validateStatus: () => true,
      })

      if (response.status !== 200) {
        return {
          success: false,
          error: `Failed to fetch models: HTTP ${response.status}`,
        }
      }

      const models = response.data.data || response.data

      if (!Array.isArray(models) || models.length === 0) {
        return {
          success: false,
          error: 'No models found in the response',
        }
      }

      const supportedModels: string[] = []
      const modelMappings: Record<string, string> = {}

      models.forEach((model: any) => {
        if (typeof model === 'string') {
          supportedModels.push(model)
          modelMappings[model] = model
        } else if (model && typeof model === 'object') {
          const modelId = model.id || model.model_id || model.name
          const modelName = model.name || model.display_name || modelId
          
          if (modelId) {
            supportedModels.push(modelName || modelId)
            modelMappings[modelName || modelId] = modelId
          }
        }
      })

      if (supportedModels.length === 0) {
        return {
          success: false,
          error: 'Failed to parse models from the response',
        }
      }

      ProviderManager.update(providerId, {
        supportedModels,
        modelMappings,
        modelsUpdatedAt: Date.now(),
      })

      return {
        success: true,
        modelsCount: supportedModels.length,
      }
    } catch (error) {
      console.error('[IPC] Failed to update models:', error)
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to update models',
      }
    }
  })

  ipcMain.handle(IpcChannels.PROVIDERS_GET_EFFECTIVE_MODELS, async (_, providerId: string) => {
    try {
      return storeManager.getEffectiveModels(providerId)
    } catch (error) {
      console.error('[IPC] Failed to get effective models:', error)
      return []
    }
  })

  ipcMain.handle(IpcChannels.PROVIDERS_ADD_CUSTOM_MODEL, async (_, providerId: string, model: { displayName: string; actualModelId: string }) => {
    try {
      return {
        success: true,
        models: storeManager.addCustomModel(providerId, model),
      }
    } catch (error) {
      console.error('[IPC] Failed to add custom model:', error)
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to add custom model',
        models: [],
      }
    }
  })

  ipcMain.handle(IpcChannels.PROVIDERS_REMOVE_MODEL, async (_, providerId: string, modelName: string) => {
    try {
      return {
        success: true,
        models: storeManager.removeModel(providerId, modelName),
      }
    } catch (error) {
      console.error('[IPC] Failed to remove model:', error)
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to remove model',
        models: [],
      }
    }
  })

  ipcMain.handle(IpcChannels.PROVIDERS_RESET_MODELS, async (_, providerId: string) => {
    try {
      return {
        success: true,
        models: storeManager.resetModels(providerId),
      }
    } catch (error) {
      console.error('[IPC] Failed to reset models:', error)
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to reset models',
        models: [],
      }
    }
  })

  ipcMain.handle(IpcChannels.OLLAMA_LIST, async () => OllamaNodeManager.list())
  ipcMain.handle(IpcChannels.OLLAMA_ROUTING_MODELS, async (_, refresh = false) => {
    if (typeof refresh !== 'boolean') throw new Error('Invalid catalogue refresh flag')
    return listFreeRoutingModels(refresh)
  })
  ipcMain.handle(IpcChannels.OLLAMA_TEST_ROUTING, (_, model: unknown) => testOllamaRouting(model))

  ipcMain.handle(IpcChannels.OLLAMA_IMPORT_TEXT, async (_, text: string) => {
    return OllamaNodeManager.importText(text)
  })

  ipcMain.handle(IpcChannels.OLLAMA_SCAN, async (_, providerId: string) => {
    return OllamaNodeManager.scan(providerId)
  })

  ipcMain.handle(IpcChannels.OLLAMA_CANCEL_SCAN, (_, providerId: string) => {
    if (typeof providerId !== 'string' || !providerId) throw new Error('Invalid node ID')
    OllamaNodeManager.cancelScan(providerId)
  })

  ipcMain.handle(IpcChannels.OLLAMA_SCAN_PROGRESS, () => OllamaNodeManager.getScanProgress())

  ipcMain.handle(IpcChannels.OLLAMA_UPDATE, async (_, providerId: string, updates: { enabled?: boolean; name?: string }) => {
    return OllamaNodeManager.update(providerId, updates)
  })

  ipcMain.handle(IpcChannels.OLLAMA_UPDATE_AUTH, async (_, providerId: string, auth: OllamaAuthInput) => {
    return OllamaNodeManager.updateAuth(providerId, auth)
  })

  ipcMain.handle(IpcChannels.OLLAMA_SET_MODEL_ENABLED, async (_, providerId: string, model: string, enabled: boolean) => {
    return OllamaNodeManager.setModelEnabled(providerId, model, enabled)
  })

  ipcMain.handle(IpcChannels.OLLAMA_DELETE, async (_, providerId: string) => {
    return OllamaNodeManager.delete(providerId)
  })

  ipcMain.handle(IpcChannels.OLLAMA_TEST_VISION, async (_, providerId: string, model: string) => {
    return OllamaNodeManager.testVision(providerId, model)
  })

  ipcMain.handle(IpcChannels.OLLAMA_TEST_MODEL, async (_, providerId: string, model: string) => {
    return OllamaNodeManager.testModel(providerId, model)
  })

  ipcMain.handle(IpcChannels.OLLAMA_PIN_MODEL, async (_, model: string, providerId?: string) => {
    OllamaNodeManager.pinModel(model, providerId)
    return true
  })

  ipcMain.handle(IpcChannels.ACCOUNTS_GET_ALL, async (_, includeCredentials?: boolean): Promise<Account[]> => {
    return AccountManager.getAll(includeCredentials)
  })

  ipcMain.handle(IpcChannels.ACCOUNTS_GET_BY_ID, async (_, id: string, includeCredentials?: boolean): Promise<Account | null> => {
    return storeManager.getAccountById(id, includeCredentials) || null
  })

  ipcMain.handle(IpcChannels.ACCOUNTS_GET_BY_PROVIDER, async (_, providerId: string): Promise<Account[]> => {
    return storeManager.getAccountsByProviderId(providerId)
  })

  ipcMain.handle(IpcChannels.ACCOUNTS_ADD, async (_, data: {
    providerId: string
    name: string
    email?: string
    credentials: Record<string, string>
    dailyLimit?: number
  }): Promise<Account> => {
    return AccountManager.create(data)
  })

  ipcMain.handle(IpcChannels.ACCOUNTS_UPDATE, async (_, id: string, updates: Partial<Account>): Promise<Account | null> => {
    const wasActive = storeManager.getAccountById(id)?.status === 'active'
    const updated = AccountManager.update(id, updates)
    // New credentials or a manual re-enable fix the account: its cooldowns (also the persisted ones) no longer apply.
    const reenabled = updates?.status === 'active' && !wasActive
    if (updated && (updates?.credentials !== undefined || reenabled)) clearAccountCooldowns(id, updates.credentials !== undefined ? 'credentials updated' : 'account re-enabled')
    return updated
  })

  ipcMain.handle(IpcChannels.ACCOUNTS_DELETE, async (_, id: string): Promise<boolean> => {
    const deleted = AccountManager.delete(id)
    // A deleted account's cooldowns would otherwise stay in account-health.json and reload on every start.
    if (deleted) clearAccountCooldowns(id, 'account deleted')
    return deleted
  })

  ipcMain.handle(IpcChannels.ACCOUNTS_VALIDATE, async (_, accountId: string): Promise<boolean> => {
    const result = await AccountManager.validate(accountId)
    // Neither valid nor invalid: the stored status is unchanged, so report why instead of "invalid credentials".
    if (result.inconclusive) throw new Error('暂时无法校验，账号状态保持不变 / Could not check the account; its status is unchanged' + (result.error ? ': ' + result.error : ''))
    if (result.valid) clearAccountCooldowns(accountId, 'credentials re-validated')
    return result.valid
  })

  ipcMain.handle(IpcChannels.ACCOUNTS_HEALTH, async (): Promise<AccountRest[]> => loadBalancer.healthSnapshot())

  ipcMain.handle(IpcChannels.ACCOUNTS_CLEAR_HEALTH, async (_, accountId: unknown): Promise<boolean> => {
    if (typeof accountId !== 'string' || !accountId.trim() || accountId.length > 200) throw new Error('账户 ID 无效。 / Invalid account ID.')
    if (!storeManager.getAccountById(accountId)) throw new Error('账户不存在或已删除。 / The account does not exist or was deleted.')
    // An explicit user action: a failure is reported to the UI instead of being logged and ignored.
    loadBalancer.clearAccountCooldowns(accountId)
    storeManager.addLog('info', 'Cleared account cooldowns: cleared by the user', { accountId })
    return true
  })

  ipcMain.handle(IpcChannels.ROUTING_GROUPS_GET, async (): Promise<RoutingGroup[]> => {
    return readRoutingGroups(storeManager.getConfig().routingGroups).groups
  })

  ipcMain.handle(IpcChannels.ROUTING_GROUPS_SAVE, async (_, input: unknown): Promise<RoutingGroup[]> => {
    // Throws a bilingual message for the editor on an invalid group; nothing is saved then.
    const routingGroups = validateRoutingGroups(input)
    const newConfig = ConfigManager.update({ routingGroups })
    BrowserWindow.getAllWindows().forEach((win) => {
      if (!win.isDestroyed()) win.webContents.send(IpcChannels.CONFIG_CHANGED, { ...newConfig, internalProxyKey })
    })
    storeManager.addLog('info', `Saved ${routingGroups.length} routing group(s)`)
    return routingGroups
  })

  ipcMain.handle(IpcChannels.ACCOUNTS_VALIDATE_TOKEN, async (_, providerId: string, credentials: Record<string, string>) => {
    let provider = ProviderManager.getById(providerId)
    
    // If provider not in store, check builtin providers
    if (!provider) {
      const builtinConfig = getBuiltinProvider(providerId)
      if (builtinConfig) {
        provider = {
          id: builtinConfig.id,
          name: builtinConfig.name,
          type: 'builtin',
          authType: builtinConfig.authType,
          apiEndpoint: builtinConfig.apiEndpoint,
          headers: builtinConfig.headers,
          enabled: true,
          description: builtinConfig.description,
          supportedModels: builtinConfig.supportedModels || [],
          modelMappings: builtinConfig.modelMappings || {},
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }
      }
    }
    
    if (!provider) {
      return { valid: false, error: 'Provider not found' }
    }
    
    const tempAccount: Account = {
      id: 'temp',
      providerId,
      name: 'temp',
      credentials,
      status: 'active',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    
    return ProviderChecker.checkAccountToken(provider, tempAccount)
  })

  ipcMain.handle(IpcChannels.ACCOUNTS_GET_CREDITS, async (_, accountId: string): Promise<{
    totalCredits: number
    usedCredits: number
    remainingCredits: number
  } | null> => {
    const account = AccountManager.getById(accountId, true)
    if (!account) {
      return null
    }
    
    const provider = ProviderManager.getById(account.providerId)
    if (!provider) {
      return null
    }

    if (provider.id !== 'minimax') {
      return null
    }

    try {
      const adapter = new MiniMaxAdapter(provider, account)
      return await adapter.getCredits()
    } catch (error) {
      console.error('[IPC] Failed to get credits:', error)
      return null
    }
  })

  ipcMain.handle(IpcChannels.ACCOUNTS_CLEAR_CHATS, async (_, accountId: string): Promise<{ success: boolean; error?: string }> => {
    try {
      const account = AccountManager.getById(accountId, true)
      if (!account) {
        return { success: false, error: 'Account not found' }
      }
      
      const provider = ProviderManager.getById(account.providerId)
      if (!provider) {
        return { success: false, error: 'Provider not found' }
      }

      const clearChats = clearChatsHandlers[provider.id]
      if (!clearChats) {
        return { success: false, error: 'This feature is not available for this provider' }
      }

      const success = await clearChats(provider, account)
      return { success }
    } catch (error) {
      console.error('[IPC] Failed to clear chats:', error)
      return { 
        success: false, 
        error: error instanceof Error ? error.message : 'Failed to clear chats' 
      }
    }
  })

  ipcMain.handle(IpcChannels.OAUTH_START_LOGIN, async (_, providerId: string, providerType: ProviderVendor): Promise<OAuthResult> => {
    console.log('Starting OAuth login:', providerId, providerType)
    return await oauthManager.startLogin({
      providerId,
      providerType: providerType as ProviderType,
    })
  })

  ipcMain.handle(IpcChannels.OAUTH_CANCEL_LOGIN, async (): Promise<void> => {
    console.log('Cancel OAuth login')
    await oauthManager.cancelLogin()
  })

  ipcMain.handle(IpcChannels.OAUTH_LOGIN_WITH_TOKEN, async (_, data: { providerId: string, providerType: ProviderVendor, token: string, realUserID?: string, mimoUserId?: string, mimoPhToken?: string }): Promise<OAuthResult> => {
    return await oauthManager.loginWithToken(data.providerId, data.providerType as ProviderType, data.token, data.realUserID, data.mimoUserId, data.mimoPhToken)
  })

  ipcMain.handle(IpcChannels.OAUTH_START_IN_APP_LOGIN, async (_, data: { providerId: string, providerType: ProviderVendor, timeout?: number }): Promise<OAuthResult> => {
    console.log('Starting in-app OAuth login:', data.providerId, data.providerType)
    const config = storeManager.getConfig()
    const proxyMode = (config as any).oauthProxyMode || 'system'
    return await oauthManager.startInAppLogin(data.providerId, data.providerType as ProviderType, data.timeout, proxyMode)
  })

  ipcMain.handle(IpcChannels.OAUTH_CANCEL_IN_APP_LOGIN, async (): Promise<void> => {
    console.log('Cancel in-app OAuth login')
    oauthManager.cancelInAppLogin()
  })

  ipcMain.handle(IpcChannels.OAUTH_IN_APP_LOGIN_STATUS, async (): Promise<boolean> => {
    return oauthManager.isInAppLoginOpen()
  })

  ipcMain.handle(IpcChannels.OAUTH_VALIDATE_TOKEN, async (_, data: { providerId: string, providerType: ProviderVendor, credentials: Record<string, string> }) => {
    return await oauthManager.validateToken(data.providerId, data.providerType as ProviderType, data.credentials)
  })

  ipcMain.handle(IpcChannels.OAUTH_REFRESH_TOKEN, async (_, data: { providerId: string, providerType: ProviderVendor, credentials: Record<string, string> }) => {
    return await oauthManager.refreshToken(data.providerId, data.providerType as ProviderType, data.credentials)
  })

  ipcMain.handle(IpcChannels.OAUTH_GET_STATUS, async (): Promise<string> => {
    return oauthManager.getStatus()
  })

  ipcMain.handle(IpcChannels.LOGS_GET, async (_, filter?: {
    level?: LogLevel | 'all'
    providerId?: string
    requestId?: string
    keyword?: string
    startTime?: number
    endTime?: number
    limit?: number
    offset?: number
  }): Promise<LogEntry[]> => {
    return storeManager.getLogs(filter)
  })

  ipcMain.handle(IpcChannels.LOGS_GET_STATS, async () => {
    return storeManager.getLogStats()
  })

  ipcMain.handle(IpcChannels.LOGS_GET_TREND, async (_, days?: number) => {
    return storeManager.getLogTrend(days)
  })

  ipcMain.handle(IpcChannels.LOGS_GET_ACCOUNT_TREND, async (_, accountId: string, days?: number) => {
    return storeManager.getAccountLogTrend(accountId, days)
  })

  ipcMain.handle(IpcChannels.LOGS_CLEAR, async (): Promise<void> => {
    storeManager.clearLogs()
  })

  ipcMain.handle(IpcChannels.LOGS_EXPORT, async (_, format?: 'json' | 'txt'): Promise<string> => {
    return storeManager.exportLogs(format)
  })

  ipcMain.handle(IpcChannels.LOGS_GET_BY_ID, async (_, id: string): Promise<LogEntry | undefined> => {
    return storeManager.getLogById(id)
  })

  // ==================== Request Logs Handlers ====================

  ipcMain.handle(IpcChannels.REQUEST_LOGS_GET, async (_, filter?: {
    keyword?: string
    offset?: number
    summaryOnly?: boolean
    status?: 'success' | 'error'
    providerId?: string
    accountId?: string
    limit?: number
  }) => {
    return storeManager.getRequestLogs(filter?.limit, filter)
  })

  ipcMain.handle(IpcChannels.REQUEST_LOGS_GET_BY_ID, async (_, id: string) => {
    return storeManager.getRequestLogById(id)
  })

  ipcMain.handle(IpcChannels.REQUEST_LOGS_GET_STATS, async () => {
    return storeManager.getRequestLogStats()
  })

  ipcMain.handle(IpcChannels.REQUEST_LOGS_GET_TREND, async (_, days?: number) => {
    return storeManager.getRequestLogTrend(days)
  })

  ipcMain.handle(IpcChannels.REQUEST_LOGS_CLEAR, async (): Promise<void> => {
    storeManager.clearRequestLogs()
  })

  // Live request log view: entries arrive without bodies; details load through REQUEST_LOGS_GET_BY_ID.
  // Handlers are registered again when the window is reopened from the tray; keep a single subscription.
  stopRequestLogPush?.()
  stopRequestLogPush = storeManager.onRequestLogChanged(log => {
    for (const window of BrowserWindow.getAllWindows()) {
      try { if (!window.isDestroyed()) window.webContents.send(IpcChannels.REQUEST_LOGS_NEW, log) } catch (error) {
        console.error('[IPC] Failed to send request log update:', error)
      }
    }
  })

  // ==================== Statistics Handlers ====================

  ipcMain.handle(IpcChannels.STATISTICS_GET, async () => {
    return storeManager.getStatistics()
  })

  ipcMain.handle(IpcChannels.STATISTICS_GET_TODAY, async () => {
    return storeManager.getTodayStatistics()
  })

  ipcMain.handle(IpcChannels.APP_GET_VERSION, async (): Promise<string> => {
    return app.getVersion()
  })

  ipcMain.handle(IpcChannels.APP_CHECK_UPDATE, async () => {
    try {
      await updaterManager.checkForUpdates()
      return updaterManager.getStatus()
    } catch (error) {
      console.error('[App] Check update error:', error)
      return {
        ...updaterManager.getStatus(),
        checking: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  })

  ipcMain.handle(IpcChannels.APP_DOWNLOAD_UPDATE, async (): Promise<void> => {
    await updaterManager.downloadUpdate()
  })

  ipcMain.handle(IpcChannels.APP_INSTALL_UPDATE, async (): Promise<void> => {
    updaterManager.quitAndInstall()
  })

  ipcMain.handle(IpcChannels.APP_GET_UPDATE_STATUS, async () => {
    return updaterManager.getStatus()
  })

  ipcMain.handle(IpcChannels.APP_MINIMIZE, async (): Promise<void> => {
    mainWindow?.minimize()
  })

  ipcMain.handle(IpcChannels.APP_MAXIMIZE, async (): Promise<void> => {
    if (mainWindow?.isMaximized()) {
      mainWindow.unmaximize()
    } else {
      mainWindow?.maximize()
    }
  })

  // Quitting goes through the before-quit confirmation while the window still exists, so
  // cancelling it never leaves a windowless app.
  ipcMain.handle(IpcChannels.APP_CLOSE, async (): Promise<void> => {
    const config = storeManager.getConfig()
    if (config.minimizeToTray) {
      mainWindow?.hide()
      TrayManager.getInstance().notifyHiddenOnce()
    } else {
      app.quit()
    }
  })

  ipcMain.handle(IpcChannels.APP_SHOW_WINDOW, async (): Promise<void> => {
    mainWindow?.show()
    mainWindow?.focus()
  })

  ipcMain.handle(IpcChannels.APP_HIDE_WINDOW, async (): Promise<void> => {
    mainWindow?.hide()
  })

  ipcMain.handle(IpcChannels.API_PROVIDERS_ADD, async (_, input: ApiProviderInput): Promise<ApiProviderResult> => addApiProvider(input, apiProviderStore))
  ipcMain.handle(IpcChannels.API_PROVIDERS_UPDATE, async (_, update: ApiProviderUpdate): Promise<ApiProviderUpdateResult> => updateApiProvider(update, apiProviderStore))
  ipcMain.handle(IpcChannels.APP_GET_STARTUP_OPTIONS, async (): Promise<StartupOptions> => readStartupOptions())
  ipcMain.handle(IpcChannels.APP_SET_STARTUP_OPTIONS, async (_, value: StartupOptions): Promise<StartupOptions> => saveStartupOptions(value))
  // The quit may still be cancelled, so index.ts schedules the new start only once it is confirmed.
  ipcMain.handle(IpcChannels.APP_RELAUNCH, async (): Promise<void> => { app.relaunchOnQuit = true; app.quit() })

  ipcMain.handle(IpcChannels.APP_OPEN_EXTERNAL, async (_, url: string): Promise<void> => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new Error('Only HTTP and HTTPS links can be opened')
    console.log('[APP_OPEN_EXTERNAL] Opening URL:', url)
    try {
      await shell.openExternal(url)
      console.log('[APP_OPEN_EXTERNAL] Successfully opened')
    } catch (error) {
      console.error('[APP_OPEN_EXTERNAL] Error:', error)
      throw error
    }
  })

  // ==================== System Prompts Handlers ====================

  ipcMain.handle(IpcChannels.PROMPTS_GET_ALL, async (): Promise<SystemPrompt[]> => {
    return storeManager.getSystemPrompts()
  })

  ipcMain.handle(IpcChannels.PROMPTS_GET_BUILTIN, async (): Promise<SystemPrompt[]> => {
    return storeManager.getBuiltinPrompts()
  })

  ipcMain.handle(IpcChannels.PROMPTS_GET_CUSTOM, async (): Promise<SystemPrompt[]> => {
    return storeManager.getCustomPrompts()
  })

  ipcMain.handle(IpcChannels.PROMPTS_GET_BY_ID, async (_, id: string): Promise<SystemPrompt | undefined> => {
    return storeManager.getSystemPromptById(id)
  })

  ipcMain.handle(IpcChannels.PROMPTS_ADD, async (_, prompt: Omit<SystemPrompt, 'id' | 'createdAt' | 'updatedAt'>): Promise<SystemPrompt> => {
    return storeManager.addSystemPrompt(prompt)
  })

  ipcMain.handle(IpcChannels.PROMPTS_UPDATE, async (_, id: string, updates: Partial<SystemPrompt>): Promise<SystemPrompt | null> => {
    return storeManager.updateSystemPrompt(id, updates)
  })

  ipcMain.handle(IpcChannels.PROMPTS_DELETE, async (_, id: string): Promise<boolean> => {
    return storeManager.deleteSystemPrompt(id)
  })

  ipcMain.handle(IpcChannels.PROMPTS_GET_BY_TYPE, async (_, type: SystemPrompt['type']): Promise<SystemPrompt[]> => {
    return storeManager.getSystemPromptsByType(type)
  })

  // ==================== Session Management Handlers ====================

  ipcMain.handle(IpcChannels.SESSION_GET_CONFIG, async (): Promise<SessionConfig> => {
    return sessionManager.getSessionConfig()
  })

  ipcMain.handle(IpcChannels.SESSION_UPDATE_CONFIG, async (_, updates: Partial<SessionConfig>): Promise<SessionConfig> => {
    return sessionManager.updateSessionConfig(updates)
  })

  ipcMain.handle(IpcChannels.SESSION_GET_ALL, async (): Promise<SessionRecord[]> => {
    return sessionManager.getAllSessions()
  })

  ipcMain.handle(IpcChannels.SESSION_GET_ACTIVE, async (): Promise<SessionRecord[]> => {
    return sessionManager.getAllActiveSessions()
  })

  ipcMain.handle(IpcChannels.SESSION_GET_BY_ID, async (_, id: string): Promise<SessionRecord | undefined> => {
    return sessionManager.getSession(id)
  })

  ipcMain.handle(IpcChannels.SESSION_GET_BY_ACCOUNT, async (_, accountId: string): Promise<SessionRecord[]> => {
    return sessionManager.getSessionsByAccount(accountId)
  })

  ipcMain.handle(IpcChannels.SESSION_GET_BY_PROVIDER, async (_, providerId: string): Promise<SessionRecord[]> => {
    return sessionManager.getSessionsByProvider(providerId)
  })

  ipcMain.handle(IpcChannels.SESSION_DELETE, async (_, id: string): Promise<boolean> => {
    return sessionManager.deleteSession(id)
  })

  ipcMain.handle(IpcChannels.SESSION_CLEAR_ALL, async (): Promise<void> => {
    return sessionManager.clearAllSessions()
  })

  ipcMain.handle(IpcChannels.SESSION_CLEAN_EXPIRED, async (): Promise<number> => {
    return sessionManager.cleanExpiredSessions()
  })

  // ==================== Management API Handlers ====================
  ipcMain.handle(IpcChannels.APP_CLEAR_CACHE, async () => {
    await session.defaultSession.clearCache()
  })

  ipcMain.handle(IpcChannels.MANAGEMENT_API_GET_CONFIG, async (): Promise<ManagementApiConfig> => {
    const config = ConfigManager.get()
    return config.managementApi
  })

  ipcMain.handle(IpcChannels.MANAGEMENT_API_UPDATE_CONFIG, async (_, updates: Partial<ManagementApiConfig>): Promise<ManagementApiConfig> => {
    const config = ConfigManager.get()
    const currentManagementConfig = config.managementApi
    const newManagementConfig = { ...currentManagementConfig, ...updates }
    
    ConfigManager.update({ managementApi: newManagementConfig })
    
    return newManagementConfig
  })

  ipcMain.handle(IpcChannels.MANAGEMENT_API_GENERATE_SECRET, async (): Promise<string> => {
    const newSecret = generateManagementSecret()
    
    const config = ConfigManager.get()
    const newManagementConfig = { ...config.managementApi, managementApiSecret: newSecret }
    ConfigManager.update({ managementApi: newManagementConfig })
    
    return newSecret
  })

  // ==================== Context Management Handlers ====================

  ipcMain.handle(IpcChannels.CONTEXT_MANAGEMENT_GET_CONFIG, async () => {
    const config = ConfigManager.get()
    return config.contextManagement || {
      enabled: true,
      strategies: {
        slidingWindow: { enabled: true, maxMessages: 20 },
        tokenLimit: { enabled: false, maxTokens: 4000 },
        summary: { enabled: false, keepRecentMessages: 20 },
      },
      executionOrder: ['slidingWindow', 'tokenLimit', 'summary'],
    }
  })

  ipcMain.handle(IpcChannels.CONTEXT_MANAGEMENT_UPDATE_CONFIG, async (_, updates: Partial<any>) => {
    const config = ConfigManager.get()
    const defaultContextConfig = {
      enabled: true,
      strategies: {
        slidingWindow: { enabled: true, maxMessages: 20 },
        tokenLimit: { enabled: false, maxTokens: 4000 },
        summary: { enabled: false, keepRecentMessages: 20 },
      },
      executionOrder: ['slidingWindow', 'tokenLimit', 'summary'],
    }
    const currentContextConfig = config.contextManagement || defaultContextConfig
    const newContextConfig = {
      ...currentContextConfig,
      ...updates,
      strategies: {
        ...currentContextConfig.strategies,
        ...(updates.strategies || {}),
      },
    }
    
    ConfigManager.update({ contextManagement: newContextConfig })
    
    return newContextConfig
  })
  
  // Re-registration (window reopened from the tray) replaces the listener that held the old window.
  if (oauthProgress) oauthManager.off('progress', oauthProgress)
  oauthProgress = (event: unknown) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IpcChannels.OAUTH_PROGRESS, event)
  }
  oauthManager.on('progress', oauthProgress)
}

export function getProxyStatus(): ProxyStatus {
  const status = sharedProxyServer.getStatus()
  if (status.isRunning) return status
  const config = storeManager.getConfig()
  return { ...status, port: config.proxyPort, host: config.proxyHost || '127.0.0.1' }
}

function registerErrorRecoveryHandlers(mainWindow: BrowserWindow | null): void {
  ipcMain.handle(IpcChannels.STORE_RETRY_INIT, async (): Promise<{ success: boolean; error?: string }> => {
    try {
      await storeManager.initialize()
      if (!storeManager.hasInitializationError()) {
        for (const channel of [IpcChannels.STORE_RETRY_INIT, IpcChannels.APP_GET_VERSION, IpcChannels.APP_CLOSE]) ipcMain.removeHandler(channel)
        await registerIpcHandlers(mainWindow)
        mainWindow?.webContents.send(IpcChannels.STORE_INIT_ERROR, { message: null })
        return { success: true }
      }
      return { 
        success: false, 
        error: storeManager.getInitializationError()?.message || 'Unknown error' 
      }
    } catch (error) {
      return { 
        success: false, 
        error: error instanceof Error ? error.message : 'Failed to initialize storage' 
      }
    }
  })

  ipcMain.handle(IpcChannels.APP_GET_VERSION, async (): Promise<string> => {
    return app.getVersion()
  })

  ipcMain.handle(IpcChannels.APP_CLOSE, async (): Promise<void> => {
    app.quit()
  })
}
