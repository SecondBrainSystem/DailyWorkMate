import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { readdir, rename } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { applyCliVariables, CLI_HOME_VARIABLE, DEFAULT_ACCOUNTS, isCliEnvironmentId, isSecretVariable, MAX_CLI_ENVIRONMENTS, readCliEnvironments, validateCliEnvironment, validateCliVariables,
  type CliAccountFound, type CliAccountOverview, type CliAccountState, type CliAccountStatus, type CliEnvironment, type CliEnvironmentInput, type CliEnvironmentPreview, type CliKind, type CliVariable } from '../../shared/cliEnvironments.ts'
import { readJson, writeJson, type SecretCipher } from '../ssh/store.ts'

/** Applies a launch environment to the environment a program starts with (see CliEnvironmentStore.apply). */
export type CliEnvironmentApply = (base: Readonly<Record<string, string | undefined>>, kind: CliKind, id: string) => Promise<Record<string, string>>
/** Values may hold keys, so the list is encrypted by the operating system where it can be. */
interface Saved { version: 1; sealed?: string; environments?: unknown }

const homeFolder = (env: Readonly<Record<string, string | undefined>>, platform: string) =>
  (platform === 'win32' ? env.USERPROFILE : env.HOME) || os.homedir()
/** Where a program keeps its sign-in when no variable says otherwise. */
const defaultHome = (kind: CliKind, home: string) => path.join(home, kind === 'claude' ? '.claude' : '.codex')
/** Whether the folder holds a sign-in: Codex's auth.json, Claude Code's .credentials.json (on macOS it is in the keychain). */
function signedIn(kind: CliKind, folder: string, platform: string): boolean | null {
  if (kind === 'codex') return existsSync(path.join(folder, 'auth.json'))
  if (existsSync(path.join(folder, '.credentials.json'))) return true
  return platform === 'darwin' ? null : false
}

/** Whether a folder was used by the program: a folder that only looks like one (`.claude-something` of a plugin) is not offered. */
const usedBy = (kind: CliKind, folder: string) => (kind === 'codex' ? ['auth.json', 'config.toml', 'sessions'] : ['.credentials.json', '.claude.json', 'projects']).some(name => existsSync(path.join(folder, name)))
const folders = async (directory: string) => { try { return (await readdir(directory, { withFileTypes: true })).filter(item => item.isDirectory() || item.isSymbolicLink()).map(item => item.name) } catch { return [] } }

/**
 * The user's launch environments for Claude Code and Codex, in `<home>/data/agents/cli-environments.json`. A damaged
 * file is kept aside rather than overwritten.
 */
export class CliEnvironmentStore {
  private environments?: CliEnvironment[]
  private writing: Promise<unknown> = Promise.resolve()
  private readonly file: string
  private readonly cipher?: SecretCipher
  private readonly platform: string
  constructor(file: string, cipher?: SecretCipher, platform: string = process.platform) { this.file = file; this.cipher = cipher; this.platform = platform }
  /** The file was deleted (a reset): the list is read again, as empty. */
  forget() { this.environments = undefined }
  private sealing() { try { return !!this.cipher?.available() } catch { return false } }

  async list(): Promise<CliEnvironment[]> {
    if (!this.environments) {
      try {
        const saved = await readJson<Saved>(this.file, 4 * 1024 * 1024)
        if (saved && (typeof saved !== 'object' || (saved.sealed !== undefined && typeof saved.sealed !== 'string'))) throw new Error('Invalid launch environments')
        this.environments = readCliEnvironments(saved?.sealed !== undefined ? JSON.parse(this.cipher!.decrypt(saved.sealed)) : saved?.environments)
      } catch (error) {
        const backup = this.file + '.recovery-' + Date.now()
        console.error('[Agents] Launch environments were unreadable and kept as ' + backup + ':', error instanceof Error ? error.message : String(error))
        await rename(this.file, backup).catch(() => {})
        this.environments = []
      }
    }
    return this.environments.map(environment => structuredClone(environment))
  }
  private change<T>(work: () => Promise<T>): Promise<T> {
    const operation = this.writing.then(work)
    this.writing = operation.catch(() => {})
    return operation
  }
  private async write(environments: CliEnvironment[]) {
    const saved: Saved = this.sealing() ? { version: 1, sealed: this.cipher!.encrypt(JSON.stringify(environments)) } : { version: 1, environments }
    await writeJson(this.file, saved)
    this.environments = environments
  }

  save(value: unknown): Promise<CliEnvironment> {
    const input: CliEnvironmentInput = validateCliEnvironment(value)
    return this.change(async () => {
      const current = await this.list()
      if (input.id && !current.some(item => item.id === input.id)) throw new Error('这个启动环境已删除。 / This launch environment was deleted.')
      if (!input.id && current.length >= MAX_CLI_ENVIRONMENTS) throw new Error(`最多保存 ${MAX_CLI_ENVIRONMENTS} 个启动环境。 / At most ${MAX_CLI_ENVIRONMENTS} launch environments.`)
      const saved: CliEnvironment = { ...input, id: input.id || randomUUID() }
      await this.write(input.id ? current.map(item => item.id === saved.id ? saved : item) : [...current, saved])
      return structuredClone(saved)
    })
  }
  remove(id: unknown): Promise<void> {
    if (!isCliEnvironmentId(id)) throw new Error('Invalid launch environment')
    return this.change(async () => {
      const current = await this.list()
      if (current.some(item => item.id === id)) await this.write(current.filter(item => item.id !== id))
    })
  }

