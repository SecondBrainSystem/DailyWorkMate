import { BrowserWindow, app, shell, nativeTheme, dialog, screen } from 'electron'
import { join } from 'path'
import { storeManager } from '../store/store'
import { registerCopyContextMenu } from './copyContextMenu'
import { TrayManager } from '../tray/TrayManager'
import { registerWindowInputFocus, restoreWindowInputFocus, withWindowInputFocus } from './inputFocus'
import { readWindowState, trackWindowState, visibleBounds } from './state'
import { titleBarOverlay, windowBackground, windowChrome } from './chrome'

let mainWindow: BrowserWindow | null = null

export interface WindowOptions {
  width?: number
  height?: number
  minWidth?: number
  minHeight?: number
  title?: string
  show?: boolean
}

export function createWindow(options: WindowOptions = {}): BrowserWindow {
  const {
    width = 1200,
    height = 800,
    minWidth = 800,
    minHeight = 600,
    title = 'DailyWorkMate',
    show = false,
  } = options

  const saved = readWindowState()
  const bounds = saved && visibleBounds(saved, { width: minWidth, height: minHeight }, screen.getDisplayMatching(saved).workArea)

  mainWindow = new BrowserWindow({
    width,
    height,
    ...bounds,
    minWidth,
    minHeight,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      webSecurity: true,
    },
    title,
    show,
    autoHideMenuBar: true,
    ...windowChrome(process.platform, nativeTheme.shouldUseDarkColors),
    backgroundColor: windowBackground(nativeTheme.shouldUseDarkColors),
    icon: app.isPackaged ? join(process.resourcesPath, 'build/icon.png') : join(app.getAppPath(), 'build/icon.png'),
  })

  // The constructor sizes the window with the primary display's scale, which is wrong on a display with another one.
  if (bounds) mainWindow.setBounds(bounds)

  registerWindowInputFocus(mainWindow)
  registerCopyContextMenu(mainWindow, () => storeManager.prefersChinese())
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  mainWindow.webContents.on('will-navigate', (event, url) => {
    const isDev = process.env.NODE_ENV === 'development'
    const devUrl = process.env.ELECTRON_RENDERER_URL || 'http://localhost:5173'
    const prodPrefix = 'file://'

    if (isDev) {
      if (!url.startsWith(devUrl)) {
        event.preventDefault()
        if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
      }
    } else {
      if (!url.startsWith(prodPrefix)) {
        event.preventDefault()
        if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
      }
    }
  })

  mainWindow.webContents.on('will-prevent-unload', event => {
    // A committed quit already asked about unsaved changes before stopping any service.
    if (app.isQuitting) { event.preventDefault(); return }
    const chinese = app.getLocale().startsWith('zh')
    const discard = dialog.showMessageBoxSync(mainWindow!, { type: 'question', message: chinese ? '有未保存的修改，或回复还没写完。仍要离开吗？' : 'There are unsaved changes, or a reply is still being written. Leave anyway?', buttons: chinese ? ['留在这里', '放弃并离开'] : ['Stay', 'Discard and leave'], defaultId: 0, cancelId: 0 }) === 1
    if (discard) event.preventDefault()
    else restoreWindowInputFocus(mainWindow!)
  })

  mainWindow.once('ready-to-show', () => {
    if (saved?.maximized) mainWindow?.maximize()
    mainWindow?.show()
    mainWindow?.focus()
    // Only from here on do changes come from the user rather than from restoring the saved place.
    if (mainWindow) trackWindowState(mainWindow)
  })

  mainWindow.on('close', (event) => {
    if (!app.isQuitting) {
      try {
        const config = storeManager.getConfig()
        if (config.minimizeToTray) {
          event.preventDefault()
          mainWindow?.hide()
          TrayManager.getInstance().notifyHiddenOnce()
        } else if (process.platform !== 'darwin') {
          event.preventDefault()
          app.quit()
        }
      } catch (error) {
        console.error('[Window] Failed to get config during close:', error)
      }
    }
  })

  // The Windows caption buttons are drawn over the page's toolbar; they follow the theme chosen in the app
  // (applyNativeTheme sets nativeTheme.themeSource from it), so they never show as a band of the other theme.
  const window = mainWindow
  const followTheme = () => {
    if (!window.isDestroyed()) window.setTitleBarOverlay(titleBarOverlay(nativeTheme.shouldUseDarkColors))
  }
  if (process.platform === 'win32') nativeTheme.on('updated', followTheme)

  mainWindow.on('closed', () => {
    nativeTheme.off('updated', followTheme)
    mainWindow = null
  })

  return mainWindow
}

export function getMainWindow(): BrowserWindow | null {
  return mainWindow
}

// Pages register unsaved changes as beforeunload listeners; a synthetic event asks them without unloading.
const UNSAVED_PROBE = "(() => { const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented })()"
/**
 * Ask about unsaved changes while every service still runs, so "keep editing" cannot leave the app
 * open after cleanup. Resolves true when quitting may continue.
 */
export async function confirmDiscardUnsavedChanges(timeout = 3000): Promise<boolean> {
  const window = mainWindow
  if (!window || window.isDestroyed() || window.webContents.isCrashed()) return true
  let timer: NodeJS.Timeout | undefined
  let unsaved: unknown
  try {
    unsaved = await Promise.race([window.webContents.executeJavaScript(UNSAVED_PROBE),
      new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('The page did not answer')), timeout) })])
  } catch (error) {
    // A hung or crashed page has nothing it could still save.
    console.error('[Window] Could not check for unsaved changes before quitting:', error instanceof Error ? error.message : String(error))
    return true
  } finally { clearTimeout(timer) }
  if (unsaved !== true || window.isDestroyed()) return true
  const chinese = app.getLocale().startsWith('zh')
  const { response } = await withWindowInputFocus(window, () => dialog.showMessageBox(window, { type: 'question', message: chinese ? '有未保存的修改，或回复还没写完。仍要退出吗？' : 'There are unsaved changes, or a reply is still being written. Quit anyway?',
    buttons: chinese ? ['留在这里', '放弃并退出'] : ['Stay', 'Discard and quit'], defaultId: 0, cancelId: 0, noLink: true }))
  return response === 1
}

export function showWindow(): void {
  if (mainWindow) {
    if (mainWindow.isMinimized()) {
      mainWindow.restore()
    }
    mainWindow.show()
    mainWindow.focus()
  }
}

export function hideWindow(): void {
  mainWindow?.hide()
}

export function minimizeWindow(): void {
  mainWindow?.minimize()
}

export function maximizeWindow(): void {
  if (mainWindow) {
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize()
    } else {
      mainWindow.maximize()
    }
  }
}

export function closeWindow(): void {
  mainWindow?.close()
}

export function isWindowVisible(): boolean {
  return mainWindow?.isVisible() ?? false
}

export function isWindowMaximized(): boolean {
  return mainWindow?.isMaximized() ?? false
}

export function isWindowMinimized(): boolean {
  return mainWindow?.isMinimized() ?? false
}

export function loadUrl(url: string): Promise<void> {
  return mainWindow?.loadURL(url) ?? Promise.resolve()
}

export function loadFile(filePath: string): Promise<void> {
  return mainWindow?.loadFile(filePath) ?? Promise.resolve()
}

export function reloadWindow(): void {
  mainWindow?.reload()
}

export function openDevTools(): void {
  mainWindow?.webContents.openDevTools()
}

export function closeDevTools(): void {
  mainWindow?.webContents.closeDevTools()
}

export function toggleDevTools(): void {
  mainWindow?.webContents.toggleDevTools()
}
