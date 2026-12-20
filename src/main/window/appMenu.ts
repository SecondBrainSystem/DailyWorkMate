import { Menu, type MenuItemConstructorOptions } from 'electron'

/**
 * Replaces Electron's default menu. Its Reload (Ctrl+R), Force Reload and Close (Ctrl+W) shortcuts would reload the
 * page in the middle of a reply or hide the window by accident, and its English labels were never translated.
 * Windows and Linux need no menu (text editing shortcuts work without one); macOS keeps the app, edit and window menus,
 * which Cmd+Q and Cmd+C/V rely on.
 */
export function installApplicationMenu(platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'darwin') { Menu.setApplicationMenu(null); return }
  const template: MenuItemConstructorOptions[] = [{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
