import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { AppConfig } from '@/types/electron'
import i18n from '@/i18n'
import { toast } from '@/hooks/use-toast'
import { DEFAULT_TYPOGRAPHY, normalizeTypography, type TypographySettings } from '../../../shared/typography'

let configWrites: Promise<unknown> = Promise.resolve()
let pendingConfigWrites = 0

export type Theme = 'light' | 'dark' | 'system'
export type Language = 'zh-CN' | 'en-US'
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
export type OAuthProxyMode = 'system' | 'none'

interface SettingsState {
  uiTypography: TypographySettings
  theme: Theme
  setTheme: (theme: Theme) => void
  sidebarCollapsed: boolean
  toggleSidebar: () => void
  setSidebarCollapsed: (collapsed: boolean) => void
  /** Fully hidden (not just collapsed to icons); toggled from the top bar. */
  sidebarHidden: boolean
  toggleSidebarHidden: () => void
  oauthProxyMode: OAuthProxyMode
  setOauthProxyMode: (mode: OAuthProxyMode) => void
  language: Language
  setLanguage: (language: Language) => void
  autoStart: boolean
  setAutoStart: (enabled: boolean) => void
  autoStartProxy: boolean
  setAutoStartProxy: (enabled: boolean) => void
  minimizeToTray: boolean
  setMinimizeToTray: (enabled: boolean) => void
  logLevel: LogLevel
  setLogLevel: (level: LogLevel) => void
  logRetentionDays: number
  setLogRetentionDays: (days: number) => void
  config: AppConfig | null
  setConfig: (config: AppConfig) => void
  isSaving: boolean
  updateConfig: (updates: Partial<AppConfig>) => Promise<boolean>
  fetchConfig: () => Promise<void>
}

export const SETTINGS_STORAGE_KEY = 'dailyworkmate-settings'
const THEMES: readonly Theme[] = ['light', 'dark', 'system']
const LANGUAGES: readonly Language[] = ['zh-CN', 'en-US']

/** Reads the theme and language from a persisted settings snapshot; anything malformed is ignored. */
function displayFromPersistedSettings(raw: string | null): { theme?: Theme; language?: Language } {
  if (!raw) return {}
  try {
    const state = (JSON.parse(raw) as { state?: { theme?: unknown; language?: unknown } } | null)?.state
    return {
      theme: THEMES.includes(state?.theme as Theme) ? state?.theme as Theme : undefined,
      language: LANGUAGES.includes(state?.language as Language) ? state?.language as Language : undefined,
    }
  } catch (error) {
    console.warn('[Settings] Ignoring unreadable settings from another window:', error instanceof Error ? error.name : 'invalid data')
    return {}
  }
}

export function themeFromPersistedSettings(raw: string | null): Theme | undefined {
  return displayFromPersistedSettings(raw).theme
}

/**
 * The tray and main windows share localStorage but each holds its own store, so a theme or
 * language picked in one window must be adopted by the other when its storage event arrives.
 * Nothing else is taken: a full rehydrate would reset the in-memory config.
 */
export function syncThemeAcrossWindows(target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window): () => void {
  const changed = (event: StorageEvent) => {
    if (event.key !== SETTINGS_STORAGE_KEY || !event.newValue) return
    const { theme, language } = displayFromPersistedSettings(event.newValue)
    const current = useSettingsStore.getState()
    const newTheme = theme && theme !== current.theme ? { theme } : {}
    const newLanguage = language && language !== current.language ? { language } : {}
    const updates = { ...newTheme, ...newLanguage }
    if (Object.keys(updates).length === 0) return
    useSettingsStore.setState(updates)
    // setState also stored this window's older sidebar and font settings; put back what the other window wrote.
    event.storageArea?.setItem(SETTINGS_STORAGE_KEY, event.newValue)
    if (newLanguage.language) void i18n.changeLanguage(newLanguage.language)
  }
  target.addEventListener('storage', changed)
  return () => target.removeEventListener('storage', changed)
}

/**
 * The theme lives in localStorage; main keeps a copy for title bars, native dialogs and the first
 * window colour. Queued behind other config writes and read when its turn comes, so quick
 * toggles end on the last choice. Never rejects: the page itself does not depend on it.
 */
