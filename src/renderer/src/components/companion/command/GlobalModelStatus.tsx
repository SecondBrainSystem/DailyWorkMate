import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Globe, LoaderCircle } from 'lucide-react'
import { useErrorText } from '@/lib/errors'

interface GlobalState { running: boolean; forced: string }

/**
 * For agents on the global local model: the model the global routing forces. When the local API service is stopped or
 * no model is forced, the switches to fix it; `onReady` tells whether such agents can start.
 */
export function GlobalModelStatus({ onReady }: { onReady?: (ready: boolean) => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const [state, setState] = useState<GlobalState | null>(null)
  const [models, setModels] = useState<Array<{ id: string; name: string }> | null>(null)
  const [choice, setChoice] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const load = useCallback(async () => {
    const [status, config] = await Promise.all([window.electronAPI.proxy.getStatus(), window.electronAPI.config.get()])
    const routing = config?.ollamaRouting
    setState({ running: !!status?.isRunning, forced: routing?.forceModel && typeof routing.model === 'string' ? routing.model.trim() : '' })
  }, [])
  useEffect(() => { load().catch(failure => setError(errorText(failure))) }, [load])
  useEffect(() => { onReady?.(!!state?.running && !!state.forced) }, [state, onReady])
  // The models a forced route can use without a node: the free pools.
  useEffect(() => {
    if (!state || state.forced || models) return
    window.electronAPI.ollama.routingModels(false).then(catalogue => { setModels(catalogue.models); setChoice(current => current || catalogue.models[0]?.id || '') },
      failure => { setModels([]); setError(errorText(failure)) })
  }, [state, models])
  const act = async (action: () => Promise<unknown>) => {
    setBusy(true); setError('')
    try { await action(); await load() } catch (failure) { setError(errorText(failure)) } finally { setBusy(false) }
  }
  const enable = () => act(async () => {
    const config = await window.electronAPI.config.get()
    await window.electronAPI.config.update({ ollamaRouting: { ...config.ollamaRouting, forceModel: true, routeOriginalModel: false, model: choice, providerId: '' } })
  })

  if (!state) return <p className="command-note" data-global-model="loading"><LoaderCircle size={13} className="animate-spin" aria-hidden="true" /> {t('command.global.loading')}</p>
  return <div className="command-global" data-global-model={state.running && state.forced ? 'ready' : 'off'} role="group" aria-label={t('command.agent.global')}>
    <p><Globe size={13} aria-hidden="true" />{state.forced ? t('command.global.forced', { model: state.forced }) : t('command.global.off')}</p>
    {state.forced ? <p className="command-note">{t('command.global.hint')}</p>
      : <div className="command-global-actions">
        <select aria-label={t('command.global.model')} value={choice} disabled={busy || !models?.length} onChange={event => setChoice(event.target.value)}>
          {!models?.length && <option value="">{models ? t('command.global.noModels') : t('command.global.loading')}</option>}
          {models?.map(model => <option key={model.id} value={model.id}>{model.name && model.name !== model.id ? model.name + ' · ' + model.id : model.id}</option>)}</select>
        <button type="button" disabled={busy || !choice} onClick={enable}>{t('command.global.enable')}</button>
        <span className="command-note">{t('command.global.effect')}</span>
      </div>}
    {!state.running && <div className="command-global-actions"><span role="alert">{t('command.global.stopped')}</span>
      <button type="button" disabled={busy} onClick={() => act(() => window.electronAPI.proxy.start())}>{t('command.global.start')}</button></div>}
    {error && <p className="command-problem" role="alert">{error}</p>}
  </div>
}
