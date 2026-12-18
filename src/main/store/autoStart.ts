import { app } from 'electron'
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { isolatedProfile } from '../dataDirectory'

/** The file that starts this application again: portable builds and AppImages run from a temporary copy. */
export function launcherPath(): string {
  const { PORTABLE_EXECUTABLE_FILE, APPIMAGE, APPDIR } = process.env
  if (process.platform === 'win32' && PORTABLE_EXECUTABLE_FILE) return PORTABLE_EXECUTABLE_FILE
  // A program started from another AppImage's terminal inherits these variables, so this one must run from that mount.
  if (process.platform === 'linux' && APPIMAGE && APPDIR && process.execPath.startsWith(APPDIR.replace(/\/+$/, '') + '/')) return APPIMAGE
  return process.execPath
}

export function applyAutoStart(enabled: boolean): void {
  // The login entry belongs to the installed application: a source run or demo profile must not replace or remove it.
  if (!app.isPackaged || isolatedProfile()) return
  if (process.platform !== 'linux') { app.setLoginItemSettings({ openAtLogin: enabled, path: launcherPath() }); return }
  const directory = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'autostart')
  // Retire the old desktop entry so upgrades do not launch two applications at login.
  rmSync(join(directory, 'chat2api.desktop'), { force: true })
  const file = join(directory, 'dailyworkmate.desktop')
  if (!enabled) { rmSync(file, { force: true }); return }
  const quote = (value: string) => '"' + value.replace(/["\\`$]/g, '\\$&').replace(/[\r\n]/g, '') + '"'
  const command = quote(launcherPath())
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, '[Desktop Entry]\nType=Application\nName=DailyWorkMate\nExec=' + command + '\nTerminal=false\nX-GNOME-Autostart-enabled=true\n', { mode: 0o600 })
}