export function syncThemeToMain(): Promise<void> {
  const result = configWrites.then(async () => {
    const api = window.electronAPI?.config
    if (!api?.get || !api.update) return
    try {
      const { theme } = useSettingsStore.getState()
      if ((await api.get()).theme !== theme) await api.update({ theme })
    } catch (error) {
      console.warn('[Settings] Could not pass the theme to the main process:', error instanceof Error ? error.message : String(error))
    }
  })
  configWrites = result
  return result
}

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set, get) => ({
      uiTypography: { ...DEFAULT_TYPOGRAPHY },
      theme: 'system',
      setTheme: (theme) => set({ theme }),
      sidebarCollapsed: false,
      toggleSidebar: () => set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),
      setSidebarCollapsed: (collapsed) => set({ sidebarCollapsed: collapsed }),
      sidebarHidden: false,
      toggleSidebarHidden: () => set((state) => ({ sidebarHidden: !state.sidebarHidden })),
      oauthProxyMode: 'system',
      setOauthProxyMode: (mode) => get().updateConfig({ oauthProxyMode: mode }),
      language: 'en-US',
      setLanguage: (language) => get().updateConfig({ language }),
      autoStart: false,
      setAutoStart: (enabled) => get().updateConfig({ autoStart: enabled }),
      autoStartProxy: false,
      setAutoStartProxy: (enabled) => get().updateConfig({ autoStartProxy: enabled }),
      minimizeToTray: true,
      setMinimizeToTray: (enabled) => get().updateConfig({ minimizeToTray: enabled }),
      logLevel: 'info',
      setLogLevel: (level) => get().updateConfig({ logLevel: level }),
      logRetentionDays: 30,
      setLogRetentionDays: (days) => get().updateConfig({ logRetentionDays: days }),
      config: null,
      isSaving: false,
      setConfig: (config) => {
        const language = config.language || 'en-US'
        set({
          config,
          uiTypography: normalizeTypography(config.uiTypography),
          autoStart: config.autoStart,
          autoStartProxy: config.autoStartProxy,
          minimizeToTray: config.minimizeToTray,
          logLevel: config.logLevel,
          logRetentionDays: config.logRetentionDays,
          oauthProxyMode: config.oauthProxyMode || 'system',
          language,
        })
        void i18n.changeLanguage(language)
      },
      updateConfig: (updates) => {
        pendingConfigWrites += 1
        set({ isSaving: true })
        const result = configWrites.then(async () => {
          try {
            if (!await window.electronAPI.config.update(updates)) {
              throw new Error(i18n.t('common.saveFailed'))
            }
            get().setConfig(await window.electronAPI.config.get())
            // An imported backup carries a theme; the one shown here is the authority, so take it over.
            if (updates.theme) set({ theme: updates.theme })
            return true
          } catch (error) {
            console.error('Failed to update config:', error)
            toast({
              title: i18n.t('common.error'),
              description: error instanceof Error ? error.message : i18n.t('common.saveFailed'),
              variant: 'destructive',
            })
            return false
          } finally {
            pendingConfigWrites -= 1
            set({ isSaving: pendingConfigWrites > 0 })
          }
        })
        configWrites = result.catch(() => undefined)
        return result
      },
      fetchConfig: async () => {
        await configWrites
        try {
          get().setConfig(await window.electronAPI.config.get())
        } catch (error) {
          console.error('Failed to fetch config:', error)
        }
      },
    }),
    {
      name: SETTINGS_STORAGE_KEY,
      partialize: ({ theme, language, uiTypography, sidebarCollapsed, sidebarHidden }) => ({ theme, language, uiTypography, sidebarCollapsed, sidebarHidden }),
      merge: (persisted, current) => ({ ...current, ...persisted as Partial<SettingsState>,
        config: null, uiTypography: normalizeTypography((persisted as Partial<SettingsState> | undefined)?.uiTypography), isSaving: false }),
      onRehydrateStorage: () => (state) => {
        if (state?.language) {
          i18n.changeLanguage(state.language)
        }
      },
    }
  )
)
