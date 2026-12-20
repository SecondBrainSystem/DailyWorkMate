import { useState, useMemo, useCallback, memo, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router-dom'
import { Card, CardContent, CardHeading } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useProvidersStore } from '@/stores/providersStore'
import { useProxyStore } from '@/stores/proxyStore'
import { useToast } from '@/hooks/use-toast'
import { useProviderRefresh } from '@/hooks/use-provider-refresh'
import { Search, Copy, CheckCircle2, XCircle, Cpu, Check, Square, Database, ChevronLeft, ChevronRight, Snowflake, Activity, Crosshair, GitBranch, Loader2, MoreHorizontal } from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { ToastAction } from '@/components/ui/toast'
import { useGuardedNavigate } from '@/components/layout/navigationGuard'
import { blockingRest, useAccountHealthPolling, useAccountHealthStore } from '@/stores/accountHealthStore'
import { formatRemaining, restReason, useNow } from '@/components/providers/CooldownBadge'
import { FORCED_MODEL_SETTING, forcedRouting, type ForcedModelKind } from '@/lib/forcedModel'
import { useErrorText } from '@/lib/errors'
import { cn } from '@/lib/utils'
import type { Account, EffectiveModel } from '@/types/electron'
import { LoadError } from '@/components/ui/load-error'
import { internalInferenceFetch } from '@/lib/internalInferenceClient'
import { hasFreeSuffix, inProviderFreeList } from '@shared/freeModels'

import { providerIcons } from '@/lib/providerIcons'

interface ModelInfo {
  id: string
  name: string
  providerId: string
  providerName: string
  accountId?: string
  accountName?: string
  /** `cooling`: every active account of the provider rests hard for this model. */
  status: 'available' | 'unavailable' | 'cooling'
  /** When the first cooling account recovers (status `cooling`). */
  coolingUntil?: number
  coolingReason?: string
  /** Free to use (see `freeFlag`). */
  free: boolean
  /** How the model is forced: on its Ollama node(s), or routed like a client request. */
  forceKind: ForcedModelKind
}

/** Result of the row's "测试" request. */
interface ModelTest {
  state: 'running' | 'ok' | 'error'
  text?: string
  latency?: number
}

interface RowActions {
  onTest: (model: ModelInfo) => void
  onForce: (model: ModelInfo) => void
  onAddToGroup: (model: ModelInfo) => void
  onCopyId: (model: ModelInfo) => void
}

/**
 * The proxy's /v1/models decides: the main process applies every rule there (`:free` ids, provider
 * free lists, models.dev prices, and "every serving provider is free"; mappings by their actual model).
 * Only for a name it does not list, or when it could not be read, the local rules stand in. No prices.
 */
function freeFlag(listed: ReadonlyMap<string, boolean> | null, name: string, fallback: () => boolean): boolean {
  const flag = listed?.get(name)
  return flag !== undefined ? flag : fallback()
}

interface ModelRowProps {
  model: ModelInfo
  isSelected: boolean
  onSelect: (modelId: string) => void
  t: (key: string, params?: Record<string, any>) => string
  test?: ModelTest
  actions: RowActions
  now: number
}

const PAGE_SIZE = 50
const FREE_FLAGS_RETRY_MS = 15000

