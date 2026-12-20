import {
  Tray,
  Menu,
  nativeImage,
  Notification,
  app,
  BrowserWindow,
  ipcMain,
  MenuItemConstructorOptions,
  clipboard,
} from 'electron'
import path from 'path'
import { existsSync, writeFileSync } from 'fs'
import { TrayWindow } from './TrayWindow'
import { ConfigManager } from '../store/config'
import { storeManager } from '../store/store'
import { proxyServer } from '../proxy/server'

const isWindows = process.platform === 'win32'
const isLinux = process.platform === 'linux'

function getIconPath(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'build/icon.png')
  }
  return path.join(__dirname, '../../build/icon.png')
}

function loadAppIcon(): import('electron').NativeImage {
  const iconPath = getIconPath()
  
  try {
    let icon = nativeImage.createFromPath(iconPath)
    if (!icon.isEmpty()) {
      if (process.platform === 'darwin') {
        icon = icon.resize({ width: 18, height: 18 })
      }
      return icon
    }
  } catch (error) {
    console.error('Failed to load app icon:', error)
  }
  
  return createFallbackIcon()
}

function createFallbackIcon(): import('electron').NativeImage {
  const size = 22
  const canvas = Buffer.alloc(size * size * 4)
  
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const index = (y * size + x) * 4
      const centerX = size / 2
      const centerY = size / 2
      const distance = Math.sqrt((x - centerX) ** 2 + (y - centerY) ** 2)
      
      if (distance < size / 2 - 1) {
        canvas[index] = 59
        canvas[index + 1] = 130
        canvas[index + 2] = 246
        canvas[index + 3] = 255
      } else {
        canvas[index + 3] = 0
      }
    }
  }
  
  return nativeImage.createFromBuffer(canvas, { width: size, height: size })
}

/** The OpenAI-compatible base URL a client on this machine uses; a wildcard bind is reached via loopback. */
export function clientBaseUrl(host: string, port: number): string {
  const bare = host.trim().replace(/^\[(.*)\]$/, '$1')
  const local = bare === '' || bare === '0.0.0.0' || bare === '::' ? '127.0.0.1' : bare
  return `http://${local.includes(':') ? `[${local}]` : local}:${port}/v1`
}

export class TrayManager {
  private unsubscribeStatus?: () => void
  notifyBackground(message?: string): void {
    const chinese = storeManager.prefersChinese()
    const text = message || (chinese ? '工作任务仍在后台运行，可从托盘重新打开。' : 'Tasks are still running in the background. Reopen DailyWorkMate from the tray.')
    if (process.platform === 'win32') this.tray?.displayBalloon({ title: 'DailyWorkMate', content: text })
    else if (Notification.isSupported()) new Notification({ title: 'DailyWorkMate', body: text }).show()
  }
  /**
   * The first time closing the window only hides it (minimize to tray), say where the app went.
   * Shown once per profile; the marker file lives next to the app's other user data.
   */
  notifyHiddenOnce(): void {
    const marker = path.join(app.getPath('userData'), 'tray-hint-shown')
    try {
      if (existsSync(marker)) return
      writeFileSync(marker, new Date().toISOString())
    } catch (error) {
      console.error('[Tray] Unable to record the tray hint:', error)
    }
    const chinese = storeManager.prefersChinese()
    this.notifyBackground(chinese
      ? 'DailyWorkMate 仍在后台运行，点托盘图标即可重新打开。不想这样？可在 设置 → 通用设置 关闭“最小化到托盘”。'
      : 'DailyWorkMate keeps running in the background; click the tray icon to reopen it. To quit on close instead, turn off "Minimize to tray" in Settings → General.')
  }
  private static instance: TrayManager
  private tray: Tray | null = null
  private trayWindow: TrayWindow | null = null
  private mainWindow: BrowserWindow | null = null
  /** Recreates the main window when it was closed (e.g. on macOS) or destroyed. */
  private openWindow?: () => Promise<void>
  private isRunning: boolean = false

  private constructor() {}

  public static getInstance(): TrayManager {
    if (!TrayManager.instance) {
      TrayManager.instance = new TrayManager()
    }
    return TrayManager.instance
  }

  public create(mainWindow: BrowserWindow, openWindow?: () => Promise<void>): void {
    this.mainWindow = mainWindow
    this.openWindow = openWindow ?? this.openWindow
    if (this.tray) return

    this.mainWindow = mainWindow
    if (process.platform === 'darwin') {
      this.trayWindow = new TrayWindow()
    }

    const icon = loadAppIcon()

    this.tray = new Tray(icon)
    this.tray.setToolTip('DailyWorkMate — Your daily work companion')

    this.setupEventHandlers()
    this.updateContextMenu()
    this.setupIpcHandlers()
    this.unsubscribeStatus?.()
    this.unsubscribeStatus = proxyServer.subscribeStatus(running => this.updateProxyStatus(running))
    this.updateProxyStatus(proxyServer.isRunning())
  }

