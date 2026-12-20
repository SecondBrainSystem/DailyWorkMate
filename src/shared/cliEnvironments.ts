/**
 * Launch environments for Claude Code and Codex on their own sign-in: variables set before the program starts, such as
 * CODEX_HOME or CLAUDE_CONFIG_DIR for another account. They are what a user types in a terminal first
 * (`$env:CODEX_HOME = "$env:USERPROFILE\.codex-work"`), and such lines can be pasted as they are.
 */
export type CliKind = 'claude' | 'codex'
export interface CliVariable { name: string; value: string }
export interface CliEnvironment { id: string; kind: CliKind; name: string; variables: CliVariable[] }
export type CliEnvironmentInput = Omit<CliEnvironment, 'id'> & { id?: string }
/** The variables as the program would get them, and the folder of its sign-in. */
export interface CliEnvironmentPreview {
  variables: Array<{ name: string; value: string; unset: boolean }>
  /** CODEX_HOME or CLAUDE_CONFIG_DIR as set (or the default folder). `signedIn` null: cannot be told from the folder. */
  home: { name: string; path: string; custom: boolean; exists: boolean; signedIn: boolean | null }
}
export interface CliEnvironmentAPI {
  list: () => Promise<CliEnvironment[]>
  save: (input: CliEnvironmentInput) => Promise<CliEnvironment>
  remove: (id: string) => Promise<void>
  preview: (kind: CliKind, variables: CliVariable[]) => Promise<CliEnvironmentPreview>
}

export const MAX_CLI_ENVIRONMENTS = 30
export const MAX_CLI_VARIABLES = 30
const MAX_VALUE = 8192
/** The variable that selects a program's sign-in and settings. */
export const CLI_HOME_VARIABLE: Record<CliKind, string> = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' }
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
/** Set by this application for the programs it starts. */
const RESERVED = /^(ELECTRON_RUN_AS_NODE|DAILYWORKMATE_\w*)$/i
const ID = /^[a-z0-9][a-z0-9-]{7,39}$/
export const isCliEnvironmentId = (value: unknown): value is string => typeof value === 'string' && ID.test(value)

/** Why a variable cannot be used ('' when it can), in both languages. */
export function variableProblem(name: string, value: string): string {
  if (!NAME.test(name) || name.length > 120) return `变量名无效：${name} / Invalid variable name: ${name}`
  if (RESERVED.test(name)) return `${name} 由本软件设置。 / ${name} is set by this application.`
  if (value.length > MAX_VALUE || /[\u0000\r\n]/.test(value)) return `${name} 的值无效。 / Invalid value for ${name}.`
  return ''
}
export function validateCliVariables(value: unknown): CliVariable[] {
  if (!Array.isArray(value) || value.length > MAX_CLI_VARIABLES) throw new Error(`最多 ${MAX_CLI_VARIABLES} 个变量。 / At most ${MAX_CLI_VARIABLES} variables.`)
  return value.map(item => {
    const name = typeof item?.name === 'string' ? item.name.trim() : '', text = typeof item?.value === 'string' ? item.value : ''
    const problem = variableProblem(name, text)
    if (problem) throw new Error(problem)
    return { name, value: text }
  })
}
export function validateCliEnvironment(value: unknown): CliEnvironmentInput {
  const input = value as CliEnvironmentInput
  if (!input || typeof input !== 'object' || (input.kind !== 'claude' && input.kind !== 'codex')) throw new Error('Invalid launch environment')
  if (input.id !== undefined && !isCliEnvironmentId(input.id)) throw new Error('Invalid launch environment')
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name || name.length > 60 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error('请填写环境名称（最多 60 个字）。 / Name the environment (at most 60 characters).')
  const variables = validateCliVariables(input.variables)
  if (!variables.length) throw new Error('请至少设置一个变量。 / Set at least one variable.')
  return { ...(input.id ? { id: input.id } : {}), kind: input.kind, name, variables }
}
/** Saved environments; damaged entries are left out. */
export function readCliEnvironments(value: unknown): CliEnvironment[] {
  const seen = new Set<string>()
  return (Array.isArray(value) ? value : []).flatMap(item => {
    try {
      const environment = validateCliEnvironment(item)
      if (!environment.id || seen.has(environment.id)) return []
      seen.add(environment.id)
      return [{ ...environment, id: environment.id }]
    } catch { return [] }
  }).slice(0, MAX_CLI_ENVIRONMENTS)
}

