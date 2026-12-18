import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { BrowserWindow, Rectangle } from 'electron'
import { dataDirectory } from '../dataDirectory.ts'
import { writeFileAtomicSync } from '../lib/atomicFile.ts'

/** Position and size of the window when it is not maximized, so leaving that state later restores them. */
export interface WindowState extends Rectangle { maximized: boolean }
interface Size { width: number; height: number }

const SAVE_DELAY = 500
/** Windows draws an invisible resize border around windows, so one at the screen edge lies slightly outside. */
const BORDER = process.platform === 'win32' ? 8 : 0
const file = () => join(dataDirectory(), 'window.json')

export function readWindowState(target = file()): WindowState | undefined {
  try {
    const saved = JSON.parse(readFileSync(target, 'utf8')) as Partial<WindowState> | null
    // Electron throws for numbers outside its own range, which would keep the application from starting.
    if (saved && [saved.x, saved.y, saved.width, saved.height].every(value => Number.isInteger(value) && Math.abs(value!) < 1_000_000) && typeof saved.maximized === 'boolean') {
      return { x: saved.x!, y: saved.y!, width: saved.width!, height: saved.height!, maximized: saved.maximized }
    }
    console.warn('[Window] Invalid window position; using the default')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[Window] Unable to read the window position:', error)
  }
  return undefined
}

/**
 * Fit saved bounds into the work area of the display they belong to now: monitors are unplugged, moved and
 * change their resolution between two starts. The work area wins over the minimum size on a smaller screen.
 */
export function visibleBounds(saved: Rectangle, minimum: Size, workArea: Rectangle): Rectangle {
  const width = Math.min(Math.max(saved.width, minimum.width), workArea.width + 2 * BORDER)
  const height = Math.min(Math.max(saved.height, minimum.height), workArea.height + BORDER)
  return {
    x: Math.max(workArea.x - BORDER, Math.min(saved.x, workArea.x + workArea.width + BORDER - width)),
    y: Math.max(workArea.y, Math.min(saved.y, workArea.y + workArea.height + BORDER - height)),
    width, height,
  }
}

type TrackedWindow = Pick<BrowserWindow, 'getNormalBounds' | 'isMaximized' | 'isMinimized' | 'isFullScreen' | 'isDestroyed'> & { on(event: string, listener: () => void): unknown }

/** Remember the window's place: shortly after the last change, and at once when the window is closed or hidden. */
export function trackWindowState(window: TrackedWindow, target = file(), delay = SAVE_DELAY): void {
  let timer: NodeJS.Timeout | undefined
  let changed = false
  const save = () => {
    clearTimeout(timer); timer = undefined
    // A minimized window does not say whether it was maximized; keep what was saved before.
    if (!changed || window.isDestroyed() || window.isMinimized()) return
    changed = false
    try {
      const { x, y, width, height } = window.getNormalBounds()
      mkdirSync(dirname(target), { recursive: true })
      writeFileAtomicSync(target, JSON.stringify({ x, y, width, height, maximized: window.isMaximized() } satisfies WindowState, null, 2))
    } catch (error) { console.warn('[Window] Unable to save the window position:', error) }
  }
  const schedule = () => {
    if (window.isFullScreen()) return
    changed = true
    clearTimeout(timer)
    timer = setTimeout(save, delay)
    timer.unref()
  }
  for (const event of ['resize', 'move', 'maximize', 'unmaximize']) window.on(event, schedule)
  window.on('close', save)
  window.on('closed', () => clearTimeout(timer))
}
