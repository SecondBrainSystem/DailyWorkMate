import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const TIMEOUT = 5000
const OUTPUT_LIMIT = 1024 * 1024
const MARK = '__DAILYWORKMATE_PATH__'
/** Constant text, so nothing from the environment or the user's files is ever parsed as a command. */
const COMMAND = `echo ${MARK}; command printenv PATH; echo ${MARK}`
/** Shells that accept `-ilc` with this command. With any other one the inherited PATH is kept. */
const SHELLS = ['bash', 'zsh', 'fish', 'sh', 'dash', 'ksh']

const accountShell = () => { try { return os.userInfo().shell || '' } catch { return '' /* no account entry, e.g. in containers */ } }
export function loginShell(env: NodeJS.ProcessEnv = process.env, account: () => string = accountShell, exists: (file: string) => boolean = existsSync): string {
  const shell = env.SHELL || account()
  return path.posix.isAbsolute(shell) && SHELLS.includes(path.posix.basename(shell)) && exists(shell) ? shell : ''
}

/** PATH as the startup files of `shell` leave it; '' when they fail or take too long. */
export function readLoginPath(shell: string, timeout = TIMEOUT, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  return new Promise(resolve => {
    // nvm and similar tools are set up for interactive shells only. Detached: such a shell would otherwise take
    // over, or be suspended by, the terminal this application was started from.
    const child = spawn(shell, ['-ilc', COMMAND], { detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env })
    let output = '', settled = false
    const finish = (value: string, problem = '') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdout.destroy()
      if (problem) console.warn('[Companion] Cannot read PATH from ' + shell + ': ' + problem)
      resolve(value)
    }
    const stop = (problem: string) => {
      // The whole group: a startup file may be waiting for a program it started.
      try { process.kill(-child.pid!, 'SIGKILL') } catch { child.kill('SIGKILL') }
      finish('', problem)
    }
    const timer = setTimeout(() => stop('no answer within ' + timeout + ' ms'), timeout)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      output += chunk
      // Startup files may print text of their own, and programs they leave running keep the output open.
      const parts = output.split(MARK)
      if (parts.length > 2) finish(parts[1].trim())
      else if (output.length > OUTPUT_LIMIT) stop('too much output')
    })
    child.once('error', error => finish('', error.message))
    child.once('close', code => finish('', 'exited with code ' + code))
  })
}

/** Absolute folders only: a relative one would run programs from whatever folder an agent works in. */
export const mergePaths = (...paths: string[]) => [...new Set(paths.flatMap(value => value.split(':')).filter(dir => path.posix.isAbsolute(dir)))].join(':')

let loading: Promise<string> | undefined
let loaded = ''
/**
 * Applications opened from Finder, the Dock or a desktop menu get a minimal PATH without Homebrew, nvm or npm
 * folders. Ask the login shell once per run; start early, and await this before launching a program the user installed.
 */
export function loadLoginPath(): Promise<string> {
  if (!loading) {
    const shell = process.platform === 'win32' ? '' : loginShell()
    loading = (shell ? readLoginPath(shell) : Promise.resolve('')).then(value => loaded = value)
  }
  return loading
}

/**
 * The environment for such a program: the login shell's folders first, so it finds the versions the user's terminal
 * finds, then the application's own, then `extra`. Windows applications already have the complete PATH.
 */
export function withLoginPath(env: NodeJS.ProcessEnv = process.env, extra: string[] = []): NodeJS.ProcessEnv {
  return process.platform === 'win32' ? env : { ...env, PATH: mergePaths(loaded, env.PATH || '', ...extra) }
}