/** `$` and `%` stand for themselves in a value written in single quotes. */
const literal = (text: string) => text.replace(/\$/g, '$$$$').replace(/%/g, '%%')
interface Parsed { name: string; value: string; rest: string }
/** A quoted value at the start of `text`: its content as a value, and what follows. */
function quoted(text: string, style: 'powershell' | 'posix'): { value: string; rest: string } | undefined {
  const quote = text[0]
  if (quote !== '"' && quote !== "'") return undefined
  let value = ''
  for (let index = 1; index < text.length; index++) {
    const char = text[index]
    if (quote === "'") {
      if (char !== "'") { value += char; continue }
      // PowerShell doubles a single quote inside single quotes.
      if (style === 'powershell' && text[index + 1] === "'") { value += "'"; index++; continue }
      return { value: literal(value), rest: text.slice(index + 1) }
    }
    const escape = style === 'powershell' ? '`' : '\\'
    if (char === escape && index + 1 < text.length) {
      const next = text[++index]
      if (next === '$') value += '$$'
      else if (style === 'powershell' || '"\\`'.includes(next)) value += next
      else value += char + next
      continue
    }
    if (char === '"') return { value, rest: text.slice(index + 1) }
    value += char
  }
  return undefined
}
/** One assignment at the start of `text`, or undefined when it is none. */
function statement(text: string): Parsed | { error: string } | undefined {
  let match = /^\$\{?env:([A-Za-z_][A-Za-z0-9_]*)\}?\s*=\s*/i.exec(text)
  if (match) {
    const after = text.slice(match[0].length), value = quoted(after, 'powershell')
    if (value) return { name: match[1], ...value }
    const end = after.indexOf(';')
    return { name: match[1], value: (end < 0 ? after : after.slice(0, end)).trim(), rest: end < 0 ? '' : after.slice(end) }
  }
  match = /^(?:Remove-Item|ri|rm|del)\s+-?(?:Path\s+)?Env:\\?([A-Za-z_][A-Za-z0-9_]*)\s*/i.exec(text)
  if (match) return { name: match[1], value: '', rest: text.slice(match[0].length) }
  match = /^unset\s+([A-Za-z_][A-Za-z0-9_]*)\s*/.exec(text)
  if (match) return { name: match[1], value: '', rest: text.slice(match[0].length) }
  // cmd: everything after the equals sign, as cmd takes it; `set "NAME=value"` ends at the closing quote.
  match = /^set\s+"([A-Za-z_][A-Za-z0-9_]*)=([^"]*)"\s*$/i.exec(text)
  if (match) return { name: match[1], value: match[2], rest: '' }
  match = /^set\s+([A-Za-z_][A-Za-z0-9_]*)=(.*)$/i.exec(text)
  if (match) return { name: match[1], value: match[2].trim(), rest: '' }
  match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/.exec(text)
  if (match) {
    const after = text.slice(match[0].length), value = quoted(after, 'posix')
    if (value) return { name: match[1], ...value }
    return { name: match[1], value: after.replace(/;\s*$/, '').trim(), rest: '' }
  }
  const word = /^(\S+)/.exec(text)?.[1] || text
  if (/^(claude|codex)(\.exe|\.cmd)?$/i.test(word)) return { error: `不用写 ${word}：本软件会自己启动它。 / Leave out ${word}: this application starts it.` }
  return undefined
}

