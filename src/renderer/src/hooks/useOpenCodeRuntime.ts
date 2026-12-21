import { useEffect, useRef, useState } from 'react'
import type { OpenCodeRuntimeStatus } from '@shared/companion'

// Only the official source tree of a V2 release is opened from the status the main process reports.
const RELEASE_URL = /^https:\/\/github\.com\/anomalyco\/opencode\/tree\/v2\.\d+\.\d+$/
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error)

/**
 * The OpenCode V2 runtime and its update, for every place that offers it (the Assistant's OpenCode dialog and
 * Settings → About). The main process refuses an installation while a task is running; `blocked` lets a caller that
 * already knows of one keep the button off instead.
 */
export function useOpenCodeRuntime({ blocked = false, onInstalled }: {
  blocked?: boolean
  /** The runtime was replaced: what depends on its version (model lists, the snapshot) may be read again. */
  onInstalled?: () => void | Promise<void>
} = {}) {
  const api = window.electronAPI?.companion
  const supported = typeof api?.openCodeStatus === 'function'
  const [status, setStatus] = useState<OpenCodeRuntimeStatus | null>(null)
  const [action, setAction] = useState<'load' | 'check' | 'install' | null>(supported ? 'load' : null)
  const [error, setError] = useState('')
  const [installed, setInstalled] = useState(false)
  const mounted = useRef(true)
  const installedRef = useRef(onInstalled)
  installedRef.current = onInstalled

  useEffect(() => {
    mounted.current = true
    if (supported) {
      void api.openCodeStatus()
        .then(value => { if (mounted.current) setStatus(value) })
        .catch(reason => { if (mounted.current) setError(messageOf(reason)) })
        .finally(() => { if (mounted.current) setAction(current => current === 'load' ? null : current) })
    }
    return () => { mounted.current = false }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // A check or an installation started elsewhere (the daily check, the other place that offers it) is followed too.
  useEffect(() => {
    if (!supported || (!status?.checking && !status?.installing)) return
    let cancelled = false
    const timer = setInterval(() => {
      void api.openCodeStatus()
        .then(value => { if (!cancelled) setStatus(value) })
        .catch(reason => { if (!cancelled) setError(messageOf(reason)) })
    }, 1500)
    return () => { cancelled = true; clearInterval(timer) }
  }, [status?.checking, status?.installing]) // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (install: boolean) => {
    if (!supported || action || (install && blocked)) return
    setAction(install ? 'install' : 'check')
    setError('')
    setInstalled(false)
    try {
      const value = await (install ? api.installOpenCodeUpdate() : api.checkOpenCodeUpdate())
      if (!mounted.current) return
      setStatus(value)
      if (install && !value.error) {
        setInstalled(true)
        setAction(null)
        // The runtime is in place whatever becomes of the lists that are read again after it.
        try { await installedRef.current?.() } catch (reason) { console.warn('[OpenCode] Refresh after update:', reason) }
      }
    } catch (reason) {
      if (mounted.current) setError(messageOf(reason))
    } finally {
      if (mounted.current) setAction(null)
    }
  }

  const installing = action === 'install' || !!status?.installing
  const checking = action === 'check' || !!status?.checking
  return {
    /** False where the page runs without the assistant's API (some test fixtures). */
    supported,
    status,
    loading: action === 'load',
    checking,
    installing,
    busy: action !== null || checking || installing,
    /** Something can be installed: a newer release, or no runtime at all. */
    canInstall: !!status && (status.updateAvailable || status.source === 'missing'),
    /** The installed version is the latest one that was found. */
    current: !installed && !!status?.currentVersion && !!status.latestVersion && !status.updateAvailable && !status.error,
    installed: installed && !error,
    error: error || status?.error || '',
    releaseUrl: status?.releaseUrl && RELEASE_URL.test(status.releaseUrl) ? status.releaseUrl : '',
    check: () => { void run(false) },
    install: () => { void run(true) },
    openRelease: (url: string) => { void window.electronAPI.app.openExternal(url).catch(reason => { if (mounted.current) setError(messageOf(reason)) }) },
  }
}

export type OpenCodeRuntimeModel = ReturnType<typeof useOpenCodeRuntime>
