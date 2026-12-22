import { useShallow } from 'zustand/react/shallow'
import { useTranslation } from 'react-i18next'
import { Sun, Moon, Monitor, Languages, Play, Pause, Loader2, PanelLeft, Sparkles, Bot, Crosshair, Keyboard } from 'lucide-react'
import { useLocation } from 'react-router-dom'
import { useGuardedNavigate } from './navigationGuard'
import { useTheme } from '@/hooks/useTheme'
import { useIsChinese } from '@/hooks/useIsChinese'
import { listenerAddress } from '@/components/proxy/listener-utils'
import { cn } from '@/lib/utils'
import { fitToolbar } from '@/lib/toolbarFit'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useSettingsStore, type Theme } from '@/stores/settingsStore'
import { useDailyNoteStore } from '@/stores/dailyNoteStore'
import { noteShown } from '@/lib/dailyNote'
import { TodoNoteIcon } from './TodoNoteIcon'
import { toast } from '@/hooks/use-toast'
import { ToastAction } from '@/components/ui/toast'
import { shortcutLabel, useShortcutHelp } from '@/lib/shortcuts'
import type { AppConfig, ProxyStatus } from '@shared/types'
import { FORCED_MODEL_SETTING, forcedTarget } from '@/lib/forcedModel'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

const AUTO_START_ASKED = 'dailyworkmate.proxy.autoStartAsked'

const themeOptions = [
  { value: 'light', labelKey: 'settings.themeLight', icon: Sun },
  { value: 'dark', labelKey: 'settings.themeDark', icon: Moon },
  { value: 'system', labelKey: 'settings.themeSystem', icon: Monitor },
] as const

// The two conversation pages get a direct switch, always shown: one click apart with or without the sidebar.
const workspaceTabs = [
  { href: '/', labelKey: 'nav.companion', icon: Sparkles },
  { href: '/chat', labelKey: 'nav.chat', icon: Bot },
] as const

/**
 * The window's toolbar, drawn where the title bar was (a macOS unified toolbar): the sidebar switch, the Assistant /
 * AI Chat switch, the button of the Daily Todo note (on every page), the tabs of a sidebar entry with several pages (`navSlot`, filled by SectionLayout), the shown page's
 * title and actions (`pageSlot`, filled by PageHeader), and the only proxy switch, theme picker and language switch in
 * the app; pages link here instead of repeating these controls. Empty parts of the bar move the window. What does not
 * fit gives up its text (lib/toolbarFit.ts).
 */
