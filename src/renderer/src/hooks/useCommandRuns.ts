import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { runsActivity } from '@/lib/commandRuns'
import type { CommandRunSummary } from '@shared/orchestration'

const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason)

/** All runs of commanders. They keep working while the page shows something else. */
export function useCommandRuns(visible: boolean) {
  const { t } = useTranslation()
  const api = window.electronAPI?.orchestration
  const [runs, setRuns] = useState<CommandRunSummary[]>([]), [loaded, setLoaded] = useState(false), [error, setError] = useState('')
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set())
  const status = useRef(new Map<string, string>()), request = useRef(0)
  const refresh = useCallback(async () => {
    if (!api) return
    const id = ++request.current
    try {
      const next = await api.list()
      if (id !== request.current) return
      // Runs that ended before the application started are no news.
      if (!status.current.size) setSeen(new Set(next.map(run => run.id + ':' + run.updatedAt)))
      for (const run of next) {
        const before = status.current.get(run.id)
        status.current.set(run.id, run.status)
        if (before && before !== run.status && (run.status === 'approval' || run.status === 'done' || run.status === 'waiting')) {
          // The main process shows it only while the window is in the background.
          void window.electronAPI.supervisor?.notify(run.title, t('command.status.' + run.status)).catch(reason => console.error('[Command] Notification:', message(reason)))
        }
      }
      setRuns(next); setLoaded(true); setError('')
    } catch (reason) { if (id === request.current) { setError(message(reason)); setLoaded(true) } }
  }, [api, t])
  const latest = useRef(refresh)
  latest.current = refresh
  useEffect(() => {
    if (!api) return
    void latest.current()
    return api.onChange(() => void latest.current())
  }, [api])
  useEffect(() => { if (visible) setSeen(new Set(runs.map(run => run.id + ':' + run.updatedAt))) }, [visible, runs])
  const activity = useMemo(() => runsActivity(runs, seen), [runs, seen])
  return { available: !!api, runs, loaded, error, activity, refresh }
}
export type CommandRunsModel = ReturnType<typeof useCommandRuns>
