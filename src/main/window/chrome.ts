import type { BrowserWindowConstructorOptions, TitleBarOverlay } from 'electron'

/**
 * The page draws its toolbar where the title bar was, as a macOS unified toolbar does. On Windows the system keeps
 * its minimize, maximize and close buttons (and Snap layouts) in an overlay at the top right; on macOS the traffic
 * lights sit over the sidebar. Keep the height and colours in sync with `--titlebar-height` and `--bg-toolbar` in
 * `src/renderer/src/index.css`, or the overlay shows as a band of another colour.
 */
export const TITLE_BAR_HEIGHT = 48

const OVERLAY_COLORS = {
  light: { color: '#f5f5f7', symbolColor: '#3c3c43' },
  dark: { color: '#1e1e20', symbolColor: '#e5e5ea' },
} as const

/** Window background before the page paints: the toolbar and page colour of each theme. */
export const windowBackground = (dark: boolean): string => OVERLAY_COLORS[dark ? 'dark' : 'light'].color

export function titleBarOverlay(dark: boolean): TitleBarOverlay {
  return { ...OVERLAY_COLORS[dark ? 'dark' : 'light'], height: TITLE_BAR_HEIGHT }
}

/** Linux keeps the system frame: window managers differ too much for a drawn title bar. */
export function windowChrome(platform: NodeJS.Platform, dark: boolean): Partial<BrowserWindowConstructorOptions> {
  if (platform === 'darwin') return { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 17 } }
  if (platform === 'win32') return { titleBarStyle: 'hidden', titleBarOverlay: titleBarOverlay(dark) }
  return { frame: true }
}
