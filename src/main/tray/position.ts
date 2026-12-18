import type { Rectangle } from 'electron'

const MARGIN = 10, GAP = 4

/** Place the popup next to the tray icon, inside the work area of the display that shows the icon. */
export function trayWindowPosition(tray: Rectangle, size: { width: number; height: number }, display: { bounds: Rectangle; workArea: Rectangle }, platform = process.platform): { x: number; y: number } {
  const { bounds, workArea } = display
  // The macOS menu bar is always at the top; other task bars can be at either end.
  const above = platform !== 'darwin' && tray.y > bounds.y + bounds.height / 2
  const x = Math.round(tray.x + tray.width / 2 - size.width / 2)
  const y = Math.round(above ? tray.y - size.height - GAP : tray.y + tray.height + GAP)
  return {
    x: Math.max(workArea.x + MARGIN, Math.min(x, workArea.x + workArea.width - size.width - MARGIN)),
    y: Math.max(workArea.y, Math.min(y, workArea.y + workArea.height - size.height - MARGIN)),
  }
}
