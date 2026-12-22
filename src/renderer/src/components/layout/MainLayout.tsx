import { lazy, Suspense, useEffect, useState } from 'react'
import ErrorBoundary from '@/components/ErrorBoundary'
import { useProxyStore } from '@/stores/proxyStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useDailyNoteStore } from '@/stores/dailyNoteStore'
import { Outlet, useLocation } from 'react-router-dom'
import { Sidebar } from './Sidebar'
import { Header } from './Header'
import { NavigationGuardDialog } from './navigationGuard'
import { ShortcutsDialog } from './ShortcutsDialog'
import { PageVisibleContext, ToolbarNavSlotContext, ToolbarSlotContext } from './toolbarSlot'
import { TYPOGRAPHY_FONTS } from '../../../../shared/typography'
const Companion = lazy(() => import('@/pages/Companion').then(m => ({ default: m.Companion })))
const Chat = lazy(() => import('@/pages/Chat').then(m => ({ default: m.Chat })))

export function MainLayout() {
  const { pathname } = useLocation()
  const [companionLoaded, setCompanionLoaded] = useState(pathname === '/')
  // The Daily Todo note belongs to the Assistant, also when it is opened over another page.
  const noteOpened = useDailyNoteStore(state => state.floating)
  useEffect(() => { if (pathname === '/' || noteOpened) setCompanionLoaded(true) }, [pathname, noteOpened])
  // AI Chat also stays mounted once opened, so a reply keeps running while another page is shown.
  const [chatLoaded, setChatLoaded] = useState(pathname === '/chat')
  useEffect(() => { if (pathname === '/chat') setChatLoaded(true) }, [pathname])
  const kept = pathname === '/' || pathname === '/chat'
  const typography = useSettingsStore(state => state.uiTypography)
  const sidebarHidden = useSettingsStore(state => state.sidebarHidden)
  const [toolbarSlot, setToolbarSlot] = useState<HTMLElement | null>(null)
  const [toolbarNavSlot, setToolbarNavSlot] = useState<HTMLElement | null>(null)
  useEffect(() => {
    const root = document.documentElement
    root.style.setProperty('--app-font-size', typography.fontSize + 'px')
    root.style.setProperty('--app-font-family', TYPOGRAPHY_FONTS[typography.fontFamily])
    root.style.setProperty('--app-font-weight', String(typography.fontWeight))
  }, [typography.fontSize, typography.fontFamily, typography.fontWeight])
  useEffect(() => {
    const { fetchConfig, setConfig } = useSettingsStore.getState()
    const unsubscribe = window.electronAPI?.config?.onConfigChanged?.(config => { setConfig(config); useProxyStore.setState({ appConfig: config, modelMappings: Object.values(config.modelMappings), loadBalanceStrategy: config.loadBalanceStrategy }) })
    void fetchConfig()
    return () => unsubscribe?.()
  }, [])

  return (
    <ToolbarSlotContext.Provider value={toolbarSlot}>
    <ToolbarNavSlotContext.Provider value={toolbarNavSlot}>
    <div className={'app-shell' + (sidebarHidden ? ' is-sidebar-hidden' : '')}>
      {!sidebarHidden && <Sidebar />}
      <div className="app-main">
        <Header pageSlot={setToolbarSlot} navSlot={setToolbarNavSlot} />
        <main className="app-content">
          {companionLoaded && <div className="app-page" hidden={pathname !== '/'}><PageVisibleContext.Provider value={pathname === '/'}><ErrorBoundary><Suspense fallback={null}><Companion visible={pathname === '/'} /></Suspense></ErrorBoundary></PageVisibleContext.Provider></div>}
          {chatLoaded && <div className="app-page" hidden={pathname !== '/chat'}><PageVisibleContext.Provider value={pathname === '/chat'}><ErrorBoundary><Suspense fallback={null}><Chat visible={pathname === '/chat'} /></Suspense></ErrorBoundary></PageVisibleContext.Provider></div>}
          {/* "/" and "/chat" render nothing here (those pages above stay mounted); an empty padded page would add a page scroll. */}
          <div className="app-page" key={pathname} hidden={kept}>
            <PageVisibleContext.Provider value={!kept}><ErrorBoundary><Outlet /></ErrorBoundary></PageVisibleContext.Provider>
          </div>
        </main>
      </div>
      <NavigationGuardDialog />
      <ShortcutsDialog />
    </div>
    </ToolbarNavSlotContext.Provider>
    </ToolbarSlotContext.Provider>
  )
}