const ModelRow = memo(({ model, isSelected, onSelect, t, test, actions, now }: ModelRowProps) => {
  const providerIcon = providerIcons[model.providerId]
  
  return (
    <TableRow 
      className={cn(
        'cursor-pointer hover:bg-muted/50',
        isSelected && 'bg-primary/5 hover:bg-primary/10'
      )}
      aria-selected={isSelected}
      onClick={() => onSelect(model.id)}
    >
      <TableCell>
        <button
          type="button"
          role="checkbox"
          aria-checked={isSelected}
          aria-label={model.name}
          className="-m-1 rounded p-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          onClick={event => { event.stopPropagation(); onSelect(model.id) }}
        >
          {isSelected ? (
            <Check className="h-4 w-4 text-primary" />
          ) : (
            <Square className="h-4 w-4 text-muted-foreground" />
          )}
        </button>
      </TableCell>
      <TableCell>
        <div className="flex flex-wrap items-center gap-2">
          <code className="rounded-md bg-muted px-2 py-1 font-mono text-[0.8125rem]">
            {model.name}
          </code>
          {model.free && (
            <Badge variant="secondary" className="text-success" title={t('models.free.hint')} data-free-model-badge>
              {t('models.free.badge')}
            </Badge>
          )}
        </div>
        {test && test.state !== 'running' && (
          <p role="status" data-model-test={test.state} className={cn('mt-1 max-w-[28rem] truncate text-xs', test.state === 'ok' ? 'text-success' : 'text-danger')} title={test.text}>
            {test.state === 'ok' ? t('models.actions.testOk', { latency: test.latency ?? 0 }) : t('models.actions.testFailed')}{test.text ? ` · ${test.text}` : ''}
          </p>
        )}
      </TableCell>
      <TableCell>
        <div className="flex items-center gap-2">
          {providerIcon ? (
            <img 
              src={providerIcon} 
              alt={model.providerName} 
              className="h-4 w-4 object-contain"
            />
          ) : (
            <Database className="h-4 w-4 text-muted-foreground" />
          )}
          <Badge variant="outline">{model.providerName}</Badge>
        </div>
      </TableCell>
      <TableCell>
        {model.accountName ? (
          <span className="text-sm">{model.accountName}</span>
        ) : (
          <span className="text-sm text-muted-foreground">-</span>
        )}
      </TableCell>
      <TableCell>
        <div className="flex items-center gap-2">
          {model.status === 'available' ? (
            <>
              <CheckCircle2 className="h-4 w-4 shrink-0 text-success" />
              <span className="whitespace-nowrap text-sm text-success">{t('models.available')}</span>
            </>
          ) : model.status === 'cooling' ? (
            <span className="flex items-center gap-2 text-sm text-warning" data-model-cooling="" title={model.coolingReason}>
              <Snowflake className="h-4 w-4" />
              {t('providers.health.cooling')}{model.coolingUntil ? ` · ${formatRemaining(model.coolingUntil - now, t)}` : ''}
            </span>
          ) : (
            <>
              <XCircle className="h-4 w-4 shrink-0 text-danger" />
              <span className="whitespace-nowrap text-sm text-danger">{t('models.unavailable')}</span>
            </>
          )}
        </div>
      </TableCell>
      <TableCell className="text-right" onClick={event => event.stopPropagation()}>
        <div className="flex items-center justify-end gap-1">
          <Button variant="outline" size="sm" className="h-8 gap-1.5" disabled={test?.state === 'running'} data-model-test-button={model.name}
            aria-label={t('models.actions.testNamed', { model: model.name })} onClick={() => actions.onTest(model)}>
            {test?.state === 'running' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Activity className="h-3.5 w-3.5" />}
            {t('models.actions.test')}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" className="h-8 w-8" aria-label={t('common.actions')} title={t('common.actions')}>
                <MoreHorizontal className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => actions.onForce(model)} data-model-force={model.name}><Crosshair className="mr-2 h-4 w-4" />{t('models.actions.force')}</DropdownMenuItem>
              <DropdownMenuItem onClick={() => actions.onAddToGroup(model)} data-model-add-group={model.name}><GitBranch className="mr-2 h-4 w-4" />{t('models.actions.addToGroup')}</DropdownMenuItem>
              <DropdownMenuItem onClick={() => actions.onCopyId(model)}><Copy className="mr-2 h-4 w-4" />{t('models.actions.copyId')}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </TableCell>
    </TableRow>
  )
})

ModelRow.displayName = 'ModelRow'

