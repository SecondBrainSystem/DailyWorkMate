import { lstatSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// lstat also finds App Execution Aliases (Microsoft Store installs), which stat cannot read.
const present = (file: string) => { try { lstatSync(file); return true } catch { return false } }
const variable = (env: NodeJS.ProcessEnv, name: string) => Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1]
const unique = (values: Array<string | undefined>) => [...new Set(values.filter((value): value is string => !!value))]

/**
 * PowerShell for the Terminal panel. PowerShell 7 (pwsh) is preferred: it loads the user's pwsh profile and
 * a current PSReadLine with history predictions. Windows PowerShell 5.1 ships PSReadLine 2.0, which has
 * no predictions and reads a different profile, so it is only the fallback.
 */
export function findPowerShell(env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = present): { file: string; modern: boolean } | undefined {
  const value = (name: string) => variable(env, name)
  const programFiles = unique([value('PROGRAMFILES'), value('PROGRAMW6432'), 'C:\\Program Files'])
  const modern = [
    ...programFiles.flatMap(dir => [path.win32.join(dir, 'PowerShell', '7', 'pwsh.exe'), path.win32.join(dir, 'PowerShell', '7-preview', 'pwsh.exe')]),
    ...(value('PATH') || '').split(';').filter(Boolean).map(dir => path.win32.join(dir, 'pwsh.exe')),
    ...(value('LOCALAPPDATA') ? [path.win32.join(value('LOCALAPPDATA')!, 'Microsoft', 'WindowsApps', 'pwsh.exe')] : []),
  ].find(exists)
  if (modern) return { file: modern, modern: true }
  const legacy = windowsPowerShell(env)
  return exists(legacy) ? { file: legacy, modern: false } : undefined
}
export const windowsPowerShell = (env: NodeJS.ProcessEnv = process.env) => path.win32.join(variable(env, 'SYSTEMROOT') || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

export type ShellFamily = 'powershell' | 'bash' | 'zsh' | 'fish' | 'nu' | 'plain'
/** A shell installed on this computer, started by its full path. */
export interface DiscoveredShell { file: string; label: string; family: ShellFamily; flavor?: 'git' | 'cygwin' }

// Where shells are looked for, and in which order they are offered, follows
// t8y2/motty (Apache-2.0): internal/localshell/discovery_windows.go and discovery_unix.go.

/** Windows shells besides the PowerShell, CMD and WSL entries every installation has. */
export function discoverWindowsShells(env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = present): DiscoveredShell[] {
  const value = (name: string) => variable(env, name)
  const join = path.win32.join
  const folders = (value('PATH') || '').split(';').filter(Boolean)
  const home = value('USERPROFILE')
  const git = [
    ...unique([value('PROGRAMW6432'), value('PROGRAMFILES'), value('PROGRAMFILES(X86)'), value('LOCALAPPDATA') && join(value('LOCALAPPDATA')!, 'Programs')]).map(dir => join(dir, 'Git', 'bin', 'bash.exe')),
    ...(home ? [join(home, 'scoop', 'apps', 'git', 'current', 'bin', 'bash.exe')] : []),
    // Other folders: the installer puts <Git>\cmd (or more of its folders) on PATH.
    ...unique(folders.map(dir => /^(.+?)[\\/](?:cmd|bin|usr[\\/]bin|mingw(?:64|32)[\\/]bin|clangarm64[\\/]bin)[\\/]?$/i.exec(dir)?.[1])).filter(root => exists(join(root, 'git-cmd.exe'))).map(root => join(root, 'bin', 'bash.exe')),
  ].find(exists)
  const cygwin = ['C:\\cygwin64\\bin\\bash.exe', 'C:\\cygwin\\bin\\bash.exe'].find(exists)
  const nu = [...folders.map(dir => join(dir, 'nu.exe')), ...(home ? [join(home, '.cargo', 'bin', 'nu.exe')] : []), ...unique([value('PROGRAMFILES'), value('LOCALAPPDATA') && join(value('LOCALAPPDATA')!, 'Programs')]).map(dir => join(dir, 'nu', 'bin', 'nu.exe'))].find(exists)
  const legacy = windowsPowerShell(env)
  return [
    ...(git ? [{ file: git, label: 'Git Bash', family: 'bash' as const, flavor: 'git' as const }] : []),
    // Offered separately only when the PowerShell entry itself is version 7.
    ...(findPowerShell(env, exists)?.modern && exists(legacy) ? [{ file: legacy, label: 'Windows PowerShell', family: 'powershell' as const }] : []),
    ...(cygwin ? [{ file: cygwin, label: 'Cygwin', family: 'bash' as const, flavor: 'cygwin' as const }] : []),
    ...(nu ? [{ file: nu, label: 'Nushell', family: 'nu' as const }] : []),
  ]
}

const UNIX_SHELLS = ['zsh', 'bash', 'fish', 'nu', 'elvish', 'xonsh', 'pwsh', 'tcsh', 'ksh', 'dash', 'sh']
const LABELS: Record<string, string> = { nu: 'Nushell', pwsh: 'PowerShell' }
export function unixShell(file: string): DiscoveredShell {
  const name = path.posix.basename(file)
  return { file, label: LABELS[name] || name, family: name === 'bash' || name === 'zsh' || name === 'fish' || name === 'nu' ? name : name === 'pwsh' ? 'powershell' : 'plain' }
}
/** The user's login shell first, then one entry per other installed shell. */
export function discoverUnixShells(options: { login?: string; home?: string; list?: string; exists?: (file: string) => boolean } = {}): DiscoveredShell[] {
  const exists = options.exists || present
  const home = options.home ?? os.homedir()
  let listed = options.list
  if (listed === undefined) { try { listed = readFileSync('/etc/shells', 'utf8') } catch { listed = '' } }
  const entries = listed.split('\n').map(line => line.replace(/#.*/, '').trim()).filter(line => line.startsWith('/'))
  const folders = ['/bin', '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin', '/opt/local/bin', ...['.cargo/bin', '.local/bin', '.nix-profile/bin', 'bin'].map(dir => path.posix.join(home, dir))]
  const result: DiscoveredShell[] = []
  const add = (file: string | undefined) => {
    if (!file || !path.posix.isAbsolute(file) || !exists(file)) return
    const shell = unixShell(file)
    if (!result.some(item => path.posix.basename(item.file) === path.posix.basename(file))) result.push(shell)
  }
  let login = options.login
  if (login === undefined) { login = process.env.SHELL; if (!login) { try { login = os.userInfo().shell || undefined } catch { /* no account entry, e.g. in containers */ } } }
  add(login)
  // `/etc/shells` is in no useful order and repeats shells under /bin and /usr/bin.
  for (const name of UNIX_SHELLS) { add(entries.find(entry => path.posix.basename(entry) === name)); for (const folder of folders) add(path.posix.join(folder, name)) }
  return result
}
