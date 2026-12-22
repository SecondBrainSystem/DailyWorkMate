import { mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { applyCliVariables, CLI_HOME_VARIABLE, isSecretVariable, type CliEnvironment } from '../../shared/cliEnvironments.ts'
import type { ShellFamily } from './shells.ts'
import { agentHomes, commandTask, type AgentHomes, type TerminalTask } from './tasks.ts'

/**
 * AI accounts in terminals: a new terminal is started with the account's variables in its environment, so its values
 * (keys among them) are never typed; a shell that already runs is switched by typing its settings at the prompt.
 */
type Environment = Readonly<Record<string, string | undefined>>
export type AccountShell = Exclude<ShellFamily, 'plain'> | 'cmd'

const lookup = (env: Environment, name: string, platform: string) => {
  const key = platform === 'win32' ? Object.keys(env).find(item => item.toUpperCase() === name.toUpperCase()) : name
  return key === undefined ? undefined : env[key]
}
export function accountEnvironment(base: Environment, account: CliEnvironment, platform: string = process.platform): Record<string, string> {
  return applyCliVariables(base, account.variables, { platform, home: lookup(base, platform === 'win32' ? 'USERPROFILE' : 'HOME', platform) || os.homedir() })
}
/** Where Claude Code and Codex keep their conversations with this account. */
export function accountHomes(base: Environment, account: CliEnvironment, platform: string = process.platform): AgentHomes {
  const env = accountEnvironment(base, account, platform)
  return agentHomes(name => lookup(env, name, platform))
}

/** A new account starts with a sign-in folder that does not exist yet: Codex refuses to start then, so it is made here. */
export function prepareAccountFolder(env: Environment, account: CliEnvironment, platform: string = process.platform) {
  const name = account.kind === 'other' ? undefined : CLI_HOME_VARIABLE[account.kind]
  const folder = name && account.variables.some(item => item.name.toUpperCase() === name) ? lookup(env, name, platform) : undefined
  if (folder && path.isAbsolute(folder)) mkdirSync(folder, { recursive: true })
}

/** What starts the account's program; '' for one that only sets things up. */
const programOf = (account: CliEnvironment) => account.command || (account.kind === 'other' ? '' : account.kind)
/** `command` after the account's own commands, as one line: the shell runs them in turn. */
export const withSetup = (account: CliEnvironment, shell: AccountShell | undefined, command: string) =>
  [...(account.setup?.split('\n') ?? []), ...(command ? [command] : [])].join(shell === 'cmd' ? ' & ' : '; ')
export const startLine = (account: CliEnvironment, shell: AccountShell | undefined) => withSetup(account, shell, programOf(account))
/** The conversation the start line opens, to be continued after a restart. */
export const startTask = (account: CliEnvironment): TerminalTask | undefined => commandTask(programOf(account))

function assignment(shell: AccountShell, name: string, value: string | undefined): string {
  switch (shell) {
    case 'powershell': return value === undefined ? `Remove-Item Env:${name} -ErrorAction SilentlyContinue` : `$env:${name} = '${value.replace(/['\u2018\u2019]/g, '$&$&')}'`
    case 'cmd': return value === undefined ? `set "${name}="` : `set "${name}=${value}"`
    case 'fish': return value === undefined ? `set -e ${name}` : `set -gx ${name} '${value.replace(/[\\']/g, '\\$&')}'`
    case 'nu': return value === undefined ? `hide-env -i ${name}` : `$env.${name} = ${JSON.stringify(value)}`
    default: return value === undefined ? `unset ${name}` : `export ${name}='${value.replace(/'/g, `'\\''`)}'`
  }
}
/**
 * The line that switches a running shell from one account to another and starts the program. Variables of the account
 * before are put back to what the terminal started with, so nothing of it stays behind.
 */
export function switchLine(base: Environment, before: CliEnvironment | undefined, account: CliEnvironment, shell: AccountShell, platform: string = process.platform): string {
  const names = new Map<string, string>()
  const own = account.kind === 'other' ? [] : [CLI_HOME_VARIABLE[account.kind]]
  for (const name of [...own, ...(before?.variables ?? []).map(item => item.name), ...account.variables.map(item => item.name)]) names.set(platform === 'win32' ? name.toUpperCase() : name, name)
  if (account.variables.some(item => isSecretVariable(item.name))) throw new Error('这个账户的设置里有密钥。请在新终端中打开，避免密钥留在屏幕和命令历史里。 / This account holds a key. Open it in a new terminal, so the key does not stay on screen and in the command history.')
  if ([...names.keys()].some(name => name.toUpperCase() === 'PATH')) throw new Error('这个账户会修改 PATH，请在新终端中打开。 / This account changes PATH; open it in a new terminal.')
  const env = accountEnvironment(base, account, platform)
  const line = [...names.values()].map(name => assignment(shell, name, lookup(env, name, platform)))
  const start = startLine(account, shell)
  return [...line, ...(start ? [start] : [])].join(shell === 'cmd' ? ' & ' : '; ')
}
