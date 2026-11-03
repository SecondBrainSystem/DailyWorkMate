import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, ExternalLink, Eye, EyeOff, Info, LoaderCircle, Search, Settings } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/hooks/use-toast'
import { useErrorText } from '@/lib/errors'
import { providerIcons } from '@/lib/providerIcons'
import { cn } from '@/lib/utils'
import { API_PRESETS, CUSTOM_API_PRESET, apiPreset, type ApiPreset, type ApiPresetKind, type ApiProviderResult, type ApiProviderUpdate } from '../../../../shared/apiProviders'
import type { Provider } from '@/types/electron'
import { AddressField, HeaderEditor, addressProblem, apiPresetNote, checkHeaderRows, headerCheckFailed, type HeaderRow } from './ApiProviderSettings'

/** Letter badge for vendors without an icon in the app. */
export function ApiProviderIcon({ preset, name, className }: { preset?: string; name: string; className?: string }) {
  const icon = providerIcons[apiPreset(preset)?.icon || '']
  if (icon) return <img src={icon} alt="" className={cn('h-7 w-7 object-contain', className)} />
  const hue = [...(preset || name)].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 360
  return <span aria-hidden="true" className={cn('grid h-7 w-7 place-items-center rounded-lg text-sm font-semibold text-white', className)} style={{ background: `hsl(${hue} 55% 45%)` }}>{name.replace(/[^\p{L}\p{N}]/gu, '').slice(0, 1).toUpperCase()}</span>
}

/** The preset's name in the UI language: `displayName` when it has one, else `name`. */
export const apiPresetName = (preset: ApiPreset, t: (key: string) => string, language = '') => preset.id === CUSTOM_API_PRESET ? t('providers.api.custom')
  : preset.displayName ? (language.startsWith('zh') ? preset.displayName.zh : preset.displayName.en) : preset.name

/** Picker sections: the known kinds in this order, any kind added to the presets later after them, the custom entry last. */
const KIND_ORDER: ApiPresetKind[] = ['vendor', 'relay', 'local']
function presetGroups(presets: ApiPreset[]): Array<{ id: string; presets: ApiPreset[] }> {
  const kinds = [...new Set<string>([...KIND_ORDER, ...presets.map(preset => preset.kind)])]
  return [
    ...kinds.map(kind => ({ id: kind, presets: presets.filter(preset => preset.kind === kind && preset.id !== CUSTOM_API_PRESET) })),
    { id: 'custom', presets: presets.filter(preset => preset.id === CUSTOM_API_PRESET) },
  ].filter(group => group.presets.length > 0)
}

/** An address as the main process stores it: no query, fragment or trailing slash. */
function cleanAddress(value: string): string {
  try {
    const url = new URL(value.trim())
    url.hash = ''; url.search = ''
    return url.toString().replace(/\/+$/, '')
  } catch { return value.trim().replace(/\/+$/, '') }
}
const sameAddress = (a: string, b: string) => !!a.trim() && cleanAddress(a) === cleanAddress(b)
const hostOf = (value: string) => { try { return new URL(value.trim()).host } catch { return value.trim() } }

/** Every search word must appear in the name, id, note (both languages), region labels or hosts. */
function presetMatches(preset: ApiPreset, shownName: string, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return true
  const text = [shownName, preset.name, preset.displayName?.zh, preset.displayName?.en, preset.id, preset.note?.zh, preset.note?.en, ...preset.regions.flatMap(region => [region.label, hostOf(region.baseUrl)])]
    .filter(Boolean).join('\n').toLowerCase()
  return words.every(word => text.includes(word))
}

const chip = 'inline-flex shrink-0 items-center rounded-full px-1.5 py-px text-[0.6875rem] font-medium leading-4'

/**
 * Add an official API key: pick a vendor, relay or local server, choose its region or plan, paste the key.
 * The key is verified by reading the model list. Which provider the key lands in is decided by the main
 * process: an address that is already set up gets the key as another account.
 */
