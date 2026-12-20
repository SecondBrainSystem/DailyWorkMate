import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router-dom'
import { Crosshair, RefreshCw } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { Card, CardContent, CardHeading } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select'
import { JumpLink } from '@/components/ui/jump-link'
import { useToast } from '@/hooks/use-toast'
import { useErrorText } from '@/lib/errors'
import { cn } from '@/lib/utils'
import { useProxyStore } from '@/stores/proxyStore'
import { DEFAULT_ROUTING, forcedRouting, forcedTarget, loadForcedModelOptions, optionValue, savedKind, type ForcedModelOption } from '@/lib/forcedModel'

/**
 * The global forced model: every API request (not AI Chat) uses the chosen model instead of the one
 * the client asked for. Any configured model can be forced; Ollama models keep the node choice of
 * the Ollama page, the other kinds are routed like a client request.
 */
export function ForcedModelConfig() {
  const { t } = useTranslation()
  const { toast } = useToast()
  const errorText = useErrorText()
  const { appConfig, saveAppConfig } = useProxyStore(useShallow(state => ({ appConfig: state.appConfig, saveAppConfig: state.saveAppConfig })))
  const [params] = useSearchParams()
  const cardRef = useRef<HTMLDivElement>(null)
  const [options, setOptions] = useState<ForcedModelOption[]>([])
  const [loadErrors, setLoadErrors] = useState<string[]>([])
  // Until the first load ends, a saved model cannot be judged unavailable.
  const [loaded, setLoaded] = useState(false)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const loadVersion = useRef(0)
  const routing = { ...DEFAULT_ROUTING, ...appConfig?.ollamaRouting }
  const target = forcedTarget(routing)
  const selectedKind = routing.model ? savedKind(routing.model, routing.forceModelScope) : undefined
  const selectedValue = routing.model && selectedKind ? optionValue({ kind: selectedKind, id: routing.model }) : ''

  // Routing groups and models change on other pages; those saves broadcast a configuration change,
  // so the list is read again on every change and only the latest read counts.
  const load = useCallback(async (refreshFree = false) => {
    const version = ++loadVersion.current
    setLoading(true)
    try {
      const result = await loadForcedModelOptions(refreshFree)
      if (version !== loadVersion.current) return
      setOptions(result.options)
      setLoadErrors(result.errors)
    } catch (error) {
      if (version === loadVersion.current) setLoadErrors([errorText(error)])
    } finally {
      if (version === loadVersion.current) { setLoading(false); setLoaded(true) }
    }
  }, [errorText])

  useEffect(() => {
    void load()
    const unsubscribe = window.electronAPI.config?.onConfigChanged?.(() => { void load() })
    return () => { loadVersion.current++; unsubscribe?.() }
  }, [load])

  // Header pill and model list link here with ?focus=forced-model.
  useEffect(() => {
    if (params.get('focus') === 'forced-model') cardRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }, [params])

  const sections = useMemo(() => {
    const order = (option: ForcedModelOption) => ({ provider: 0, ollama: 1, free: 2, group: 3 })[option.kind]
    const map = new Map<string, ForcedModelOption[]>()
    for (const option of [...options].sort((a, b) => order(a) - order(b))) map.set(`${option.kind}:${option.section}`, [...(map.get(`${option.kind}:${option.section}`) || []), option])
    return [...map.values()]
  }, [options])
  const sectionLabel = (option: ForcedModelOption) => option.section === 'mapping' ? t('models.modelMapping') : option.section === 'group' ? t('ollama.routing.groupsLabel') : option.section
  const selected = options.find(option => optionValue(option) === selectedValue)
  const unavailable = Boolean(routing.model) && loaded && !loading && !selected

  const save = async (next: typeof routing, message?: string) => {
    if (saving) return
    setSaving(true)
    try {
      if (!await saveAppConfig({ ollamaRouting: next })) throw new Error(useProxyStore.getState().error || t('ollama.routing.saveFailed'))
      if (message) toast({ title: message })
    } catch (error) {
      toast({ title: t('ollama.routing.saveFailed'), description: errorText(error), variant: 'destructive' })
    } finally {
      setSaving(false)
    }
  }

  const toggle = async (enabled: boolean) => {
    if (!enabled) { await save({ ...routing, forceModel: false }, t('proxy.forcedModel.disabled')); return }
    // A saved model that is gone is not replaced silently: the user picks another one.
    if (routing.model && !selected) { toast({ title: t('ollama.routing.modelUnavailable'), variant: 'destructive' }); return }
    const option = selected || options[0]
    if (!option) { toast({ title: t('proxy.forcedModel.noModels'), variant: 'destructive' }); return }
    await save(forcedRouting(routing, option), t('proxy.forcedModel.enabled', { model: option.id }))
  }

  const choose = async (value: string) => {
    const option = options.find(item => optionValue(item) === value)
    if (option) await save(forcedRouting(routing, option, false), routing.forceModel ? t('proxy.forcedModel.enabled', { model: option.id }) : undefined)
  }

  return (
    <Card ref={cardRef} id="forced-model" data-forced-model={target?.id || ''} data-forced-model-kind={selectedKind || ''} data-forced-model-ready={loaded && !loading && !saving ? 'true' : 'false'}>
      {/* No status badge in the heading: on narrow windows it squeezes the description; the banner below shows the active route. */}
      <CardHeading icon={Crosshair} title={t('proxy.forcedModel.title')} description={t('proxy.forcedModel.description')} />
      <CardContent className="space-y-4">
        <div className="flex items-center justify-between gap-4 rounded-xl border bg-muted/25 p-4">
          <div>
            <Label htmlFor="forced-model-switch">{t('ollama.routing.forceModel')}</Label>
            <p className="mt-1 text-xs text-muted-foreground">{t('ollama.routing.forceModelHint')}</p>
          </div>
          <Switch id="forced-model-switch" aria-label={t('ollama.routing.forceModel')} disabled={!appConfig || saving || (!loaded && !routing.forceModel)} checked={routing.forceModel} onCheckedChange={enabled => void toggle(enabled)} />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1 basis-64">
            <Select value={selectedValue} onValueChange={value => void choose(value)} disabled={!appConfig || saving || options.length === 0}>
              <SelectTrigger aria-label={t('ollama.routing.selectModel')} title={routing.model}><SelectValue placeholder={t('ollama.routing.selectModel')} /></SelectTrigger>
              <SelectContent scrollButtons={false} className="max-h-[60vh] w-[var(--radix-select-trigger-width)] max-w-[calc(100vw-2rem)] [&_[role=option]]:break-all">
                {routing.model && !selected ? <SelectItem value={selectedValue} disabled>{routing.model} · {t('ollama.unavailable')}</SelectItem> : null}
                {sections.map(items => <SelectGroup key={`${items[0].kind}:${items[0].section}`}>
                  <SelectLabel>{sectionLabel(items[0])}</SelectLabel>
                  {items.map(option => <SelectItem key={optionValue(option)} value={optionValue(option)}>{option.label}</SelectItem>)}
                </SelectGroup>)}
              </SelectContent>
            </Select>
          </div>
          <Button size="sm" variant="ghost" disabled={loading} onClick={() => void load(true)} className="gap-2">
            <RefreshCw className={cn('h-4 w-4 shrink-0', loading && 'animate-spin')} />{t(loading ? 'common.loading' : 'proxy.forcedModel.refresh')}
          </Button>
        </div>
        {unavailable ? <p role="status" className="text-xs text-danger">{t('ollama.routing.modelUnavailable')}</p> : null}
        {loadErrors.length ? <p role="alert" className="break-words text-xs text-danger">{t('proxy.forcedModel.loadFailed')} · {loadErrors.join(' · ')}</p> : null}
        {selectedKind === 'ollama' && routing.model ? (
          <p className="text-xs text-muted-foreground">{t('proxy.forcedModel.ollamaHint')} <JumpLink to="/connections/ollama">{t('ollama.title')}</JumpLink></p>
        ) : selectedKind === 'group' ? <p className="text-xs text-muted-foreground">{t('ollama.routing.groupRouteHint')}</p>
          : selectedKind === 'free' ? <p className="text-xs text-muted-foreground">{t('ollama.routing.freeRouteHint')}</p>
            : routing.model ? <p className="text-xs text-muted-foreground">{t('proxy.forcedModel.providerHint')}</p> : null}
        {routing.routeOriginalModel ? <p className="text-xs text-warning">{t('proxy.forcedModel.originalModelOn')}</p> : null}
        {target ? (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-sm" data-forced-model-active={target.id}>
            <span className="text-muted-foreground">{t('proxy.forcedModel.allRequests')}</span>
            <span aria-hidden="true">→</span>
            <code className="min-w-0 break-all font-mono text-xs">{target.id}</code>
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}

export default ForcedModelConfig
