import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Copy, Check, Clock, Zap, Server, User, FileJson, AlertCircle, Globe, Brain, Coins, ListOrdered, ScrollText } from 'lucide-react'
import { toast } from '@/hooks/use-toast'
import { cn } from '@/lib/utils'
import { JumpLink } from '@/components/ui/jump-link'
import { useGuardedNavigate } from '@/components/layout/navigationGuard'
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
  servedModel?: string
  providerId?: string
  providerName?: string
  accountId?: string
  accountName?: string
  requestBody?: string
  userInput?: string
  webSearch?: boolean
  reasoningEffort?: 'low' | 'medium' | 'high'
  responseStatus: number
  responsePreview?: string
  responseBody?: string
  usage?: TokenUsageBreakdown
  latency: number
  isStream: boolean
  errorMessage?: string
  errorStack?: string
}

/** Token usage split as recorded by the proxy; `input` excludes cached input, `reasoning` is part of `output`. */
interface TokenUsageBreakdown {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  total: number
}

interface RequestLogDetailProps {
  log: RequestLogEntry
  onClose: () => void
}

interface CopyButtonProps {
  text: string
  className?: string
}

function CopyButton({ text, className = '' }: CopyButtonProps) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch (err) {
      console.error('Failed to copy:', err)
      toast({
        title: t('common.error'),
        description: err instanceof Error ? err.message : String(err),
        variant: 'destructive',
      })
    }
  }

  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={handleCopy}
      className={cn('h-7 gap-1.5 px-2 text-xs', className)}
    >
      {copied ? (
        <>
          <Check className="h-3.5 w-3.5 text-success" />
          <span className="text-success">{t('common.copied')}</span>
        </>
      ) : (
        <>
          <Copy className="h-3.5 w-3.5" />
          <span>{t('common.copy')}</span>
        </>
      )}
    </Button>
  )
}

interface SectionHeaderProps {
  title: string
  icon?: React.ReactNode
  copyText?: string
}

function SectionHeader({ title, icon, copyText }: SectionHeaderProps) {
  return (
    <div className="mb-3 flex items-center justify-between gap-3">
      <div className="flex items-center gap-2">
        {icon && <span className="text-muted-foreground">{icon}</span>}
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
      </div>
      {copyText && <CopyButton text={copyText} />}
    </div>
  )
}

interface InfoItemProps {
  label: string
  value: React.ReactNode
  icon?: React.ReactNode
}

/** Where a provider or account of a request is managed. */
function accountLink(providerId?: string, accountId?: string): string | undefined {
  if (!providerId) return undefined
  // Ollama nodes are managed on their own page.
  if (providerId.startsWith('ollama-')) return '/connections/ollama'
  return `/connections/providers?${new URLSearchParams({ provider: providerId, ...(accountId ? { account: accountId } : {}) }).toString()}`
}

/** A provider or account name that opens its page; plain text when there is nothing to open. */
function EntityLink({ label, to, onOpen }: { label: string; to?: string; onOpen: (to: string) => void }) {
  if (!to) return <>{label}</>
  return <button type="button" className="text-left font-medium text-primary underline-offset-2 hover:underline" onClick={() => onOpen(to)}>{label}</button>
}

function InfoItem({ label, value, icon }: InfoItemProps) {
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-lg border border-border/70 px-3 py-2.5">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {icon}
        <span>{label}</span>
      </div>
      <div className="text-sm font-medium break-all">{value}</div>
    </div>
  )
}

/** Breakdown rows in display order; cache and reasoning rows appear only when the upstream reported them. */
function usageRows(usage: TokenUsageBreakdown): Array<{ key: keyof TokenUsageBreakdown; value: number }> {
  const rows: Array<{ key: keyof TokenUsageBreakdown; value: number; optional?: boolean }> = [
    { key: 'input', value: usage.input },
    { key: 'output', value: usage.output },
    { key: 'cacheRead', value: usage.cacheRead, optional: true },
    { key: 'cacheWrite', value: usage.cacheWrite, optional: true },
    { key: 'reasoning', value: usage.reasoning, optional: true },
    { key: 'total', value: usage.total },
  ]
  return rows
    .filter(row => !row.optional || row.value > 0)
    .map(row => ({ key: row.key, value: Number.isFinite(row.value) ? row.value : 0 }))
}