  /** A program's environment with a launch environment applied; it must exist and belong to that program. */
  async apply(base: Readonly<Record<string, string | undefined>>, kind: CliKind, id: string): Promise<Record<string, string>> {
    const environment = (await this.list()).find(item => item.id === id)
    if (!environment) throw new Error('所选的启动环境已删除，请另选一个。 / The chosen launch environment was deleted; choose another one.')
    if (environment.kind !== kind) throw new Error('Invalid launch environment')
    return applyCliVariables(base, environment.variables, { platform: this.platform, home: homeFolder(base, this.platform) })
  }

  /**
   * Whether each account is signed in, and further sign-in folders of this computer: `.codex-<name>` and
   * `.claude-<name>` beside the usual ones, and the folders in `.codex-profiles` and `.claude-profiles`.
   */
  async overview(base: Readonly<Record<string, string | undefined>> = process.env): Promise<CliAccountOverview> {
    const saved = await this.list(), windows = this.platform === 'win32', home = homeFolder(base, this.platform)
    const known = new Set<string>(), key = (kind: CliKind, folder: string) => kind + ':' + (windows ? path.normalize(folder).toLowerCase() : path.normalize(folder)).replace(/[\\/]+$/, '')
    const status = (preview: CliEnvironmentPreview): CliAccountStatus => preview.variables.some(item => !item.unset && isSecretVariable(item.name)) ? 'key'
      : preview.home.signedIn ? 'ready' : !preview.home.exists ? 'missing' : preview.home.signedIn === null ? 'unknown' : 'signedOut'
    const states: Record<string, CliAccountState> = Object.fromEntries([...DEFAULT_ACCOUNTS, ...saved].map(account => {
      if (account.kind === 'other') return [account.id, { status: 'unknown' as const, path: '' }]
      const preview = this.preview(account.kind, account.variables, base)
      known.add(key(account.kind, preview.home.path))
      return [account.id, { status: status(preview), path: preview.home.path }]
    }))
    const found: CliAccountFound[] = []
    const add = (kind: CliKind, name: string, ...parts: string[]) => {
      const folder = path.join(home, ...parts)
      if (known.has(key(kind, folder)) || !usedBy(kind, folder)) return
      known.add(key(kind, folder))
      const variables = [{ name: CLI_HOME_VARIABLE[kind], value: windows ? ['$env:USERPROFILE', ...parts].join('\\') : ['$HOME', ...parts].join('/') }]
      found.push({ kind, name: name.slice(0, 60), variables, path: folder, status: status(this.preview(kind, variables, base)) })
    }
    for (const folder of await folders(home)) {
      const match = /^\.(claude|codex)[-_.](.+)$/i.exec(folder), kind = match?.[1].toLowerCase() as CliKind | undefined
      if (!match || !kind) continue
      if (match[2].toLowerCase() === 'profiles') for (const profile of await folders(path.join(home, folder))) add(kind, profile, folder, profile)
      else add(kind, match[2], folder)
    }
    return { states, found }
  }

  /** What the variables would set, and whether the sign-in folder they select exists and is signed in. */
  preview(kind: unknown, variables: unknown, base: Readonly<Record<string, string | undefined>> = process.env): CliEnvironmentPreview {
    if (kind !== 'claude' && kind !== 'codex') throw new Error('Invalid program')
    const checked: CliVariable[] = validateCliVariables(variables), home = homeFolder(base, this.platform)
    const windows = this.platform === 'win32'
    const same = (a: string, b: string) => windows ? a.toUpperCase() === b.toUpperCase() : a === b
    let env: Record<string, string> = Object.fromEntries(Object.entries(base).filter((entry): entry is [string, string] => entry[1] !== undefined))
    const shown = checked.map(variable => {
      env = applyCliVariables(env, [variable], { platform: this.platform, home })
      const value = Object.entries(env).find(([name]) => same(name, variable.name))?.[1]
      return { name: variable.name, value: value ?? '', unset: value === undefined }
    })
    const name = CLI_HOME_VARIABLE[kind], set = Object.entries(env).find(([key]) => same(key, name))?.[1]
    const folder = set || defaultHome(kind, home)
    // A relative folder would depend on the project the program starts in.
    let exists = false
    try { exists = path.isAbsolute(folder) && statSync(folder).isDirectory() } catch { /* missing */ }
    return { variables: shown, home: { name, path: folder, custom: !!set, exists, signedIn: exists ? signedIn(kind, folder, this.platform) : false } }
  }
}

/** `env` with a launch environment applied; without one, `env` without unset entries. */
export async function withCliEnvironment(env: Readonly<Record<string, string | undefined>>, kind: CliKind, id: string | undefined, apply: CliEnvironmentApply | undefined): Promise<Record<string, string>> {
  if (!id) return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined))
  if (!apply) throw new Error('启动环境暂不可用，请稍后再试。 / Launch environments are not available yet; try again shortly.')
  return apply(env, kind, id)
}