/**
 * Variables from lines as typed in PowerShell (`$env:NAME = "value"`, `Remove-Item Env:NAME`), cmd (`set NAME=value`)
 * or a POSIX shell (`export NAME="value"`, `unset NAME`), or plain `NAME=value`. Comments and empty lines are skipped;
 * an empty value removes a variable. References such as `$env:USERPROFILE` are kept and filled in at launch.
 */
export function parseCliVariables(text: string): { variables: CliVariable[]; errors: string[] } {
  const variables: CliVariable[] = [], errors: string[] = []
  // "第 n 行：中文 / Line n: English", so either half reads on its own.
  const problem = (line: number, message: string) => { const [chinese, english = chinese] = message.split(' / '); errors.push(`第 ${line} 行：${chinese} / Line ${line}: ${english}`) }
  text.split(/\r?\n/).forEach((raw, index) => {
    let line = raw.trim()
    if (!line || /^(#|::|\/\/|rem(\s|$))/i.test(line)) return
    while (line) {
      const parsed = statement(line)
      if (!parsed) { problem(index + 1, '这一行不是变量设置，这里只能设置环境变量。 / This is not a variable setting; only environment variables can be set here.'); return }
      if ('error' in parsed) { problem(index + 1, parsed.error); return }
      const invalid = variableProblem(parsed.name, parsed.value)
      if (invalid) { problem(index + 1, invalid); return }
      variables.push({ name: parsed.name, value: parsed.value })
      line = parsed.rest.replace(/^\s*(;|&&)?\s*/, '')
    }
  })
  if (variables.length > MAX_CLI_VARIABLES) errors.push(`最多 ${MAX_CLI_VARIABLES} 个变量。 / At most ${MAX_CLI_VARIABLES} variables.`)
  return { variables, errors }
}
/** The variables as `NAME=value` lines, which parseCliVariables reads back unchanged. */
export const formatCliVariables = (variables: readonly CliVariable[]) => variables.map(variable => variable.name + '=' + variable.value).join('\n')

/**
 * A value with the variables it names filled in: `$env:NAME`, `${env:NAME}`, `%NAME%`, `$NAME`, `${NAME}`, and `~` at
 * the start for the home folder. `$$` and `%%` are a literal `$` and `%`; an unknown variable is empty.
 */
export function expandCliValue(value: string, lookup: (name: string) => string | undefined, home: string): string {
  const expanded = value.replace(/\$\$|%%|\$\{env:([^}]+)\}|\$env:([A-Za-z_][A-Za-z0-9_]*)|\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*)|%([A-Za-z_][A-Za-z0-9_()]*)%/gi,
    (match, braced?: string, powershell?: string, posixBraced?: string, posix?: string, cmd?: string) => {
      if (match === '$$') return '$'
      if (match === '%%') return '%'
      return lookup(braced ?? powershell ?? posixBraced ?? posix ?? cmd ?? '') ?? ''
    })
  return /^~(?=$|[\\/])/.test(expanded) ? home + expanded.slice(1) : expanded
}

/**
 * The environment with the variables applied in order, each able to use those before it (PATH=C:\tools;$env:PATH).
 * An empty value removes the variable. On Windows names ignore case, so PATH replaces Path.
 */
export function applyCliVariables(base: Readonly<Record<string, string | undefined>>, variables: readonly CliVariable[], options: { platform: string; home: string }): Record<string, string> {
  const windows = options.platform === 'win32'
  let env = Object.fromEntries(Object.entries(base).filter((entry): entry is [string, string] => entry[1] !== undefined))
  const key = (name: string) => windows ? Object.keys(env).find(item => item.toUpperCase() === name.toUpperCase()) : Object.prototype.hasOwnProperty.call(env, name) ? name : undefined
  for (const variable of variables) {
    const value = expandCliValue(variable.value, name => { const found = key(name); return found === undefined ? undefined : env[found] }, options.home)
    const rest = Object.fromEntries(Object.entries(env).filter(([name]) => windows ? name.toUpperCase() !== variable.name.toUpperCase() : name !== variable.name))
    env = value ? { ...rest, [variable.name]: value } : rest
  }
  return env
}