export function RequestLogDetail({ log, onClose }: RequestLogDetailProps) {
  const { t, i18n } = useTranslation()
  // A failed request opens on its error: that is what the user came for.
  const [activeTab, setActiveTab] = useState(log.status === 'error' ? 'error' : 'info')
  const navigate = useGuardedNavigate()
  const open = (to: string) => { onClose(); navigate(to) }
  const attempts = log.attempts || []
  // Free pools have no provider page; only configured providers link.
  const linkable = (providerId?: string) => providerId && providerId !== 'opencode-free' && providerId !== 'kilo-free' ? providerId : undefined

  const formatTime = (timestamp: number) => {
    return new Date(timestamp).toLocaleString(i18n.language, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
  }

  const formatTokens = (value: number) => value.toLocaleString(i18n.language)

  const formatLatency = (ms: number) => {
    if (ms < 1000) return `${ms}ms`
    return `${(ms / 1000).toFixed(2)}s`
  }

  const getStatusColor = (status: 'success' | 'error', statusCode: number) => {
    if (status === 'success') return 'border-success/30 bg-success/10 text-success'
    if (statusCode >= 400 && statusCode < 500) return 'border-warning/30 bg-warning/10 text-warning'
    return 'border-danger/30 bg-danger/10 text-danger'
  }

  const renderJsonViewer = (jsonString: string | undefined) => {
    if (!jsonString) return (
      <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
        <FileJson className="h-12 w-12 mb-3 opacity-30" />
        <p className="text-sm">{t('logs.noRequestData')}</p><p className="mt-2 text-xs">{t('logs.bodyRecordingHint')} <JumpLink to="/settings?tab=data">{t('logs.openBodyRecording')}</JumpLink></p>
      </div>
    )

    try {
      const parsed = JSON.parse(jsonString)
      const formatted = JSON.stringify(parsed, null, 2)
      return (
        <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-lg border border-border/70 bg-muted/50 p-4 font-mono text-xs leading-relaxed">
          {formatted}
        </pre>
      )
    } catch {
      return (
        <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-lg border border-border/70 bg-muted/50 p-4 font-mono text-xs leading-relaxed">
          {jsonString}
        </pre>
      )
    }
  }

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent className="max-w-3xl w-[90vw] h-[85vh] max-h-[800px] p-0 flex flex-col overflow-hidden">
        {/* Header */}
        <DialogHeader className="shrink-0 border-b px-6 pb-4 pt-6 pr-12">
          <DialogTitle className="flex items-center gap-3 flex-wrap text-base">
            <Badge 
              variant="outline" 
              className={cn('px-2.5 py-0.5 font-mono font-semibold tabular-nums', getStatusColor(log.status, log.statusCode))}
            >
              {log.statusCode}
            </Badge>
            <span className="break-all font-mono text-sm">{log.model}</span>
            {log.servedModel && log.servedModel !== log.model && log.servedModel !== log.actualModel && (
              <span className="text-sm text-muted-foreground font-normal break-all" title={t('logs.usage.servedModel')}>
                → {log.servedModel}
              </span>
            )}
            {log.actualModel && log.actualModel !== log.model && (
              <span className="text-sm text-muted-foreground font-normal break-all">
                → {log.actualModel}
              </span>
            )}
          </DialogTitle>
        </DialogHeader>

        {/* Tabs */}
        <Tabs value={activeTab} onValueChange={setActiveTab} className="flex-1 flex flex-col min-h-0 overflow-hidden">
          <div className="px-6 pt-4 shrink-0 overflow-hidden">
            <TabsList className="grid w-full grid-cols-6">
              <TabsTrigger value="info" className="gap-1.5 text-xs" aria-label={t('logs.tabInfo')}>
                <FileJson className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden truncate sm:inline">{t('logs.tabInfo')}</span>
              </TabsTrigger>
              <TabsTrigger value="request" className="gap-1.5 text-xs" aria-label={t('logs.tabRequest')}>
                <Server className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden truncate sm:inline">{t('logs.tabRequest')}</span>
              </TabsTrigger>
              <TabsTrigger value="response" className="gap-1.5 text-xs" aria-label={t('logs.tabResponse')}>
                <FileJson className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden truncate sm:inline">{t('logs.tabResponse')}</span>
              </TabsTrigger>
              <TabsTrigger value="user" className="gap-1.5 text-xs" aria-label={t('logs.tabUserInput')}>
                <User className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden truncate sm:inline">{t('logs.tabUserInput')}</span>
              </TabsTrigger>
              <TabsTrigger value="error" className="gap-1.5 text-xs" aria-label={t('logs.tabError')}>
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden truncate sm:inline">{t('logs.tabError')}</span>
              </TabsTrigger>
              <TabsTrigger value="attempts" className="gap-1.5 text-xs" aria-label={t('logs.attempts.title')}>
                <ListOrdered className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden truncate sm:inline">{t('logs.attempts.title')}{attempts.length ? ` (${attempts.length})` : ''}</span>
              </TabsTrigger>
            </TabsList>
          </div>

          {/* Tab Content */}
          <div className="flex-1 min-h-0 px-6 py-4 overflow-y-auto">
            {/* Info Tab */}
            <TabsContent value="info" className="mt-0">
              <div className="grid gap-3 sm:grid-cols-2">
                <InfoItem 
                  label={t('logs.timestamp')} 
                  value={formatTime(log.timestamp)}
                  icon={<Clock className="h-3 w-3" />}
                />
                <InfoItem 
                  label={t('logs.latency')} 
                  value={formatLatency(log.latency)}
                  icon={<Zap className="h-3 w-3" />}
                />
                <InfoItem 
                  label={t('logs.method')} 
                  value={<span className="rounded bg-muted px-2 py-0.5 font-mono text-xs">{log.method}</span>}
                />
                <InfoItem 
                  label={t('logs.url')} 
                  value={<span className="font-mono text-xs break-all">{log.url}</span>}
                />
                <InfoItem
                  label={t('logs.provider')}
                  value={<EntityLink label={log.providerName || log.providerId || '-'} to={accountLink(linkable(log.providerId))} onOpen={open} />}
                />
                <InfoItem
                  label={t('logs.account')}
                  value={<EntityLink label={log.accountName || log.accountId || '-'} to={log.accountId ? accountLink(linkable(log.providerId), log.accountId) : undefined} onOpen={open} />}
                />
                <InfoItem 
                  label={t('logs.stream')} 
                  value={log.isStream ? t('common.yes') : t('common.no')}
                />
                <InfoItem 
                  label={t('logs.responseStatus')} 
                  value={log.responseStatus}
                />
                <InfoItem 
                  label={t('logs.webSearch')} 
                  value={log.webSearch ? t('common.enabled') : t('common.disabled')}
                  icon={<Globe className="h-3 w-3" />}
                />
                <InfoItem 
                  label={t('logs.reasoningEffort')} 
                  value={log.reasoningEffort || '-'}
                  icon={<Brain className="h-3 w-3" />}
                />
                {log.servedModel && (
                  <InfoItem
                    label={t('logs.usage.servedModel')}
                    value={<span className="font-mono text-xs break-all">{log.servedModel}</span>}
                    icon={<Server className="h-3 w-3" />}
                  />
                )}
                {log.requestId && (
                  <InfoItem
                    label={t('logs.requestId')}
                    value={<span className="font-mono text-xs break-all">{log.requestId}</span>}
                  />
                )}
              </div>
              {log.requestId && (
                <div className="mt-3">
                  <Button variant="outline" size="sm" className="gap-1.5" onClick={() => open(`/monitor/events?${new URLSearchParams({ requestId: log.requestId! }).toString()}`)} data-related-app-logs={log.requestId}>
                    <ScrollText className="h-3.5 w-3.5" />{t('logs.relatedAppLogs')}
                  </Button>
                </div>
              )}
              {(log.usage || log.status === 'success') && (
                <section className="mt-5" data-testid="request-log-usage" aria-label={t('logs.usage.title')}>
                  <SectionHeader title={t('logs.usage.title')} icon={<Coins className="h-4 w-4" />} />
                  {log.usage ? (
                    <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                      {usageRows(log.usage).map(row => (
                        <div key={row.key} className="min-w-0 rounded-lg border border-border/70 px-3 py-2.5" data-usage-field={row.key}>
                          <dt className="text-xs leading-snug text-muted-foreground">{t(`logs.usage.${row.key}`)}</dt>
                          <dd className={cn('mt-1 font-mono text-sm tabular-nums', row.key === 'total' ? 'font-semibold text-foreground' : 'font-medium')}>
                            {formatTokens(row.value)}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  ) : (
                    <p className="rounded-lg border border-dashed border-border/70 px-3 py-2.5 text-xs text-muted-foreground">{t('logs.usage.notReported')}</p>
                  )}
                </section>
              )}
            </TabsContent>

            {/* Request Tab */}
            <TabsContent value="request" className="mt-0">
              <SectionHeader
                title={t('logs.requestBody')}
                icon={<FileJson className="h-4 w-4" />}
                copyText={log.requestBody || ''}
              />
              {renderJsonViewer(log.requestBody)}
            </TabsContent>

            {/* Response Tab */}
            <TabsContent value="response" className="mt-0">
              <SectionHeader
                title={t('logs.responseBody')}
                icon={<FileJson className="h-4 w-4" />}
                copyText={log.responseBody || ''}
              />
              {renderJsonViewer(log.responseBody)}
            </TabsContent>

            {/* User Input Tab */}
            <TabsContent value="user" className="mt-0">
              {log.userInput ? (
                <div>
                  <SectionHeader 
                    title={t('logs.userInput')} 
                    icon={<User className="h-4 w-4" />}
                    copyText={log.userInput}
                  />
                  <div className="rounded-lg border border-border/70 bg-muted/30 p-4">
                    <pre className="text-sm whitespace-pre-wrap break-all font-sans leading-relaxed">
                      {log.userInput}
                    </pre>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
                  <User className="h-12 w-12 mb-3 opacity-30" />
                  <p className="text-sm">{t('logs.noUserInput')}</p>
                </div>
              )}
            </TabsContent>

            {/* Error Tab */}
            <TabsContent value="error" className="mt-0">
              {log.errorMessage ? (
                <div className="space-y-4">
                  {/* Error Message */}
                  <div>
                    <SectionHeader 
                      title={t('logs.errorMessage')} 
                      icon={<AlertCircle className="h-4 w-4 text-danger" />}
                      copyText={log.errorMessage}
                    />
                    <div className="rounded-lg border border-danger/30 bg-danger/5 p-4">
                      <pre className="whitespace-pre-wrap break-all font-sans text-sm font-medium leading-relaxed text-danger">
                        {log.errorMessage}
                      </pre>
                    </div>
                  </div>

                  {/* Stack Trace */}
                  {log.errorStack && (
                    <div>
                      <SectionHeader 
                        title={t('logs.stackTrace')} 
                        icon={<FileJson className="h-4 w-4" />}
                        copyText={log.errorStack}
                      />
                      <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-lg border border-border/70 bg-muted/50 p-4 font-mono text-xs leading-relaxed">
                        {log.errorStack}
                      </pre>
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
                  <AlertCircle className="h-12 w-12 mb-3 opacity-30" />
                  <p className="text-sm">{t('logs.noError')}</p>
                </div>
              )}
              {log.errorMessage && (log.requestId || attempts.length > 1) && (
                <div className="mt-4 flex flex-wrap gap-2">
                  {attempts.length > 1 && <Button variant="outline" size="sm" onClick={() => setActiveTab('attempts')}>{t('logs.attempts.show', { count: attempts.length })}</Button>}
                  {log.requestId && <Button variant="outline" size="sm" className="gap-1.5" onClick={() => open(`/monitor/events?${new URLSearchParams({ requestId: log.requestId! }).toString()}`)}><ScrollText className="h-3.5 w-3.5" />{t('logs.relatedAppLogs')}</Button>}
                </div>
              )}
            </TabsContent>

            {/* Attempts Tab */}
            <TabsContent value="attempts" className="mt-0">
              {attempts.length ? (
                <ol className="space-y-2" data-request-attempts={attempts.length}>
                  {attempts.map((attempt, index) => (
                    <li key={index} data-attempt-status={attempt.success ? 'success' : 'error'} className={cn('rounded-lg border px-3 py-2.5 text-sm', attempt.success ? 'border-success/30 bg-success/5' : 'border-danger/30 bg-danger/5')}>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="w-5 shrink-0 text-xs text-muted-foreground tabular-nums">{index + 1}</span>
                        <Badge variant="outline" className={cn('font-mono tabular-nums', getStatusColor(attempt.success ? 'success' : 'error', attempt.status || 0))}>{attempt.status ?? '—'}</Badge>
                        <span className="min-w-0 break-all font-mono text-xs">{attempt.model}</span>
                        {attempt.member && attempt.member !== attempt.model && <span className="break-all text-xs text-muted-foreground">({t('logs.attempts.member')}: {attempt.member})</span>}
                        <span className="ml-auto text-xs tabular-nums text-muted-foreground">{formatLatency(attempt.durationMs)}</span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-7 text-xs text-muted-foreground">
                        {attempt.providerName || attempt.providerId ? <EntityLink label={attempt.providerName || attempt.providerId || ''} to={accountLink(linkable(attempt.providerId))} onOpen={open} /> : <span>{t('logs.attempts.noUpstream')}</span>}
                        {attempt.accountId && <><span aria-hidden="true">·</span><EntityLink label={attempt.accountName || attempt.accountId} to={accountLink(linkable(attempt.providerId), attempt.accountId)} onOpen={open} /></>}
                        {attempt.failureKind && <><span aria-hidden="true">·</span><span>{t(`providers.health.kinds.${attempt.failureKind}`, { defaultValue: attempt.failureKind })}</span></>}
                      </div>
                      {attempt.error && <p className="mt-1 break-words pl-7 text-xs text-danger">{attempt.error}</p>}
                    </li>
                  ))}
                </ol>
              ) : (
                <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
                  <ListOrdered className="h-12 w-12 mb-3 opacity-30" />
                  <p className="text-sm">{t('logs.attempts.none')}</p>
                </div>
              )}
            </TabsContent>
          </div>
        </Tabs>
      </DialogContent>
    </Dialog>
  )
}
