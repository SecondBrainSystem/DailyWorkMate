import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { TerminalSession } from '../../shared/terminal'
import { findPowerShell, type DiscoveredShell } from './shells'
import { bashStartup, FISH_STARTUP, zshStartup } from './shellIntegration'

export interface ShellLaunch {
  file: string; args: string[]; env: Record<string, string>
  /** The shell marks its prompts, so a finished command can be told from a running one. */
  prompts: boolean
}
const POWERSHELL_PROMPT = "$global:DailyWorkMateOriginalPrompt=$function:prompt; function global:prompt { [Console]::Write([char]27+']133;A'+[char]7); $d=(Get-Location).Path; if($d -match '^[A-Za-z]:'){[Console]::Write([char]27+']7;'+([uri]$d).AbsoluteUri+[char]7)}elseif($d.StartsWith('/')){[Console]::Write([char]27+']7;file://localhost'+(($d -split '/' | ForEach-Object { [uri]::EscapeDataString($_) }) -join '/')+[char]7)}; if($global:DailyWorkMateOriginalPrompt){& $global:DailyWorkMateOriginalPrompt}else{'PS '+$d+'> '} }"
const powershellArgs = () => ['-NoLogo', '-NoExit', '-EncodedCommand', Buffer.from(POWERSHELL_PROMPT, 'utf16le').toString('base64')]
const system32 = () => path.join(process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows', 'System32')
export const wslExecutable = () => path.join(system32(), 'wsl.exe')

/** The environment of a terminal: the app's own settings never reach the user's programs. */
export function terminalEnvironment(base: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const env = { ...Object.fromEntries(Object.entries(base).filter(([key, value]) => value !== undefined && !key.startsWith('DAILYWORKMATE_TERMINAL_') && key !== 'ELECTRON_RUN_AS_NODE')), TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'DailyWorkMate' } as Record<string, string>
  // Apps opened from Finder or a desktop menu often have no locale; programs then print non-ASCII text as "?".
  if (platform !== 'win32' && !env.LANG && !env.LC_ALL && !env.LC_CTYPE) env.LC_CTYPE = platform === 'darwin' ? 'UTF-8' : 'C.UTF-8'
  return env
}

async function customShell(shell: DiscoveredShell, home: string, env: Record<string, string>): Promise<ShellLaunch> {
  const { file } = shell
  // A login shell on macOS, like Terminal.app: PATH comes from the login files there.
  const login = process.platform === 'darwin'
  if (shell.family === 'powershell') return { file, args: powershellArgs(), env, prompts: true }
  if (shell.family === 'nu') return { file, args: login ? ['--login'] : [], env, prompts: true }
  if (shell.family === 'fish') return { file, args: [...(login ? ['-l'] : []), '-i', '-C', FISH_STARTUP], env, prompts: true }
  if (shell.family === 'bash' && shell.flavor) {
    // Git Bash and Cygwin: their /etc/profile sets PATH; CHERE_INVOKING keeps it from leaving the start folder.
    const rc = path.join(home, shell.flavor + '-shell.bashrc')
    // Converting the path without cygpath avoids starting a process for every prompt.
    const drive = shell.flavor === 'git' ? '/([a-zA-Z])(/.*)?' : '/cygdrive/([a-zA-Z])(/.*)?'
    await writeFile(rc, bashStartup({ login: true, hostExpression: '', pathExpression: 'if [[ $d =~ ^' + drive + '$ ]]; then d="/${BASH_REMATCH[1]^}:${BASH_REMATCH[2]:-/}"; else d=; fi' }), { mode: 0o600 })
    return { file, args: ['--rcfile', rc.replace(/\\/g, '/'), '-i'], env: { ...env, CHERE_INVOKING: '1', ...(shell.flavor === 'git' ? { MSYSTEM: env.MSYSTEM || 'MINGW64' } : {}) }, prompts: true }
  }
  if (shell.family === 'bash') {
    const rc = path.join(home, 'shell.bashrc')
    await writeFile(rc, bashStartup({ login }), { mode: 0o600 })
    return { file, args: ['--rcfile', rc, '-i'], env, prompts: true }
  }
  if (shell.family === 'zsh') {
    const directory = path.join(home, 'zsh')
    await mkdir(directory, { recursive: true })
    await writeFile(path.join(directory, '.zshenv'), zshStartup(), { mode: 0o600 })
    return { file, args: [...(login ? ['-l'] : []), '-i'], env: { ...env, ...(env.ZDOTDIR ? { DWM_USER_ZDOTDIR: env.ZDOTDIR } : {}), ZDOTDIR: directory }, prompts: true }
  }
  return { file, args: login ? ['-l'] : [], env, prompts: false }
}

/** How to start a local shell with prompt and folder reporting, without changing the user's own startup files. */
export async function localShellLaunch(session: Pick<TerminalSession, 'kind' | 'profile'>, directory: string, home: string, shells: readonly DiscoveredShell[]): Promise<ShellLaunch> {
  const env = terminalEnvironment()
  if (session.kind === 'powershell') {
    const powershell = findPowerShell()
    if (!powershell) throw new Error('PowerShell is unavailable')
    return { file: powershell.file, args: powershellArgs(), env, prompts: true }
  }
  if (session.kind === 'cmd') return { file: path.join(system32(), 'cmd.exe'), args: ['/D', '/Q'], env: { ...env, PROMPT: '$E]133;A$E\\$E]7;file://localhost/$P$E\\$P$G' }, prompts: true }
  if (session.kind === 'shell') {
    // Only shells found on this computer start; a saved or requested path is never run as it is.
    const shell = shells.find(item => item.file === session.profile)
    if (!shell) throw new Error('找不到这个 shell，可能已被卸载。 / This shell is no longer installed: ' + (session.profile || ''))
    return customShell(shell, home, env)
  }
  const file = wslExecutable()
  const unc = directory.match(/^\\\\wsl(?:\.localhost|\$)\\([^\\]+)(.*)$/i)
  const name = unc?.[1] || session.profile
  const distribution = name ? ['--distribution', name] : []
  const startingDirectory = unc ? unc[2].replace(/\\/g, '/') || '/' : directory
  const rc = path.join(home, 'wsl-shell.bashrc')
  await writeFile(rc, bashStartup({ login: false, hostExpression: '$WSL_DISTRO_NAME' }), { mode: 0o600 })
  const linuxRc = await new Promise<string>((resolve, reject) => execFile(file, [...distribution, '--exec', 'wslpath', '-a', rc], { windowsHide: true, timeout: 10000 }, (error, stdout) => error ? reject(new Error('Unable to prepare WSL shell: ' + error.message)) : resolve(stdout.trim())))
  return { file, args: [...distribution, '--cd', startingDirectory, '--exec', 'bash', '--rcfile', linuxRc, '-i'], env, prompts: true }
}

/** WSL distributions, the default one first; Docker's internal ones have no usable shell. */
export function wslDistributions(): Promise<string[]> {
  return new Promise(resolve => execFile(wslExecutable(), ['--list', '--quiet'], { windowsHide: true, timeout: 8000, encoding: 'buffer' }, (error, output) => {
    if (error) { resolve([]); return }
    resolve(output.toString('utf16le').replace(/\0/g, '').split(/\r?\n/).map(line => line.trim()).filter(name => name && !/^docker-desktop/i.test(name)))
  }))
}
