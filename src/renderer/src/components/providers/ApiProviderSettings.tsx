import { useEffect, useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { LoaderCircle, Plus, RotateCcw, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useErrorText } from '@/lib/errors'
import { apiPreset, type ApiPreset, type ApiProviderUpdate, type ApiProviderUpdateResult, type ApiRegion } from '../../../../shared/apiProviders'
import type { Provider } from '@/types/electron'

type T = (key: string, options?: Record<string, unknown>) => string

/** The preset's one-line note in the UI language. */
export function apiPresetNote(preset: ApiPreset | undefined, language: string): string {
  if (!preset?.note) return ''
  return language.startsWith('zh') ? preset.note.zh : preset.note.en
}

// Same rules as validateApiHeaders in the main process, which has the final say.
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding'])
export const MAX_HEADERS = 32
const MAX_HEADER_VALUE = 4096

export interface HeaderRow { key: number; name: string; value: string }
let rowSequence = 0
export const headerRow = (name = '', value = ''): HeaderRow => ({ key: ++rowSequence, name, value })
export const headerRows = (headers: Record<string, string> | undefined): HeaderRow[] => Object.entries(headers ?? {}).map(([name, value]) => headerRow(name, value))

export interface HeaderCheck {
  headers: Record<string, string>
  /** Problems by row key. */
  rows: Record<number, string>
  /** A problem with the list as a whole. */
  list?: string
}

/** Rows to a header object; rows left completely empty are ignored. */
export function checkHeaderRows(rows: HeaderRow[], t: T): HeaderCheck {
  const filled = rows.filter(row => row.name.trim() || row.value.trim())
  const seen = new Set<string>()
  const problems: Array<[number, string]> = []
  const entries: Array<[string, string]> = []
  for (const row of filled) {
    const name = row.name.trim()
    const lower = name.toLowerCase()
    const problem = !name ? t('providers.api.headerNameMissing')
      : name.length > 256 || !HEADER_NAME.test(name) ? t('providers.api.headerNameInvalid')
        : FORBIDDEN_HEADERS.has(lower) ? t('providers.api.headerForbidden', { name })
          : seen.has(lower) ? t('providers.api.headerDuplicate', { name })
            : /[\r\n\0]/.test(row.value) ? t('providers.api.headerValueNewline')
              : row.value.length > MAX_HEADER_VALUE ? t('providers.api.headerValueTooLong', { max: MAX_HEADER_VALUE })
                : ''
    if (name) seen.add(lower)
    if (problem) problems.push([row.key, problem])
    else entries.push([name, row.value.trim()])
  }
  return {
    headers: Object.fromEntries(entries),
    rows: Object.fromEntries(problems),
    ...(filled.length > MAX_HEADERS ? { list: t('providers.api.headerTooMany', { max: MAX_HEADERS }) } : {}),
  }
}

export const headerCheckFailed = (check: HeaderCheck) => !!check.list || Object.keys(check.rows).length > 0

const sameHeaders = (a: Record<string, string>, b: Record<string, string>) => JSON.stringify(Object.entries(a)) === JSON.stringify(Object.entries(b))

/** Empty is fine (no address); anything else must be an http(s) address without credentials. */
export function addressProblem(value: string, t: T): string {
  const text = value.trim()
  if (!text) return ''
  try {
    const url = new URL(text)
    if (text.length > 2048 || !['http:', 'https:'].includes(url.protocol)) return t('providers.api.addressInvalid')
    if (url.username || url.password) return t('providers.api.addressCredentials')
    return ''
  } catch { return t('providers.api.addressInvalid') }
}

/** Request header editor; `hints` are the vendor's documented headers, offered as one-click rows. */
export function HeaderEditor({ rows, onChange, hints = [], problems, disabled }: {
  rows: HeaderRow[]
  onChange: (rows: HeaderRow[]) => void
  hints?: string[]
  problems: HeaderCheck
  disabled?: boolean
}) {
  const { t } = useTranslation()
  // Focus the row just added: its name for a blank row, its value for a suggested header.
  const labelId = useId()
  const [focus, setFocus] = useState<{ key: number; field: 'name' | 'value' }>()
  const present = new Set(rows.map(row => row.name.trim().toLowerCase()))
  const offered = hints.filter(hint => !present.has(hint.toLowerCase()))
  const full = rows.length >= MAX_HEADERS
  const add = (name = '') => {
    const row = headerRow(name)
    setFocus({ key: row.key, field: name ? 'value' : 'name' })
    onChange([...rows, row])
  }
  return <div role="group" aria-labelledby={labelId} className="grid gap-2" data-header-editor="">
    <div>
      <p id={labelId} className="text-sm font-medium">{t('providers.api.headers')}</p>
      <p className="mt-0.5 text-xs text-muted-foreground">{t('providers.api.headersHint')}</p>
    </div>
    {rows.map((row, index) => {
      const label = row.name.trim() || String(index + 1)
      const problem = problems.rows[row.key]
      return <div key={row.key} className="grid gap-1" data-header-row={index}>
        <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-center gap-2">
          <Input value={row.name} disabled={disabled} autoFocus={focus?.key === row.key && focus.field === 'name'} spellCheck={false} autoComplete="off" maxLength={256}
            aria-label={t('providers.api.headerName')} aria-invalid={!!problem} placeholder={t('providers.api.headerName')} className="font-mono text-xs" data-header-name=""
            onChange={event => onChange(rows.map(item => item.key === row.key ? { ...item, name: event.target.value } : item))} />
          <Input value={row.value} disabled={disabled} autoFocus={focus?.key === row.key && focus.field === 'value'} spellCheck={false} autoComplete="off"
            aria-label={t('providers.api.headerValueFor', { name: label })} placeholder={t('providers.api.headerValue')} className="font-mono text-xs" data-header-value=""
            onChange={event => onChange(rows.map(item => item.key === row.key ? { ...item, value: event.target.value } : item))} />
          <Button type="button" variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground hover:text-destructive" disabled={disabled}
            aria-label={t('providers.api.removeHeader', { name: label })} title={t('providers.api.removeHeader', { name: label })}
            onClick={() => onChange(rows.filter(item => item.key !== row.key))}><Trash2 className="h-4 w-4" /></Button>
        </div>
        {problem && <p className="text-xs text-destructive" data-header-problem="">{problem}</p>}
      </div>
    })}
    {problems.list && <p className="text-xs text-destructive" data-header-problem="">{problems.list}</p>}
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" size="sm" disabled={disabled || full} onClick={() => add()} data-header-add="">
        <Plus className="mr-1 h-3.5 w-3.5" />{t('providers.api.addHeader')}
      </Button>
      {offered.map(hint => <Button key={hint} type="button" variant="ghost" size="sm" disabled={disabled || full} className="font-mono text-xs" data-header-hint={hint}
        title={t('providers.api.addSuggestedHeader', { name: hint })} onClick={() => add(hint)}>
        <Plus className="mr-1 h-3.5 w-3.5" />{hint}
      </Button>)}
    </div>
  </div>
}

/** Anthropic or Responses base address, with the preset default one click away. */
export function AddressField({ id, label, value, onChange, fallback, problem, disabled }: {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  /** The preset region's address; '' when the preset has none for this address. */
  fallback: string
  problem: string
  disabled?: boolean
}) {
  const { t } = useTranslation()
  return <div className="grid gap-1.5">
    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
      <Label htmlFor={id}>{label}</Label>
      {fallback && value.trim() !== fallback && <button type="button" disabled={disabled} className="inline-flex items-center gap-1 text-xs text-primary hover:underline disabled:opacity-50" onClick={() => onChange(fallback)} data-address-restore={id}>
        <RotateCcw className="h-3 w-3" />{t('providers.api.addressRestore')}
      </button>}
    </div>
    <Input id={id} value={value} disabled={disabled} spellCheck={false} autoComplete="off" inputMode="url" aria-invalid={!!problem}
      placeholder={t('providers.api.addressEmpty')} className="font-mono text-xs" onChange={event => onChange(event.target.value)} />
    <p className={problem ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>
      {problem || (fallback ? t('providers.api.addressDefault', { url: fallback }) : t('providers.api.addressNone'))}
    </p>
  </div>
}

/** The preset region a stored provider belongs to: its saved region, else the region with its address. */
export function apiRegionOf(provider: Pick<Provider, 'apiPreset' | 'apiEndpoint' | 'apiRegion'>): ApiRegion | undefined {
  const regions = apiPreset(provider.apiPreset)?.regions ?? []
  return provider.apiRegion ? regions.find(region => region.id === provider.apiRegion) : regions.find(region => region.baseUrl === provider.apiEndpoint)
}

/**
 * What the settings form starts from. A provider saved before regions existed gets its region's addresses
 * from the main process on the next update, so they are shown as already set.
 */
function startingPoint(provider: Provider) {
  const region = apiRegionOf(provider)
  const atAddress = region && region.baseUrl === provider.apiEndpoint ? region : undefined
  const migrating = !provider.apiRegion && !!atAddress
  return {
    region,
    defaults: { anthropic: atAddress?.anthropicBaseUrl ?? '', responses: atAddress?.responsesBaseUrl ?? '' },
    anthropic: provider.apiAnthropicEndpoint ?? (migrating ? atAddress?.anthropicBaseUrl ?? '' : ''),
    responses: provider.apiResponsesEndpoint ?? (migrating ? atAddress?.responsesBaseUrl ?? '' : ''),
  }
}

/**
 * Settings of an API provider that is already set up: its extra request headers and its Anthropic Messages
 * and OpenAI Responses addresses. The chat address and keys are not edited here.
 */
export function ApiProviderSettings({ provider, open, onOpenChange, onSaved }: {
  provider?: Provider
  open: boolean
  onOpenChange: (open: boolean) => void
  onSaved: (result: ApiProviderUpdateResult, name: string) => void
}) {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const preset = apiPreset(provider?.apiPreset)
  const start = useMemo(() => provider ? startingPoint(provider) : undefined, [provider])
  const [rows, setRows] = useState<HeaderRow[]>([])
  const [anthropic, setAnthropic] = useState('')
  const [responses, setResponses] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  // Start over each time the dialog opens; a provider list reload while it is open keeps the edits.
  useEffect(() => {
    if (!open || !provider || !start) return
    setRows(headerRows(provider.headers)); setAnthropic(start.anthropic); setResponses(start.responses); setError(''); setBusy(false)
  }, [open, provider?.id])

  const headerCheck = checkHeaderRows(rows, t)
  const anthropicProblem = addressProblem(anthropic, t)
  const responsesProblem = addressProblem(responses, t)
  const invalid = headerCheckFailed(headerCheck) || !!anthropicProblem || !!responsesProblem
  const changes: Omit<ApiProviderUpdate, 'providerId'> = provider && start ? {
    ...(sameHeaders(headerCheck.headers, provider.headers ?? {}) ? {} : { headers: headerCheck.headers }),
    ...(anthropic.trim() === start.anthropic ? {} : { anthropicBaseUrl: anthropic.trim() || null }),
    ...(responses.trim() === start.responses ? {} : { responsesBaseUrl: responses.trim() || null }),
  } : {}
  const dirty = Object.keys(changes).length > 0

  const save = async () => {
    if (!provider || busy || invalid || !dirty) return
    setBusy(true); setError('')
    try {
      const result = await window.electronAPI.app.updateApiProvider({ providerId: provider.id, ...changes })
      onSaved(result, provider.name)
      onOpenChange(false)
    } catch (failure) { setError(errorText(failure, t('providers.operationFailed'))) }
    finally { setBusy(false) }
  }

  const note = apiPresetNote(preset, i18n.language || '')
  return <Dialog open={open && !!provider} onOpenChange={next => { if (!busy) onOpenChange(next) }}>
    <DialogContent className="flex max-h-[88vh] max-w-2xl flex-col gap-0 p-0" data-api-settings={provider?.id}>
      <DialogHeader className="border-b px-6 pb-4 pr-12 pt-6 text-left">
        <DialogTitle>{t('providers.api.settings.title', { name: provider?.name ?? '' })}</DialogTitle>
        {note && <p className="text-sm text-foreground/80" data-api-note="">{note}</p>}
        <DialogDescription>{t('providers.api.settings.description')}</DialogDescription>
      </DialogHeader>
      {provider && start && <form className="flex min-h-0 flex-1 flex-col" onSubmit={event => { event.preventDefault(); void save() }}>
        <div className="grid min-h-0 flex-1 gap-5 overflow-y-auto px-6 py-5">
          <dl className="grid gap-1 rounded-lg border bg-muted/40 px-3 py-2.5 text-sm">
            <dt className="text-xs text-muted-foreground">{t('providers.api.settings.chatAddress')}{start.region ? ' · ' + start.region.label : ''}</dt>
            <dd className="break-all font-mono text-xs">{provider.apiEndpoint}</dd>
            <dd className="text-xs text-muted-foreground">{t('providers.api.settings.chatAddressHint')}</dd>
          </dl>
          <HeaderEditor rows={rows} onChange={setRows} hints={preset?.headerHints} problems={headerCheck} disabled={busy} />
          <div className="grid gap-4">
            <AddressField id="api-settings-anthropic" label={t('providers.api.anthropicUrl')} value={anthropic} onChange={setAnthropic} fallback={start.defaults.anthropic} problem={anthropicProblem} disabled={busy} />
            <AddressField id="api-settings-responses" label={t('providers.api.responsesUrl')} value={responses} onChange={setResponses} fallback={start.defaults.responses} problem={responsesProblem} disabled={busy} />
          </div>
          {error && <p role="alert" className="whitespace-pre-line break-words text-sm text-destructive">{error}</p>}
        </div>
        <DialogFooter className="gap-2 border-t px-6 py-4 sm:space-x-0">
          <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
          <Button type="submit" disabled={busy || invalid || !dirty} data-api-settings-save="">
            {busy && <LoaderCircle className="mr-2 h-4 w-4 animate-spin" />}{t('common.save')}
          </Button>
        </DialogFooter>
      </form>}
    </DialogContent>
  </Dialog>
}

export default ApiProviderSettings