export function AddApiProviderDialog({ open, onOpenChange, providers, initialPreset, onAdded, onOpenSettings }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  providers: Provider[]
  /** Open straight on a vendor's form, e.g. to add another key. */
  initialPreset?: string
  onAdded: (result: ApiProviderResult, name: string) => void
  /** Opens the settings of a provider that is already set up (its headers and addresses are edited there). */
  onOpenSettings?: (providerId: string) => void
}) {
  const { t, i18n } = useTranslation()
  const { toast } = useToast()
  const errorText = useErrorText()
  const language = i18n.language || ''
  const [query, setQuery] = useState('')
  const [presetId, setPresetId] = useState('')
  const [regionId, setRegionId] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [showKey, setShowKey] = useState(false)
  /** Replaces the region's chat address; '' keeps it. Required for the custom entry. */
  const [baseUrl, setBaseUrl] = useState('')
  const [name, setName] = useState('')
  const [rows, setRows] = useState<HeaderRow[]>([])
  /** `undefined` follows the region's address; '' means none. */
  const [anthropic, setAnthropic] = useState<string>()
  const [responses, setResponses] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const preset = apiPreset(presetId)
  const custom = presetId === CUSTOM_API_PRESET
  const region = preset?.regions.find(item => item.id === regionId) ?? preset?.regions[0]
  const keyOptional = !!preset?.keyOptional
  const apiProviders = useMemo(() => providers.filter(provider => provider.upstreamKind === 'api'), [providers])
  const configured = useMemo(() => new Set(apiProviders.map(provider => provider.apiPreset)), [apiProviders])
  const groups = useMemo(() => presetGroups(API_PRESETS)
    .map(group => ({ ...group, presets: group.presets.filter(item => presetMatches(item, apiPresetName(item, t, language), query)) }))
    .filter(group => group.presets.length > 0), [query, t, language])

  // The chat address the key is for, and whether a provider of this preset already serves it.
  const address = custom ? baseUrl.trim() : baseUrl.trim() || region?.baseUrl || ''
  const existing = preset ? apiProviders.find(provider => provider.apiPreset === preset.id && sameAddress(provider.apiEndpoint, address)) : undefined
  const regionTaken = (id: string, regionBase: string) => apiProviders.some(provider => provider.apiPreset === preset?.id && (provider.apiRegion ? provider.apiRegion === id : sameAddress(provider.apiEndpoint, regionBase)))
  // A region's Anthropic and Responses addresses apply only at the region's own chat address.
  const atRegion = region && sameAddress(address, region.baseUrl) ? region : undefined
  const defaults = { anthropic: atRegion?.anthropicBaseUrl ?? '', responses: atRegion?.responsesBaseUrl ?? '' }
  const anthropicValue = anthropic ?? defaults.anthropic
  const responsesValue = responses ?? defaults.responses

  const headerCheck = checkHeaderRows(rows, t)
  const anthropicProblem = existing ? '' : addressProblem(anthropicValue, t)
  const responsesProblem = existing ? '' : addressProblem(responsesValue, t)
  const invalid = !existing && (headerCheckFailed(headerCheck) || !!anthropicProblem || !!responsesProblem)
  const ready = !!preset && (keyOptional || !!apiKey.trim()) && (!custom || !!baseUrl.trim()) && !invalid

  const resetForm = () => { setRegionId(''); setApiKey(''); setShowKey(false); setBaseUrl(''); setName(''); setRows([]); setAnthropic(undefined); setResponses(undefined); setError('') }
  useEffect(() => {
    if (!open) return
    setQuery(''); setPresetId(initialPreset || ''); resetForm(); setBusy(false)
  }, [open, initialPreset])

  const choosePreset = (id: string) => { setPresetId(id); resetForm() }
  const chooseRegion = (id: string) => { setRegionId(id); setBaseUrl(''); setAnthropic(undefined); setResponses(undefined); setError('') }

  const submit = async () => {
    if (!preset || busy || !ready) return
    setBusy(true); setError('')
    const shownName = existing?.name ?? (custom ? (name.trim() || hostOf(baseUrl)) : preset.regions.length > 1 && region ? `${apiPresetName(preset, t, language)} · ${region.label}` : apiPresetName(preset, t, language))
    // A provider that is already set up keeps its own headers and addresses; they are changed in its settings.
    const headers = existing ? {} : headerCheck.headers
    try {
      const result = await window.electronAPI.app.addApiProvider({
        presetId: preset.id, regionId: region?.id, apiKey: apiKey.trim(),
        ...(baseUrl.trim() && baseUrl.trim() !== region?.baseUrl ? { baseUrl: baseUrl.trim() } : {}),
        ...(custom ? { name } : {}),
        ...(Object.keys(headers).length ? { headers } : {}),
      })
      const addresses: Omit<ApiProviderUpdate, 'providerId'> = result.addedKey || existing ? {} : {
        ...(anthropicValue.trim() !== defaults.anthropic ? { anthropicBaseUrl: anthropicValue.trim() || null } : {}),
        ...(responsesValue.trim() !== defaults.responses ? { responsesBaseUrl: responsesValue.trim() || null } : {}),
      }
      if (Object.keys(addresses).length) {
        // The key is in; a refused address must not hide that, so it is reported on its own.
        try { await window.electronAPI.app.updateApiProvider({ providerId: result.providerId, ...addresses }) }
        catch (failure) { toast({ title: t('providers.api.addressesNotSaved'), description: errorText(failure, t('providers.operationFailed')), variant: 'destructive' }) }
      }
      onAdded(result, shownName)
      onOpenChange(false)
    } catch (failure) { setError(errorText(failure, t('providers.operationFailed'))) }
    finally { setBusy(false) }
  }

  const note = apiPresetNote(preset, language)
  const regionWord = preset?.regionLabel === 'plan' ? t('providers.api.plan') : t('providers.api.region')

  return <Dialog open={open} onOpenChange={next => { if (!busy) onOpenChange(next) }}>
    <DialogContent className="flex max-h-[88vh] max-w-2xl flex-col gap-0 p-0" data-api-dialog={preset ? 'form' : 'picker'}>
      <DialogHeader className="space-y-1.5 px-6 pb-4 pr-12 pt-6 text-left">
        <DialogTitle className="flex items-center gap-2">
          {preset && !initialPreset && <Button variant="ghost" size="icon" className="-ml-2 h-8 w-8 shrink-0" disabled={busy} onClick={() => { setPresetId(''); setError('') }} aria-label={t('common.back')}><ArrowLeft className="h-4 w-4" /></Button>}
          {preset && <ApiProviderIcon preset={preset.id} name={apiPresetName(preset, t, language)} className="h-6 w-6 shrink-0" />}
          <span className="min-w-0 break-words">{preset ? apiPresetName(preset, t, language) : t('providers.api.add')}</span>
        </DialogTitle>
        {note && <p className="text-sm text-foreground/80" data-api-note="">{note}</p>}
        <DialogDescription>{preset ? existing ? t('providers.api.existing') : preset.protocol === 'anthropic' ? t('providers.api.claudeProtocol') : t('providers.api.openaiCompatible') : t('providers.api.chooseHint')}</DialogDescription>
        {!preset && <div className="relative pt-2">
          <Search className="pointer-events-none absolute left-3 top-[calc(50%+0.25rem)] h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" value={query} autoFocus aria-label={t('providers.api.search')} placeholder={t('providers.api.search')} className="pl-9" data-api-search=""
            onChange={event => setQuery(event.target.value)} />
        </div>}
      </DialogHeader>

      {!preset ? <div className="min-h-0 flex-1 overflow-y-auto border-t px-6 pb-6 pt-4">
        {groups.length === 0 ? <p className="py-8 text-center text-sm text-muted-foreground" data-api-no-match="">{t('providers.api.noMatch', { query: query.trim() })}</p>
          : <div className="grid gap-5">{groups.map(group => <section key={group.id} aria-labelledby={'api-kind-' + group.id} data-api-kind={group.id}>
            <h3 id={'api-kind-' + group.id} className="mb-2 text-xs font-medium text-muted-foreground">
              {t('providers.api.kind.' + group.id, { defaultValue: group.id })} <span className="tabular-nums">· {group.presets.length}</span>
            </h3>
            <ul className="grid grid-cols-1 gap-2 min-[480px]:grid-cols-2 md:grid-cols-3">
              {group.presets.map(item => {
                const shown = apiPresetName(item, t, language)
                const itemNote = apiPresetNote(item, language)
                return <li key={item.id} className="min-w-0">
                  <button type="button" data-api-preset={item.id} onClick={() => choosePreset(item.id)}
                    className="flex h-full w-full items-start gap-3 rounded-lg border p-3 text-left transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                    <ApiProviderIcon preset={item.id} name={shown} className="shrink-0" />
                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-sm font-medium" title={shown}>{shown}</span>
                        {configured.has(item.id) && item.id !== CUSTOM_API_PRESET && <span className={cn(chip, 'bg-success/10 text-success')}>{t('providers.api.configured')}</span>}
                      </span>
                      <span className="mt-0.5 line-clamp-2 text-xs text-muted-foreground" title={itemNote || undefined}>
                        {itemNote || (item.protocol === 'anthropic' ? 'Messages API' : 'OpenAI API')}
                      </span>
                    </span>
                  </button>
                </li>
              })}
            </ul>
          </section>)}</div>}
      </div> : <form className="flex min-h-0 flex-1 flex-col" onSubmit={event => { event.preventDefault(); void submit() }}>
        <div className="grid min-h-0 flex-1 gap-4 overflow-y-auto border-t px-6 py-5">
          {custom && <div className="grid gap-2">
            <Label htmlFor="api-name">{t('providers.api.name')}</Label>
            <Input id="api-name" value={name} maxLength={50} disabled={busy} placeholder={t('providers.api.namePlaceholder')} onChange={event => setName(event.target.value)} />
          </div>}
          {custom && <div className="grid gap-2">
            <Label htmlFor="api-base-url">{t('providers.api.baseUrl')}</Label>
            <Input id="api-base-url" value={baseUrl} required disabled={busy} spellCheck={false} placeholder="https://example.com/v1" onChange={event => setBaseUrl(event.target.value)} />
          </div>}
          {!custom && preset.regions.length > 1 && <fieldset className="grid gap-2" data-api-regions="" disabled={busy}>
            <legend className="mb-2 text-sm font-medium">{regionWord}</legend>
            <div className="grid grid-cols-1 gap-2 min-[480px]:grid-cols-2">
              {preset.regions.map(item => <label key={item.id} className="flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-sm transition-colors hover:bg-muted/60 has-[:checked]:border-primary has-[:checked]:bg-primary/5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:disabled]:cursor-not-allowed">
                <input type="radio" name="api-region" value={item.id} checked={item.id === region?.id} onChange={() => chooseRegion(item.id)} className="mt-0.5 h-4 w-4 shrink-0 accent-primary" data-api-region={item.id} />
                <span className="min-w-0 flex-1">
                  <span className="block break-words leading-snug">{item.label}</span>
                  {(item.plan || regionTaken(item.id, item.baseUrl)) && <span className="mt-1 flex flex-wrap gap-1">
                    {item.plan && <span className={cn(chip, 'bg-warning/15 text-foreground/80')}>{t('providers.api.plan')}</span>}
                    {regionTaken(item.id, item.baseUrl) && <span className={cn(chip, 'bg-success/10 text-success')}>{t('providers.api.configured')}</span>}
                  </span>}
                </span>
              </label>)}
            </div>
          </fieldset>}
          {region?.plan && <p className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs leading-relaxed" data-api-plan-hint="">
            <Info className="mt-px h-3.5 w-3.5 shrink-0 text-warning" />{t('providers.api.planHint')}
          </p>}
          <div className="grid gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label htmlFor="api-key">
                API Key
                {keyOptional ? <span className="ml-1.5 font-normal text-muted-foreground" data-key-optional="">{t('providers.api.keyOptional')}</span>
                  : <span className="ml-0.5 text-destructive" aria-hidden="true" title={t('providers.api.required')} data-required-mark="">*</span>}
              </Label>
              {region && <button type="button" className="inline-flex items-center gap-1 text-xs text-primary hover:underline" onClick={() => { void window.electronAPI.app.openExternal(region.keyUrl) }}>{keyOptional ? t('providers.api.website') : t('providers.api.getKey')}<ExternalLink className="h-3 w-3" /></button>}
            </div>
            <div className="relative">
              <Input id="api-key" type={showKey ? 'text' : 'password'} value={apiKey} required={!keyOptional} disabled={busy} autoComplete="off" spellCheck={false}
                placeholder={keyOptional ? t('providers.api.keyOptionalPlaceholder') : preset.keyPlaceholder || 'API key'} className="pr-10" onChange={event => setApiKey(event.target.value)} />
              <button type="button" className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground" aria-label={showKey ? t('providers.api.hideKey') : t('providers.api.showKey')} onClick={() => setShowKey(value => !value)}>{showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}</button>
            </div>
          </div>
          <details className="rounded-lg border" data-api-advanced="">
            <summary className="cursor-pointer select-none rounded-lg px-3 py-2.5 text-sm text-muted-foreground hover:text-foreground">{t('providers.api.advanced')}</summary>
            <div className="grid gap-5 border-t px-3 pb-4 pt-3">
              {!custom && <div className="grid gap-1.5">
                <Label htmlFor="api-base-override">{t('providers.api.baseUrl')}</Label>
                <Input id="api-base-override" value={baseUrl || region?.baseUrl || ''} disabled={busy} spellCheck={false} className="font-mono text-xs" onChange={event => setBaseUrl(event.target.value)} />
              </div>}
              {existing ? <div className="grid gap-2 rounded-md bg-muted/50 px-3 py-2.5 text-xs text-muted-foreground" data-api-existing-settings="">
                <p>{t('providers.api.existingSettings')}</p>
                {onOpenSettings && <Button type="button" variant="outline" size="sm" className="justify-self-start" disabled={busy} onClick={() => onOpenSettings(existing.id)}>
                  <Settings className="mr-1.5 h-3.5 w-3.5" />{t('providers.api.settings.open')}
                </Button>}
              </div> : <>
                <HeaderEditor rows={rows} onChange={setRows} hints={preset.headerHints} problems={headerCheck} disabled={busy} />
                <AddressField id="api-anthropic-url" label={t('providers.api.anthropicUrl')} value={anthropicValue} onChange={setAnthropic} fallback={defaults.anthropic} problem={anthropicProblem} disabled={busy} />
                <AddressField id="api-responses-url" label={t('providers.api.responsesUrl')} value={responsesValue} onChange={setResponses} fallback={defaults.responses} problem={responsesProblem} disabled={busy} />
              </>}
            </div>
          </details>
          {/* The main process's own message says what is wrong with the key, address or headers. */}
          {error && <p role="alert" className="whitespace-pre-line break-words text-sm text-destructive">{error}</p>}
        </div>
        <DialogFooter className="gap-2 border-t px-6 py-4 sm:space-x-0">
          <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
          <Button type="submit" disabled={busy || !ready}>
            {busy && <LoaderCircle className="mr-2 h-4 w-4 animate-spin" />}{busy ? t('providers.api.verifying') : t('providers.api.verifyAndAdd')}
          </Button>
        </DialogFooter>
      </form>}
    </DialogContent>
  </Dialog>
}
