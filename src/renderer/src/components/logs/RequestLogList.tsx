import { useState, useEffect, useRef, useCallback, useMemo, type ReactElement } from 'react'
import { useTranslation } from 'react-i18next'
import { List, type RowComponentProps } from 'react-window'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { toast } from '@/hooks/use-toast'
import { RequestLogDetail } from './RequestLogDetail'
import { useSearchParams } from 'react-router-dom'
import { Input } from '@/components/ui/input'
import { Trash2, RefreshCw, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { RequestAttempt } from '@shared/types'

interface RequestLogEntry {
  id: string
  requestId?: string
  attempts?: RequestAttempt[]
  timestamp: number
  status: 'success' | 'error'
  statusCode: number
  method: string
  url: string
  model: string
  actualModel?: string
  providerId?: string
  providerName?: string
  accountId?: string
  accountName?: string
  requestBody?: string
  userInput?: string
  responseStatus: number
  responsePreview?: string
  latency: number
  isStream: boolean
  errorMessage?: string
  errorStack?: string
}

interface RowProps {
  logs: RequestLogEntry[]
  onSelectLog: (log: RequestLogEntry) => void
}

const ITEM_HEIGHT = 84
/** Free pools answer without a configured provider; they can still be filtered. */
const FREE_POOLS = [{ id: 'opencode-free', name: 'OpenCode Free' }, { id: 'kilo-free', name: 'Kilo Free' }]
const ALL = 'all'
const SEARCH_DELAY_MS = 250

const SUCCESS_BADGE = 'border-[color-mix(in_srgb,var(--success)_30%,transparent)] bg-[color-mix(in_srgb,var(--success)_10%,transparent)] text-[var(--success)]'
const WARNING_BADGE = 'border-[color-mix(in_srgb,var(--warning)_30%,transparent)] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] text-[var(--warning)]'
const ERROR_BADGE = 'border-[color-mix(in_srgb,var(--error)_30%,transparent)] bg-[color-mix(in_srgb,var(--error)_10%,transparent)] text-[var(--error)]'

function getStatusColor(status: 'success' | 'error', statusCode: number) {
  if (status === 'success') return SUCCESS_BADGE
  if (statusCode >= 400 && statusCode < 500) return WARNING_BADGE
  return ERROR_BADGE
}

function formatTime(timestamp: number, locale: string) {
  return new Date(timestamp).toLocaleString(locale, {
    month: '2-digit', day: '2-digit', hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

function formatLatency(ms: number) {
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(2)}s`
}

export function RequestLogList() {
  const { t, i18n } = useTranslation()
  // Filters live in the URL (?q=&status=&provider=&account=), so they survive leaving the page and
  // other pages can link to a filtered list.
  const [params, setParams] = useSearchParams()
  const highlight = params.get('highlight')
  const keyword = params.get('q') || ''
  const statusParam = params.get('status')
  const statusFilter: 'all' | 'success' | 'error' = statusParam === 'success' || statusParam === 'error' ? statusParam : 'all'
  const providerFilter = params.get('provider') || ''
  const accountFilter = params.get('account') || ''
  const setFilter = useCallback((key: 'q' | 'status' | 'provider' | 'account', value: string) => {
    setParams(current => {
      const next = new URLSearchParams(current)
      if (value && value !== ALL) next.set(key, value)
      else next.delete(key)
      next.delete('highlight')
      return next
    }, { replace: true })
  }, [setParams])
  const [providers, setProviders] = useState<{ id: string; name: string }[]>([])
  const [accountNames, setAccountNames] = useState<Record<string, string>>({})
  /** The keyword the list is filtered by; follows the input once typing pauses. */
  const [search, setSearch] = useState(keyword)
  const [page, setPage] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [logs, setLogs] = useState<RequestLogEntry[]>([])
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [selectedLog, setSelectedLog] = useState<RequestLogEntry | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [showClearDialog, setShowClearDialog] = useState(false)
  const [isClearing, setIsClearing] = useState(false)
  const logsRef = useRef<RequestLogEntry[]>([])
  const containerRef = useRef<HTMLDivElement>(null)
  const [containerSize, setContainerSize] = useState({ width: 800, height: 400 })

  useEffect(() => {
    let active = true
    void Promise.all([window.electronAPI.providers.getAll(), window.electronAPI.accounts.getAll()]).then(([list, accounts]) => {
      if (!active) return
      setProviders([...list.filter(provider => !FREE_POOLS.some(pool => pool.id === provider.id)).map(provider => ({ id: provider.id, name: provider.name })), ...FREE_POOLS])
      setAccountNames(Object.fromEntries(accounts.map(account => [account.id, account.name])))
    }).catch(error => { if (active) setLoadError(String(error)) })
    return () => { active = false }
  }, [])

  const filterArgs = useMemo(() => ({
    keyword: search,
    ...(statusFilter === 'all' ? {} : { status: statusFilter }),
    ...(providerFilter ? { providerId: providerFilter } : {}),
    ...(accountFilter ? { accountId: accountFilter } : {}),
  }), [search, statusFilter, providerFilter, accountFilter])
  const query = JSON.stringify([filterArgs, page])
  const queryRef = useRef(query)
  queryRef.current = query
  const startedRef = useRef(0)
  const shownRef = useRef(0)

  const fetchLogs = useCallback(async () => {
    const request = ++startedRef.current
    // An answer for another filter, or one older than what is already shown, must not replace the list.
    const outdated = () => queryRef.current !== query || request < shownRef.current
    try {
      const result = await window.electronAPI?.requestLogs?.get({ ...filterArgs, offset: page * 100, limit: 101, summaryOnly: true })
      if (outdated()) return
      shownRef.current = request
      if (result) {
        setHasMore(result.length > 100)
        const entries = result.slice(0, 100)
        if (entries.length !== logsRef.current.length || entries.some((entry, index) => entry.id !== logsRef.current[index]?.id || entry.status !== logsRef.current[index]?.status || entry.latency !== logsRef.current[index]?.latency)) {
          logsRef.current = entries; setLogs(entries)
        }
        setLoadError('')
      }
    } catch (error) {
      if (!outdated()) setLoadError(error instanceof Error ? error.message : String(error))
    }
  }, [filterArgs, page, query])

  useEffect(() => { setPage(0) }, [filterArgs])
  // The list follows the search box once typing pauses, not on every key.
  useEffect(() => {
    if (keyword === search) return
    const timer = setTimeout(() => setSearch(keyword), SEARCH_DELAY_MS)
    return () => clearTimeout(timer)
  }, [keyword, search])
  useEffect(() => { if (highlight) void window.electronAPI.requestLogs.getById(highlight).then(log => { if (log) setSelectedLog(log) }).catch(error => setLoadError(String(error))) }, [highlight])
  const refreshLogs = useCallback(async () => {
    await fetchLogs()
  }, [fetchLogs])

  const handleManualRefresh = async () => {
    setIsRefreshing(true)
    try {
      await refreshLogs()
    } finally {
      setIsRefreshing(false)
    }
  }

  // "Loading" is only for the first read; after that the current rows stay until the new ones arrive.
  useEffect(() => {
    refreshLogs().finally(() => setIsLoading(false))
  }, [refreshLogs])

  // Main pushes a notice per new/updated log; coalesce bursts into one reload. The slow interval
  // only covers missed notices (e.g. while the page was hidden).
  useEffect(() => {
    let pending: ReturnType<typeof setTimeout> | undefined
    const refresh = () => { if (!document.hidden) refreshLogs().catch(error => console.error('Failed to refresh request logs:', error)) }
    const unsubscribe = window.electronAPI?.requestLogs?.onNewLog?.(() => { if (!pending) pending = setTimeout(() => { pending = undefined; refresh() }, 1000) })
    const interval = setInterval(refresh, 15000)
    return () => { clearInterval(interval); clearTimeout(pending); unsubscribe?.() }
  }, [refreshLogs])

  useEffect(() => {
    const updateSize = () => {
      if (containerRef.current) {
        setContainerSize({
          width: containerRef.current.clientWidth,
          height: Math.max(100, Math.min(600, logs.length * ITEM_HEIGHT)),
        })
      }
    }
    updateSize()
    const observer = new ResizeObserver(updateSize)
    if (containerRef.current) observer.observe(containerRef.current)
    return () => observer.disconnect()
  }, [logs.length])

  const handleClearLogs = async () => {
    setIsClearing(true)
    try {
      await window.electronAPI?.requestLogs?.clear()
      // Answers still on their way were read before the logs were cleared.
      shownRef.current = ++startedRef.current
      logsRef.current = []
      setLogs([])
      setPage(0)
      setHasMore(false)
      setShowClearDialog(false)
    } catch (error) {
      toast({
        title: t('common.error'),
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      })
    } finally {
      setIsClearing(false)
    }
  }

  const handleSelectLog = useCallback((log: RequestLogEntry) => {
    void window.electronAPI.requestLogs.getById(log.id).then(detail => setSelectedLog(detail || log)).catch(error => setLoadError(String(error)))
  }, [])

  const locale = i18n.language
  const RowComponent = useCallback(
    ({ index, style, logs: rowLogs, onSelectLog }: RowComponentProps<RowProps>): ReactElement | null => {
      const log = rowLogs[index]
      if (!log) return null
      const upstream = log.actualModel && log.actualModel !== log.model ? log.actualModel : ''

      return (
        <div
          style={style}
          className="px-2 pb-2"
          role="button" tabIndex={0}
          onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelectLog(log) } }}
          onClick={() => onSelectLog(log)}
        >
          <div className="flex h-[76px] cursor-pointer items-center gap-3 rounded-lg border border-transparent px-3 transition-colors hover:border-border hover:bg-muted/40">
            <Badge variant="outline" className={cn('min-w-[3.25rem] justify-center font-mono tabular-nums', getStatusColor(log.status, log.statusCode))}>
              {log.statusCode}
            </Badge>

            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2">
                {/* The requested name keeps its width; the upstream name takes what is left. */}
                <span className={cn('truncate text-sm font-medium', upstream ? 'max-w-[70%] shrink-0' : 'min-w-0')} title={log.model}>{log.model}</span>
                {upstream && (
                  <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={upstream}>→ {upstream}</span>
                )}
              </div>
              <div className="flex items-center gap-2 text-xs text-muted-foreground mt-0.5">
                <span>{log.providerName || log.providerId}</span>
                {log.accountName && (
                  <>
                    <span>·</span>
                    <span>{log.accountName}</span>
                  </>
                )}
                {(log.attempts?.length || 0) > 1 && <span className="rounded-full border px-1.5 tabular-nums" title={t('logs.attempts.title')}>{t('logs.attempts.count', { count: log.attempts!.length })}</span>}
              </div>
              {log.status === 'error' && log.errorMessage && (
                <p className="mt-0.5 truncate text-xs text-[var(--error)]" title={log.errorMessage} data-request-log-error="">{log.errorMessage}</p>
              )}
            </div>

            <div className="flex flex-shrink-0 flex-col items-end text-xs text-muted-foreground sm:flex-row sm:items-center sm:gap-4">
              <span className="tabular-nums">{formatLatency(log.latency)}</span>
              {/* Below 480px there is no room for it beside the model name; the detail view still shows it. */}
              <span className="tabular-nums max-[479px]:hidden">{formatTime(log.timestamp, locale)}</span>
            </div>
          </div>
        </div>
      )
    },
    [locale, t]
  )

  const rowProps = useMemo<RowProps>(() => ({
    logs,
    onSelectLog: handleSelectLog,
  }), [logs, handleSelectLog])

  return (
    <div className="flex flex-col h-full">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <Input className="w-60" value={keyword} onChange={event => setFilter('q', event.target.value)} aria-label={t('common.search')} placeholder={t('logs.searchPlaceholder')} />
          <Select value={providerFilter || ALL} onValueChange={value => setFilter('provider', value)}>
            <SelectTrigger className="w-[12rem]" aria-label={t('logs.provider')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>{t('logs.allProviders')}</SelectItem>
              {providerFilter && !providers.some(provider => provider.id === providerFilter) && <SelectItem value={providerFilter}>{providerFilter}</SelectItem>}
              {providers.map(provider => <SelectItem key={provider.id} value={provider.id}>{provider.name}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={statusFilter} onValueChange={value => setFilter('status', value)}>
            <SelectTrigger className="w-[9rem]" aria-label={t('logs.filter')}>
              <SelectValue placeholder={t('logs.filter')} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('logs.all')}</SelectItem>
              <SelectItem value="success">{t('common.success')}</SelectItem>
              <SelectItem value="error">{t('common.error')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={async () => {
            try {
              const result = await window.electronAPI.requestLogs.get(filterArgs)
              const url = URL.createObjectURL(new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' }))
              const link = document.createElement('a'); link.href = url; link.download = 'dailyworkmate-request-logs.json'; link.click(); URL.revokeObjectURL(url)
            } catch (error) { setLoadError(String(error)) }
          }}>{t('common.export')}</Button>
          <Button variant="outline" size="sm" onClick={handleManualRefresh} disabled={isRefreshing}>
            <RefreshCw className={cn('mr-2 h-4 w-4', isRefreshing && 'animate-spin')} />
            {t('dashboard.refresh')}
          </Button>
          <Button variant="outline" size="sm" className="text-destructive hover:text-destructive" onClick={() => setShowClearDialog(true)} disabled={logs.length === 0}>
            <Trash2 className="mr-2 h-4 w-4" />
            {t('logs.clearLogs')}
          </Button>
        </div>
      </div>

      {loadError && <p role="alert" className="mb-3 text-sm text-destructive">{loadError}</p>}
      {accountFilter && (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted-foreground">{t('common.filter')}:</span>
          <Badge variant="secondary" className="gap-1" data-request-log-account-filter={accountFilter}>
            {t('logs.account')}: {accountNames[accountFilter] || accountFilter}
            <button type="button" className="rounded-sm opacity-70 hover:opacity-100" aria-label={`${t('common.reset')} ${t('logs.account')}`} onClick={() => setFilter('account', '')}>
              <X className="h-3 w-3" />
            </button>
          </Badge>
        </div>
      )}
      <div ref={containerRef} className="flex-1">
        {isLoading ? (
          <div className="flex items-center justify-center h-32 text-muted-foreground">
            {t('common.loading')}
          </div>
        ) : logs.length === 0 ? (
          <div className="flex h-32 items-center justify-center rounded-xl border border-dashed text-sm text-muted-foreground">
            {t('logs.noRequestLogs')}
          </div>
        ) : (
          <List
            rowComponent={RowComponent}
            rowCount={logs.length}
            rowHeight={ITEM_HEIGHT}
            rowProps={rowProps}
            style={{
              width: containerSize.width,
              height: containerSize.height,
            }}
            className="scrollbar-thin scrollbar-thumb-border scrollbar-track-transparent"
          />
        )}
      </div>

      <div className="mt-3 flex items-center justify-between text-sm">
        <Button size="sm" variant="outline" aria-label={t('common.previous')} title={t('common.previous')} disabled={page === 0} onClick={() => setPage(value => value - 1)}>←</Button>
        <span>{page + 1}</span>
        <Button size="sm" variant="outline" aria-label={t('common.next')} title={t('common.next')} disabled={!hasMore} onClick={() => setPage(value => value + 1)}>→</Button>
      </div>
      {selectedLog && (
        <RequestLogDetail log={selectedLog} onClose={() => setSelectedLog(null)} />
      )}

      <ConfirmDialog
        open={showClearDialog}
        onOpenChange={setShowClearDialog}
        destructive
        busy={isClearing}
        title={t('logs.clearConfirm')}
        description={t('logs.clearConfirmDesc')}
        confirmLabel={t('logs.clearLogs')}
        onConfirm={handleClearLogs}
      />
    </div>
  )
}
