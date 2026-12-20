import { BrowserWindow, screen, Rectangle } from 'electron'
import path from 'path'
import { trayWindowPosition } from './position'

const isMac = process.platform === 'darwin'

export class TrayWindow {
  private window: BrowserWindow | null = null
  private isShowing: boolean = false

  constructor() {
    this.createWindow()
  }

  private createWindow(): void {
    this.window = new BrowserWindow({
      width: 340,
      height: 460,
      show: false,
      frame: false,
      fullscreenable: false,
      resizable: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      hasShadow: true,
      ...(isMac
        ? {
            vibrancy: 'under-window',
            visualEffectState: 'active',
          }
        : {
            backgroundColor: '#00000000',
          }),
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        sandbox: false,
        nodeIntegration: false,
        contextIsolation: true,
      },
    })

    if (process.env.NODE_ENV === 'development' && process.env.ELECTRON_RENDERER_URL) {
      this.window.loadURL(`${process.env.ELECTRON_RENDERER_URL}#tray`)
    } else {
      this.window.loadFile(path.join(__dirname, '../renderer/index.html'), {
        hash: 'tray',
      })
    }

    this.window.on('blur', () => {
      if (this.isShowing) return
      if (!this.window?.webContents.isDevToolsOpened()) {
        this.hide()
      }
    })
  }

  public show(trayBounds: Rectangle): void {
    if (!this.window) return

    this.isShowing = true

    const { x, y } = trayWindowPosition(trayBounds, this.window.getBounds(), screen.getDisplayMatching(trayBounds))
    this.window.setPosition(x, y, false)

    this.window.setOpacity(0)
    this.window.show()
    this.window.focus()

    let opacity = 0
    const fadeInterval = setInterval(() => {
      opacity += 0.15
      if (opacity >= 1) {
        this.window?.setOpacity(1)
        clearInterval(fadeInterval)
        setTimeout(() => {
          this.isShowing = false
        }, 100)
      } else {
        this.window?.setOpacity(opacity)
      }
    }, 16)
  }

  public hide(): void {
    this.window?.hide()
  }

  public toggle(trayBounds: Rectangle): void {
    if (this.window?.isVisible()) {
      this.hide()
    } else {
      this.show(trayBounds)
    }
  }

  public isVisible(): boolean {
    return this.window?.isVisible() ?? false
  }

  public setHeight(height: number): void {
    if (!this.window) return
    const [width] = this.window.getSize()
    const newHeight = Math.min(Math.max(height, 100), 800)
    this.window.setSize(width, newHeight, false)
  }

  public destroy(): void {
    this.window?.close()
    this.window = null
  }
}