  private setupEventHandlers(): void {
    if (!this.tray) return

    if (isLinux) {
      this.tray.setContextMenu(this.buildMenu())
      this.tray.on('click', () => {
        this.openDashboard()
      })
    } else if (isWindows) {
      this.tray.on('click', () => {
        this.openDashboard()
      })
      this.tray.on('right-click', () => {
        this.tray?.popUpContextMenu(this.buildMenu())
      })
    } else {
      this.tray.on('click', () => {
        this.toggleWindow()
      })
      this.tray.on('right-click', () => {
        this.tray?.popUpContextMenu(this.buildMenu())
      })
    }
  }

  private setupIpcHandlers(): void {
    ipcMain.on('tray:open-dashboard', () => {
      this.openDashboard()
    })

    ipcMain.on('tray:resize', (_event, height: number) => {
      this.trayWindow?.setHeight(height)
      if (this.trayWindow?.isVisible()) {
        const bounds = this.tray?.getBounds()
        if (bounds) {
          this.trayWindow.show(bounds)
        }
      }
    })

    ipcMain.on('tray:set-height', (_event, height: number) => {
      this.trayWindow?.setHeight(height)
    })

    // Quitting asks for confirmation first; app.isQuitting is set only once the user confirms.
    ipcMain.on('tray:quit-app', () => {
      app.quit()
    })
  }

  private toggleWindow(): void {
    const bounds = this.tray?.getBounds()
    if (bounds && this.trayWindow) {
      this.trayWindow.toggle(bounds)
    }
  }

  private openDashboard(): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      if (this.mainWindow.isMinimized()) {
        this.mainWindow.restore()
      }
      this.mainWindow.show()
      this.mainWindow.focus()
    } else if (!app.isQuitting && this.openWindow) {
      void this.openWindow().catch(error => console.error('[Tray] Unable to reopen the main window:', error))
    } else if (!this.openWindow) {
      console.error('[Tray] The main window is closed and cannot be recreated')
    }
    this.trayWindow?.hide()
  }

  private buildMenu(): Menu {
    const isZh = storeManager.prefersChinese()
    const template: MenuItemConstructorOptions[] = [
      {
        label: isZh
          ? `状态: ${this.isRunning ? '运行中' : '已停止'}`
          : `Status: ${this.isRunning ? 'Running' : 'Stopped'}`,
        enabled: false,
      },
      {
        label: isZh
          ? this.isRunning
            ? '停止本地服务'
            : '启动本地服务'
          : this.isRunning
            ? 'Stop local service'
            : 'Start local service',
        click: () => {
          void (async () => {
            const config = ConfigManager.get()
            const success = await (proxyServer.isRunning() ? proxyServer.stop() : proxyServer.start(config.proxyPort, config.proxyHost))
            this.updateProxyStatus(proxyServer.isRunning())
            if (!success) console.error('[Tray] Proxy operation failed')
          })().catch(error => console.error('[Tray] Proxy operation failed:', error))
        },
      },
      {
        label: isZh ? '复制接口地址' : 'Copy API base URL',
        click: () => {
          const current = ConfigManager.get()
          clipboard.writeText(clientBaseUrl(current.proxyHost || '127.0.0.1', current.proxyPort))
        },
      },
      { type: 'separator' },
      {
        label: isZh ? '打开主界面' : 'Open Dashboard',
        click: () => this.openDashboard(),
      },
      {
        label: isZh ? '退出 DailyWorkMate' : 'Quit DailyWorkMate',
        click: () => {
          app.quit()
        },
      },
    ]

    return Menu.buildFromTemplate(template)
  }

  private updateContextMenu(): void {
    if (!this.tray) return
    if (isLinux) {
      this.tray.setContextMenu(this.buildMenu())
    }
  }

  public updateProxyStatus(running: boolean): void {
    this.isRunning = running
    this.updateContextMenu()
  }

  public destroy(): void {
    this.unsubscribeStatus?.(); this.unsubscribeStatus = undefined
    this.trayWindow?.destroy()
    this.tray?.destroy()
    this.tray = null
    this.trayWindow = null
  }
}

export function createTrayManager(mainWindow: BrowserWindow, openWindow?: () => Promise<void>): TrayManager {
  const manager = TrayManager.getInstance()
  manager.create(mainWindow, openWindow)
  return manager
}