export function Header({ pageSlot, navSlot }: { pageSlot: (element: HTMLDivElement | null) => void; navSlot: (element: HTMLDivElement | null) => void }) {
  const { t } = useTranslation()
  const { theme, setTheme, isDark } = useTheme()
  const { setLanguage, sidebarHidden, toggleSidebarHidden } = useSettingsStore(useShallow(state => ({ setLanguage: state.setLanguage, sidebarHidden: state.sidebarHidden, toggleSidebarHidden: state.toggleSidebarHidden })))
  const chinese = useIsChinese()
  const { pathname } = useLocation()
  const guardedNavigate = useGuardedNavigate()
  const [proxyEnabled, setProxyEnabled] = useState(false)
  const [proxyLoading, setProxyLoading] = useState(false)
  const [port, setPort] = useState(11434)
  const [host, setHost] = useState('127.0.0.1')
  const [serviceCount, setServiceCount] = useState(0)
  // API requests that are forced onto one model; shown next to the proxy so it is never a surprise.
  const [forcedModel, setForcedModel] = useState<string | undefined>()

  useEffect(() => {
    if (!window.electronAPI?.config?.get) return
    let disposed = false
    const accept = (config: AppConfig) => { if (!disposed) setForcedModel(forcedTarget(config?.ollamaRouting)?.id) }
    void window.electronAPI.config.get().then(accept).catch(error => console.error('[Header] Configuration:', error))
    const unsubscribe = window.electronAPI.config.onConfigChanged?.(accept)
    return () => { disposed = true; unsubscribe?.() }
  }, [])

  useEffect(() => {
    if (!window.electronAPI?.proxy?.onStatusChanged) return

    let disposed = false
    const accept = (status: ProxyStatus) => {
      if (disposed) return
      setProxyEnabled(status.isRunning)
      if (status.port) setPort(status.port)
      setHost(status.host || '127.0.0.1')
      setServiceCount(status.listeners?.filter(listener => listener.isRunning).length ?? (status.isRunning ? 1 : 0))
    }
    const refresh = () => { void window.electronAPI.proxy.getStatus().then(accept).catch(error => console.error('[Header] Proxy status:', error)) }
    const unsubscribe = window.electronAPI.proxy.onStatusChanged(accept)
    refresh()
    const unsubscribeConfig = window.electronAPI.config?.onConfigChanged?.(refresh)

    return () => {
      disposed = true
      unsubscribe()
      unsubscribeConfig?.()
    }
  }, [])

  const handleToggleProxy = async () => {
    if (proxyLoading) return
    setProxyLoading(true)
    try {
      if (proxyEnabled) {
        if (!await window.electronAPI.proxy.stop()) throw new Error(t('header.proxyStopFailed'))
      } else {
        if (!await window.electronAPI.proxy.start()) throw new Error(t('header.proxyStartFailed'))
        offerAutoStart()
      }
    } catch (error) {
      console.error('Failed to toggle proxy:', error)
      toast({
        title: t('common.error'),
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      })
    } finally {
      setProxyLoading(false)
    }
  }

  // After a manual start, offer once to start the local service with the app (Settings → General has the same switch).
  const offerAutoStart = () => {
    const { autoStartProxy, updateConfig } = useSettingsStore.getState()
    let asked = false
    try { asked = localStorage.getItem(AUTO_START_ASKED) === 'true'; localStorage.setItem(AUTO_START_ASKED, 'true') } catch (error) { console.warn('[Header] Auto-start prompt:', error) }
    if (autoStartProxy || asked) return
    toast({
      title: t('header.autoStartTitle'),
      description: t('header.autoStartDescription'),
      action: <ToastAction altText={t('header.autoStartEnable')} onClick={() => {
        void updateConfig({ autoStartProxy: true }).then(saved => { if (!saved) throw new Error(t('header.autoStartFailed')) })
          .catch(error => toast({ title: t('common.error'), description: error instanceof Error ? error.message : String(error), variant: 'destructive' }))
      }}>{t('header.autoStartEnable')}</ToastAction>,
    })
  }

  const toggleLanguage = () => {
    setLanguage(chinese ? 'en-US' : 'zh-CN')
  }

  const proxyAction = proxyEnabled ? serviceCount > 1 ? t('proxyStatus.stopAll') : t('proxyStatus.stop') : t('proxyStatus.start')
  // The switch's selected segment already names a conversation page; its title would only repeat it.
  const switchNamesPage = workspaceTabs.some(tab => tab.href === pathname)
  const noteOpen = useDailyNoteStore(noteShown), toggleNote = useDailyNoteStore(state => state.toggle)
  const bar = useRef<HTMLElement>(null)
  useLayoutEffect(() => fitToolbar(bar.current!), [])

  return (
    <header ref={bar} className={cn('app-topbar', switchNamesPage && 'is-page-named')}>
      <div className="topbar-leading">
        <button
          onClick={toggleSidebarHidden}
          className="topbar-icon-btn"
          title={sidebarHidden ? t('nav.showSidebar') : t('nav.hideSidebar')}
          aria-label={sidebarHidden ? t('nav.showSidebar') : t('nav.hideSidebar')}
          aria-pressed={!sidebarHidden}
        >
          <PanelLeft />
        </button>

        <div className="workspace-switch" role="tablist" aria-label={t('nav.switchWorkspace')}>
          {workspaceTabs.map(({ href, labelKey, icon: Icon }) => (
            <button
              key={href}
              role="tab"
              title={t(labelKey)}
              aria-label={t(labelKey)}
              aria-selected={pathname === href}
              className="workspace-switch-tab"
              onClick={() => guardedNavigate(href)}
            >
              <Icon aria-hidden="true" />
              <span>{t(labelKey)}</span>
            </button>
          ))}
        </div>
        <button type="button" className="topbar-note" data-daily-note-button aria-pressed={noteOpen} title={t(noteOpen ? 'dailyTodo.hide' : 'dailyTodo.show')} aria-label={t(noteOpen ? 'dailyTodo.hide' : 'dailyTodo.show')} onClick={toggleNote}>
          <TodoNoteIcon />
          <span>{t('dailyTodo.button')}</span>
        </button>
      </div>

      <div className="toolbar-nav" ref={navSlot} />
      <div className="toolbar-page" ref={pageSlot} />

      <div className="topbar-trailing">
        <div className={cn('proxy-pill', proxyEnabled && 'proxy-toggle-active')}>
          <span className={cn('proxy-pill-dot', proxyLoading && 'animate-pulse')} />
          <span className="proxy-pill-state">
            {proxyEnabled ? t('dashboard.running') : t('dashboard.stopped')}
          </span>
          <button type="button" className="proxy-pill-label" title={t('proxyStatus.manage')} onClick={() => guardedNavigate('/proxy')}>
            {listenerAddress({ host, port })}
            {serviceCount > 1 && ` +${serviceCount - 1}`}
          </button>
          <button
            onClick={handleToggleProxy}
            disabled={proxyLoading}
            className={cn(
              'proxy-pill-btn disabled:cursor-not-allowed disabled:opacity-60',
              proxyEnabled && 'proxy-toggle-btn-active'
            )}
            title={proxyAction}
            aria-label={proxyAction}
          >
            {proxyLoading ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : proxyEnabled ? (
              <Pause className="h-3 w-3" />
            ) : (
              <Play className="h-3 w-3" />
            )}
          </button>
        </div>
        {forcedModel && (
          <button type="button" className="forced-model-pill" data-forced-model-pill={forcedModel}
            title={t('header.forcedModelHint', { model: forcedModel })} onClick={() => guardedNavigate(FORCED_MODEL_SETTING)}>
            <Crosshair className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span className="truncate">{t('header.forcedModel', { model: forcedModel })}</span>
          </button>
        )}
        <span className="topbar-divider" aria-hidden="true" />
        <button
          onClick={() => useShortcutHelp.getState().setOpen(true)}
          className="topbar-icon-btn topbar-shortcuts"
          title={t('shortcuts.title') + ' (' + shortcutLabel('Mod+/') + ')'}
          aria-label={t('shortcuts.title')}
          aria-keyshortcuts="Control+/"
        >
          <Keyboard />
        </button>
        <button
          onClick={toggleLanguage}
          className="topbar-icon-btn"
          title={chinese ? t('header.switchToEnglish') : t('header.switchToChinese')}
          aria-label={chinese ? t('header.switchToEnglish') : t('header.switchToChinese')}
        >
          <Languages />
        </button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button className="topbar-icon-btn" title={t('settings.theme')} aria-label={t('settings.theme')}>
              {isDark ? <Moon /> : <Sun />}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-[10rem]">
            <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">{t('settings.theme')}</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={theme} onValueChange={(value) => setTheme(value as Theme)}>
              {themeOptions.map(({ value, labelKey, icon: Icon }) => (
                <DropdownMenuRadioItem key={value} value={value} className="gap-2">
                  <Icon className="h-4 w-4 text-muted-foreground" />
                  {t(labelKey)}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  )
}