export function ModelList() {
  const { t } = useTranslation()
  const navigate = useGuardedNavigate()
  const errorText = useErrorText()
  const [params] = useSearchParams()
  const { providers, accounts, modelsLastUpdated } = useProvidersStore()
  useAccountHealthPolling()
  const rests = useAccountHealthStore(state => state.rests)
  const now = useNow(10_000)
  const [tests, setTests] = useState<Record<string, ModelTest>>({})
  const modelMappings = useProxyStore(state => state.modelMappings)
  useEffect(() => { void Promise.all([window.electronAPI.providers.getAll(), window.electronAPI.accounts.getAll()]).then(([providers, accounts]) => { useProvidersStore.getState().setProviders(providers); useProvidersStore.getState().setAccounts(accounts) }).catch(error => setLoadError(String(error))) }, [])
  const { toast } = useToast()
  
  const [searchQuery, setSearchQuery] = useState('')
  // ?provider= opens the list on one provider (linked after a provider was added).
  const [selectedProvider, setSelectedProvider] = useState<string>(() => params.get('provider') || 'all')
  useEffect(() => { const provider = params.get('provider'); if (provider) setSelectedProvider(provider) }, [params])
  const [selectedModels, setSelectedModels] = useState<Set<string>>(new Set())
  const [selectAll, setSelectAll] = useState(false)
  const [currentPage, setCurrentPage] = useState(1)
  const [effectiveModelsMap, setEffectiveModelsMap] = useState<Record<string, EffectiveModel[]>>({})
  const [loadError, setLoadError] = useState<string | null>(null)
  useProviderRefresh(error => setLoadError(String(error)))
  const [isReloading, setIsReloading] = useState(false)
  /** Model id -> `free` from /v1/models; null until read, or when it could not be read. */
  const [listedFree, setListedFree] = useState<ReadonlyMap<string, boolean> | null>(null)
  /** Which accounts can serve decides whether every provider of a name is free. */
  const servingAccounts = accounts.map(account => `${account.id}:${account.status}`).join()

  useEffect(() => {
    const controller = new AbortController()
    let retry: number | undefined
    const load = async () => {
      try {
        const response = await internalInferenceFetch('/v1/models', { signal: controller.signal })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const body = await response.json() as { data?: { id?: unknown; free?: unknown }[] }
        const flags = (Array.isArray(body.data) ? body.data : [])
          .filter(model => typeof model?.id === 'string')
          .map(model => [model.id as string, model.free === true] as const)
        if (!controller.signal.aborted) setListedFree(new Map(flags))
      } catch (error) {
        // The badge then comes from the provider's own free list and `:free` ids only.
        if (!controller.signal.aborted) setListedFree(null)
        if (!controller.signal.aborted) console.warn('[Models] Could not read free model flags:', error instanceof Error ? error.message : String(error))
        if (!controller.signal.aborted) retry = window.setTimeout(() => void load(), FREE_FLAGS_RETRY_MS)
      }
    }
    void load()
    return () => { controller.abort(); window.clearTimeout(retry) }
  }, [providers, servingAccounts, modelMappings, modelsLastUpdated])
  
  const loadEffectiveModels = useCallback(async () => {
    setIsReloading(true)
    const failures: string[] = []
    try {
      const enabledProviders = providers.filter(p => p.enabled)
      const newMap: Record<string, EffectiveModel[]> = {}
      
      for (const provider of enabledProviders) {
        try {
          const models = await window.electronAPI.providers.getEffectiveModels(provider.id)
          newMap[provider.id] = models
        } catch (error) {
          console.error(`Failed to load models for provider ${provider.id}:`, error)
          failures.push(`${provider.name}: ${error instanceof Error ? error.message : String(error)}`)
          newMap[provider.id] = []
        }
      }
      
      setEffectiveModelsMap(newMap)
    } catch (error) {
      console.error('Failed to load effective models:', error)
      failures.push(error instanceof Error ? error.message : String(error))
    } finally {
      // Partial failures are listed so missing models are not mistaken for an empty provider.
      setLoadError(failures.length > 0 ? failures.join('; ') : null)
      setIsReloading(false)
    }
  }, [providers])
  
  useEffect(() => {
    loadEffectiveModels()
  }, [loadEffectiveModels, modelsLastUpdated])
  
  const modelList = useMemo(() => {
    const models: ModelInfo[] = []
    const enabledProviders = providers.filter(p => p.enabled)
    const addedModelNames = new Set<string>()
    
    const accountMap = new Map<string, Account[]>()
    for (const account of accounts) {
      if (!accountMap.has(account.providerId)) {
        accountMap.set(account.providerId, [])
      }
      accountMap.get(account.providerId)!.push(account)
    }
    
    const activeProviderMap = new Map<string, boolean>()
    for (const provider of enabledProviders) {
      const providerAccounts = accountMap.get(provider.id) || []
      const hasActiveAccounts = providerAccounts.some(a => a.status === 'active')
      activeProviderMap.set(provider.id, hasActiveAccounts)
    }
    
    for (const provider of enabledProviders) {
      const effectiveModels = effectiveModelsMap[provider.id] || []
      if (effectiveModels.length === 0) {
        continue
      }
      
      const providerAccounts = accountMap.get(provider.id) || []
      const hasActiveAccounts = activeProviderMap.get(provider.id) || false
      const activeAccounts = providerAccounts.filter(account => account.status === 'active')

      for (const model of effectiveModels) {
        const modelId = `${provider.id}-${model.displayName}`
        // Available only while some active account may serve it: a hard rest keeps an account out of selection.
        const blocking = hasActiveAccounts ? activeAccounts.map(account => blockingRest(rests, account.id, model.actualModelId, now)) : []
        const cooling = hasActiveAccounts && blocking.every(Boolean)
        const firstRecovery = cooling ? blocking.reduce((first, rest) => rest && (!first || rest.until < first.until) ? rest : first, blocking[0]) : undefined
        const status = !hasActiveAccounts ? 'unavailable' : cooling ? 'cooling' : 'available'
        addedModelNames.add(model.displayName)

        models.push({
          id: modelId,
          name: model.displayName,
          providerId: provider.id,
          providerName: provider.name,
          accountId: providerAccounts[0]?.id,
          accountName: providerAccounts[0]?.name,
          status,
          ...(firstRecovery ? { coolingUntil: firstRecovery.until, coolingReason: [restReason(firstRecovery, t), firstRecovery.message].filter(Boolean).join(' · ') } : {}),
          free: freeFlag(listedFree, model.displayName, () => hasFreeSuffix(model.displayName) || hasFreeSuffix(model.actualModelId) || inProviderFreeList(provider, model.actualModelId)),
          forceKind: provider.upstreamKind === 'ollama' ? 'ollama' : 'provider',
        })
      }
    }
    
    for (const mapping of modelMappings) {
      if (!addedModelNames.has(mapping.requestModel)) {
        models.push({
          id: `mapping-${mapping.requestModel}`,
          name: mapping.requestModel,
          providerId: 'mapping',
          providerName: t('models.modelMapping') || 'Model Mapping',
          accountId: mapping.preferredAccountId,
          accountName: mapping.preferredAccountId 
            ? (accounts.find(a => a.id === mapping.preferredAccountId)?.name)
            : undefined,
          status: 'available',
          free: freeFlag(listedFree, mapping.requestModel, () => hasFreeSuffix(mapping.requestModel) || hasFreeSuffix(mapping.actualModel)),
          forceKind: 'provider',
        })
      }
    }

    return models
  }, [providers, accounts, modelMappings, effectiveModelsMap, listedFree, rests, now, t])

  /** A minimal real request through the internal proxy path (AI Chat's route); also lands in the request log. */
  const handleTest = useCallback(async (model: ModelInfo) => {
    setTests(current => ({ ...current, [model.id]: { state: 'running' } }))
    const started = Date.now()
    try {
      const response = await internalInferenceFetch('/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: model.name, stream: false, max_tokens: 32, messages: [{ role: 'user', content: 'Reply with the single word OK.' }] }),
      })
      const body = await response.json().catch(() => undefined) as { choices?: { message?: { content?: unknown; reasoning_content?: unknown } }[]; error?: { message?: string } | string } | undefined
      const latency = Date.now() - started
      if (!response.ok) {
        const message = typeof body?.error === 'string' ? body.error : body?.error?.message
        setTests(current => ({ ...current, [model.id]: { state: 'error', text: errorText(message || `HTTP ${response.status}`), latency } }))
        return
      }
      const message = body?.choices?.[0]?.message
      const reply = typeof message?.content === 'string' && message.content.trim() ? message.content.trim() : typeof message?.reasoning_content === 'string' ? message.reasoning_content.trim() : ''
      setTests(current => ({ ...current, [model.id]: { state: 'ok', text: reply.slice(0, 200) || t('models.actions.testNoText'), latency } }))
    } catch (error) {
      setTests(current => ({ ...current, [model.id]: { state: 'error', text: errorText(error, t('common.error')), latency: Date.now() - started } }))
    }
  }, [errorText, t])

  const handleForce = useCallback(async (model: ModelInfo) => {
    try {
      const config = await window.electronAPI.config.get()
      const nodeIds = model.forceKind === 'ollama' ? modelList.filter(item => item.name === model.name && item.forceKind === 'ollama').map(item => item.providerId) : undefined
      if (!await window.electronAPI.config.update({ ollamaRouting: forcedRouting(config.ollamaRouting, { id: model.name, kind: model.forceKind, nodeIds }) })) throw new Error(t('ollama.routing.saveFailed'))
      toast({
        title: t('proxy.forcedModel.enabled', { model: model.name }),
        action: <ToastAction altText={t('models.actions.openForced')} onClick={() => navigate(FORCED_MODEL_SETTING)}>{t('models.actions.openForced')}</ToastAction>,
      })
    } catch (error) {
      toast({ title: t('ollama.routing.saveFailed'), description: errorText(error), variant: 'destructive' })
    }
  }, [errorText, modelList, navigate, t, toast])

  const handleAddToGroup = useCallback((model: ModelInfo) => {
    navigate(`/connections/models?${new URLSearchParams({ tab: 'groups', add: model.name }).toString()}`)
  }, [navigate])

  const handleCopyId = useCallback(async (model: ModelInfo) => {
    try {
      await navigator.clipboard.writeText(model.name)
      toast({ title: t('models.actions.idCopied', { model: model.name }) })
    } catch (error) {
      toast({ title: t('common.error'), description: errorText(error), variant: 'destructive' })
    }
  }, [errorText, t, toast])

  const rowActions = useMemo<RowActions>(() => ({
    onTest: model => { void handleTest(model) },
    onForce: model => { void handleForce(model) },
    onAddToGroup: handleAddToGroup,
    onCopyId: model => { void handleCopyId(model) },
  }), [handleTest, handleForce, handleAddToGroup, handleCopyId])
  
  const filteredModels = useMemo(() => {
    let filtered = modelList
    
    if (selectedProvider === 'mapping') {
      filtered = filtered.filter(m => m.providerId === 'mapping' || m.id.startsWith('mapping-'))
    } else if (selectedProvider !== 'all') {
      filtered = filtered.filter(m => m.providerId === selectedProvider)
    }
    
    if (searchQuery.trim()) {
      const query = searchQuery.toLowerCase()
      filtered = filtered.filter(m =>
        m.name.toLowerCase().includes(query) ||
        m.providerName.toLowerCase().includes(query)
      )
    }
    
    return filtered
  }, [modelList, selectedProvider, searchQuery])
  
  useEffect(() => { setCurrentPage(1); setSelectedModels(new Set()); setSelectAll(false) }, [selectedProvider, searchQuery, modelList.length])
  const totalPages = useMemo(() => {
    return Math.ceil(filteredModels.length / PAGE_SIZE)
  }, [filteredModels.length])
  
  const paginatedModels = useMemo(() => {
    const startIndex = (currentPage - 1) * PAGE_SIZE
    return filteredModels.slice(startIndex, startIndex + PAGE_SIZE)
  }, [filteredModels, currentPage])
  
  const providerOptions = useMemo(() => {
    const enabledProviders = providers.filter(p => p.enabled)
    const options = [
      { value: 'all', label: t('models.allProviders') },
      ...enabledProviders.map(p => ({ value: p.id, label: p.name })),
    ]
    // Add 'Model Mapping' option if there are model mappings
    if (modelMappings.length > 0) {
      options.push({ value: 'mapping', label: t('models.modelMapping') || 'Model Mapping' })
    }
    return options
  }, [providers, modelMappings, t])
  
  const handleSelectAll = useCallback(() => {
    const newSelectAll = !selectAll
    setSelectAll(newSelectAll)
    if (newSelectAll) {
      setSelectedModels(new Set(paginatedModels.map(m => m.id)))
    } else {
      setSelectedModels(new Set())
    }
  }, [selectAll, paginatedModels])
  
  const handleSelectModel = useCallback((modelId: string) => {
    const newSelected = new Set(selectedModels)
    if (newSelected.has(modelId)) {
      newSelected.delete(modelId)
    } else {
      newSelected.add(modelId)
    }
    setSelectedModels(newSelected)
    setSelectAll(newSelected.size === paginatedModels.length)
  }, [selectedModels, paginatedModels.length])
  
  const handleCopySelected = useCallback(async () => {
    const selectedModelNames = filteredModels
      .filter(m => selectedModels.has(m.id))
      .map(m => m.name)
    
    if (selectedModelNames.length === 0) {
      toast({
        title: t('models.noModelsFound'),
        description: t('models.noModelsDesc'),
        variant: 'destructive',
      })
      return
    }
    
    const text = selectedModelNames.join(',')
    
    try {
      await navigator.clipboard.writeText(text)
      toast({
        title: t('models.copySuccess'),
        description: t('models.copySuccessDesc', { count: selectedModelNames.length }),
      })
    } catch (error) {
      console.error('Failed to copy to clipboard:', error)
      toast({
        title: t('common.error'),
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      })
    }
  }, [filteredModels, selectedModels, t])
  
  const handleCopyAll = useCallback(async () => {
    if (filteredModels.length === 0) {
      toast({
        title: t('models.noModelsFound'),
        description: t('models.noModelsDesc'),
        variant: 'destructive',
      })
      return
    }
    
    const text = filteredModels.map(m => m.name).join(',')
    
    try {
      await navigator.clipboard.writeText(text)
      toast({
        title: t('models.copySuccess'),
        description: t('models.copySuccessDesc', { count: filteredModels.length }),
      })
    } catch (error) {
      console.error('Failed to copy to clipboard:', error)
      toast({
        title: t('common.error'),
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      })
    }
  }, [filteredModels, t])
  
  const handlePageChange = useCallback((newPage: number) => {
    setCurrentPage(newPage)
    setSelectedModels(new Set())
    setSelectAll(false)
  }, [])
  
  if (modelList.length === 0) {
    return (
      <Card>
        <CardHeading icon={Cpu} title={t('models.modelList')} description={t('models.totalModels', { count: 0 })} />
        <CardContent className="space-y-4">
          {loadError && <LoadError message={loadError} onRetry={() => { void loadEffectiveModels() }} retrying={isReloading} />}
          <div className="rounded-xl border border-dashed py-12 text-center text-muted-foreground">
            <Cpu className="h-12 w-12 mx-auto mb-4 opacity-50" />
            <p className="text-sm font-medium">{t('models.noModelsFound')}</p>
            <p className="text-xs mt-1">{t('models.noModelsDesc')}</p>
          </div>
        </CardContent>
      </Card>
    )
  }
  
  return (
    <Card>
      <CardHeading icon={Cpu} title={t('models.modelList')} description={t('models.totalModels', { count: modelList.length })} />
      <CardContent className="space-y-4">
        {loadError && <LoadError message={loadError} onRetry={() => { void loadEffectiveModels() }} retrying={isReloading} />}
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative min-w-[12rem] flex-1">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <Input
              placeholder={t('models.searchModels')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="pl-9"
            />
          </div>
          <Select value={selectedProvider} onValueChange={setSelectedProvider}>
            <SelectTrigger className="w-[12rem]" aria-label={t('models.filterByProvider')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {providerOptions.map(option => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={handleSelectAll}
              aria-pressed={selectAll}
              className="h-8 px-2"
            >
              {selectAll ? (
                <Check className="h-4 w-4 mr-2" />
              ) : (
                <Square className="h-4 w-4 mr-2" />
              )}
              {t('models.selectAll')}
            </Button>
            {selectedModels.size > 0 && (
              <Badge variant="secondary" className="text-xs">
                {t('models.selectedModels', { count: selectedModels.size })}
              </Badge>
            )}
          </div>
          
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={handleCopySelected}
              disabled={selectedModels.size === 0}
            >
              <Copy className="h-4 w-4 mr-2" />
              {t('models.copySelected')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={handleCopyAll}
              disabled={filteredModels.length === 0}
            >
              <Copy className="h-4 w-4 mr-2" />
              {t('models.copyAll')}
            </Button>
          </div>
        </div>
        
        {paginatedModels.length > 0 ? (
          <>
            <div className="overflow-x-auto rounded-xl border">
              <Table>
                <TableHeader>
                  <TableRow className="bg-muted/40 hover:bg-muted/40">
                    <TableHead className="w-[50px]"></TableHead>
                    <TableHead>{t('models.modelName')}</TableHead>
                    <TableHead>{t('models.provider')}</TableHead>
                    <TableHead>{t('models.account')}</TableHead>
                    <TableHead>{t('models.status')}</TableHead>
                    <TableHead className="text-right">{t('common.actions')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {paginatedModels.map((model) => (
                    <ModelRow
                      key={model.id}
                      model={model}
                      isSelected={selectedModels.has(model.id)}
                      onSelect={handleSelectModel}
                      t={t}
                      test={tests[model.id]}
                      actions={rowActions}
                      now={now}
                    />
                  ))}
                </TableBody>
              </Table>
            </div>
            
            {totalPages > 1 && (
              <div className="flex items-center justify-center gap-4 py-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handlePageChange(currentPage - 1)}
                  disabled={currentPage === 1}
                  aria-label={t('common.previous')}
                  title={t('common.previous')}
                >
                  <ChevronLeft className="h-4 w-4" />
                </Button>
                <span className="text-sm tabular-nums text-muted-foreground">
                  {t('models.pageInfo', { 
                    current: currentPage, 
                    total: totalPages 
                  })}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handlePageChange(currentPage + 1)}
                  disabled={currentPage === totalPages}
                  aria-label={t('common.next')}
                  title={t('common.next')}
                >
                  <ChevronRight className="h-4 w-4" />
                </Button>
              </div>
            )}
          </>
        ) : (
          <div className="rounded-xl border border-dashed py-12 text-center text-muted-foreground">
            <Database className="h-10 w-10 mx-auto mb-3 opacity-50" />
            <p className="text-sm font-medium">{t('models.noModelsFound')}</p>
            <p className="text-xs mt-1">{t('models.noModelsDesc')}</p>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

export default ModelList
