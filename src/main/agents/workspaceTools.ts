import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { stopChildProcess } from '../companion/processTree.ts'
import { isWithin } from '../companion/workspaces.ts'
import type { SshOperation } from '../ssh/operations.ts'
import type { RemoteExecResult, RemoteListing, RemoteTextFile } from '../../shared/ssh.ts'
import { searchLines, type SearchMatch } from './search.ts'

/** A tool an agent can call: over MCP by Claude Code and Codex, directly by the built-in agent. */
export interface AgentTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  run: (args: Record<string, unknown>, signal: AbortSignal) => Promise<string>
}
export interface ToolProject { key: string; path: string; writable: boolean; remote?: { hostId: string; hostName?: string } }
export type SshRun = <T>(operation: SshOperation, args?: unknown[], timeout?: number) => Promise<T>

const READ_LIMIT = 4 * 1024 * 1024
/** What one tool result may add to a model's context. */
const OUTPUT_LIMIT = 30000
const FILE_LIMIT = 20000
const SKIPPED = new Set(['.git', 'node_modules', '.hg', '.svn', '__pycache__', '.venv', 'venv', '.next', '.turbo', '.gradle'])
const COMMAND_TIMEOUT = 10 * 60 * 1000

const text = (value: unknown, name: string, limit = 4096) => {
  if (typeof value !== 'string' || value.length > limit || value.includes('\0')) throw new Error(`"${name}" must be text`)
  return value
}
const optional = (value: unknown, name: string, limit?: number) => value === undefined || value === null ? '' : text(value, name, limit)
const whole = (value: unknown, fallback: number, low: number, high: number) => {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return typeof number === 'number' && Number.isFinite(number) ? Math.min(high, Math.max(low, Math.trunc(number))) : fallback
}
export const clip = (value: string, limit = OUTPUT_LIMIT) => value.length <= limit ? value
  : value.slice(0, Math.floor(limit * 0.4)) + `\n… [${value.length - limit} characters left out] …\n` + value.slice(-Math.ceil(limit * 0.6))

/** Keys and passwords: the same files the OpenCode guard keeps from agents, apart from examples without secrets. */
export function privateFile(target: string): boolean {
  return target.split(/[\\/]/).some(part => !/\.(?:example|sample|template)$/i.test(part) && /(?:^|\.)env(?:\.|$)|credentials|\.(?:pem|key)$|^\.(?:ssh|aws|gnupg)$|^id_(?:rsa|dsa|ecdsa|ed25519)$/i.test(part))
}
const refusePrivate = (file: string) => { if (privateFile(file)) throw new Error('Files with credentials are not available to agents'); return file }

/** `**` crosses folders, `*` and `?` do not; a pattern without a slash matches file names. */
export function globMatcher(pattern: string): (relative: string) => boolean {
  const source = pattern.replace(/\\/g, '/').replace(/^\.\//, '')
  const body = source.replace(/\*\*\/|\*\*|\*|\?|\{[^{}]*\}|[.+^${}()|[\]\\]/g, part => part === '**/' ? '(?:[^/]+/)*' : part === '**' ? '.*' : part === '*' ? '[^/]*' : part === '?' ? '[^/]'
    : part.startsWith('{') && part.length > 1 ? '(?:' + part.slice(1, -1).split(',').map(item => item.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('|') + ')' : '\\' + part)
  const expression = new RegExp('^' + (source.includes('/') ? '' : '(?:.*/)?') + body + '$')
  return relative => expression.test(relative)
}

/** File access of one project, local or on a server. Paths given to it are relative to the project. */
interface ProjectFiles {
  list: (relative: string) => Promise<Array<{ name: string; directory: boolean; size: number }>>
  read: (relative: string) => Promise<string>
  /** Creates missing folders. */
  write: (relative: string, content: string, previous?: string) => Promise<void>
  walk: (relative: string, signal: AbortSignal) => Promise<{ files: string[]; truncated: boolean }>
  search: (relative: string, pattern: string, ignoreCase: boolean, accepts: (file: string) => boolean, signal: AbortSignal) => Promise<SearchMatch[]>
  run: (command: string, directory: string, timeout: number, signal: AbortSignal) => Promise<{ code: number | null; output: string; timedOut: boolean }>
}

const clean = (relative: string) => {
  const value = relative.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '')
  return value === '.' ? '' : value
}

// This computer

/** The place a new or existing file really has, following links of every existing folder above it. */
async function canonical(target: string): Promise<string> {
  try { return await realpath(target) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const link = await lstat(target).catch(() => null)
    if (link?.isSymbolicLink()) throw new Error('This link leads nowhere')
    const parent = path.dirname(target)
    if (parent === target) throw error
    return path.join(await canonical(parent), path.basename(target))
  }
}

export function localShell(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): { file: string; args: (command: string) => string[]; name: string } {
  if (platform !== 'win32') {
    const file = existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh'
    return { file, name: path.basename(file), args: command => ['-lc', command] }
  }
  const pwsh = (Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] || '').split(';').filter(dir => path.win32.isAbsolute(dir)).map(dir => path.join(dir, 'pwsh.exe')).find(existsSync)
  const file = pwsh || path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  // UTF-8 both ways, and the exit code of the last program instead of PowerShell's own 0 or 1.
  const wrap = (command: string) => '[Console]::OutputEncoding = [Console]::InputEncoding = $OutputEncoding = [Text.UTF8Encoding]::new()\n' + command + '\nif ($null -ne $LASTEXITCODE -and -not $?) { exit $LASTEXITCODE }\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }'
  return { file, name: pwsh ? 'PowerShell 7' : 'Windows PowerShell 5.1', args: command => ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(wrap(command), 'utf16le').toString('base64')] }
}

export function runLocalCommand(file: string, args: string[], options: { cwd: string; timeout: number; signal: AbortSignal; env?: NodeJS.ProcessEnv }): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    if (options.signal.aborted) { reject(new Error('Cancelled')); return }
    const child = spawn(file, args, { cwd: options.cwd, env: options.env ?? process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
    let output = '', timedOut = false
    const decoders = [new TextDecoder(), new TextDecoder()]
    const take = (decoder: TextDecoder) => (chunk: Buffer) => { output += decoder.decode(chunk, { stream: true }); if (output.length > 400000) output = output.slice(0, 100000) + '\n…\n' + output.slice(-200000) }
    child.stdout.on('data', take(decoders[0])); child.stderr.on('data', take(decoders[1]))
    const end = () => { void stopChildProcess(child, process.platform !== 'win32').catch(() => child.kill('SIGKILL')) }
    const timer = setTimeout(() => { timedOut = true; end() }, options.timeout)
    options.signal.addEventListener('abort', end, { once: true })
    const settle = () => { clearTimeout(timer); options.signal.removeEventListener('abort', end) }
    child.once('error', error => { settle(); reject(error) })
    child.once('exit', () => {
      // A program left running in the background keeps the output open; the command itself is over.
      setTimeout(() => { child.stdout.destroy(); child.stderr.destroy() }, 500).unref()
    })
    child.once('close', code => { settle(); if (options.signal.aborted) reject(new Error('Cancelled')); else resolve({ code, output, timedOut }) })
  })
}

function localFiles(project: ToolProject): ProjectFiles {
  const resolve = async (relative: string) => {
    if (path.isAbsolute(relative) && !isWithin(project.path, relative)) throw new Error('This path is outside the project')
    if (process.platform === 'win32' && relative.replace(/^[A-Za-z]:[\\/]/, '').includes(':')) throw new Error('Invalid path')
    const root = await realpath(project.path)
    if (path.relative(root, project.path) !== '') throw new Error('The project folder was replaced; authorize it again')
    const target = await canonical(path.resolve(root, relative))
    if (!isWithin(root, target)) throw new Error('This path is outside the project')
    return target
  }
  const walk = async (relative: string, signal: AbortSignal) => {
    const start = await resolve(relative), files: string[] = []
    const visit = async (directory: string, prefix: string): Promise<boolean> => {
      if (signal.aborted) throw new Error('Cancelled')
      for (const entry of (await readdir(directory, { withFileTypes: true }).catch(() => [])).sort((a, b) => a.name.localeCompare(b.name))) {
        if (files.length >= 20000) return false
        const name = prefix + entry.name
        if (entry.isFile()) files.push(name)
        else if (entry.isDirectory() && !SKIPPED.has(entry.name) && !await visit(path.join(directory, entry.name), name + '/')) return false
      }
      return true
    }
    const prefix = path.relative(project.path, start).replace(/\\/g, '/')
    if ((await stat(start)).isFile()) return { files: [prefix], truncated: false }
    return { truncated: !await visit(start, prefix ? prefix + '/' : ''), files }
  }
  const read = async (relative: string) => {
    const target = await resolve(relative)
    refusePrivate(path.relative(project.path, target))
    const handle = await open(target, 'r')
    try {
      const info = await handle.stat()
      if (!info.isFile()) throw new Error('This is not a file')
      if (info.size > READ_LIMIT) throw new Error('This file is larger than 4 MB')
      const bytes = await handle.readFile()
      if (bytes.subarray(0, 8000).includes(0)) throw new Error('This is a binary file')
      return bytes.toString('utf8')
    } finally { await handle.close() }
  }
  return {
    read, walk,
    list: async relative => {
      const directory = await resolve(relative)
      const entries = await readdir(directory, { withFileTypes: true })
      return Promise.all(entries.slice(0, 2000).map(async entry => ({ name: entry.name, directory: entry.isDirectory(), size: entry.isFile() ? (await stat(path.join(directory, entry.name)).catch(() => null))?.size ?? 0 : 0 })))
    },
    write: async (relative, content, previous) => {
      const target = await resolve(relative)
      refusePrivate(path.relative(project.path, target))
      if (previous !== undefined && await read(relative) !== previous) throw new Error('The file changed meanwhile; read it again')
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, content, { encoding: 'utf8', flag: previous === undefined ? 'wx' : 'w' })
    },
    search: async (relative, pattern, ignoreCase, accepts, signal) => {
      const { files } = await walk(relative, signal)
      return searchLines(files.filter(file => accepts(file) && !privateFile(file)).map(file => ({ name: file, path: path.join(project.path, file) })), pattern, ignoreCase, signal)
    },
    run: async (command, directory, timeout, signal) => {
      const shell = localShell()
      return runLocalCommand(shell.file, shell.args(command), { cwd: await resolve(directory), timeout, signal })
    },
  }
}

// A server

const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'"
const inside = (root: string, target: string) => target === root || target.startsWith(root === '/' ? '/' : root + '/')

/** Runs a command on a server and stops it there when the caller gives up. */
export async function remoteExec(ssh: SshRun, hostId: string, input: { command: string; directory: string; timeout: number; stdin?: string }, signal: AbortSignal): Promise<RemoteExecResult> {
  if (signal.aborted) throw new Error('Cancelled')
  const execId = randomUUID(), cancel = () => { void ssh('cancelCommand', [execId]).catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try { return await ssh<RemoteExecResult>('exec', [hostId, { ...input, execId }], input.timeout + 30000) }
  finally { signal.removeEventListener('abort', cancel) }
}

function remoteFiles(project: ToolProject, ssh: SshRun): ProjectFiles {
  const host = project.remote!.hostId, root = project.path
  const describe = (target: string) => ssh<{ path: string; directory: boolean; file: boolean; size: number }>('describePath', [host, target])
  const join = (relative: string) => {
    const target = path.posix.resolve(root, relative.startsWith('/') ? relative : clean(relative))
    if (!inside(root, target)) throw new Error('This path is outside the project')
    return target
  }
  /** Links are followed on the server, so one that leaves the project is refused like a path that does. */
  const resolve = async (relative: string, missing = false): Promise<string> => {
    const target = join(relative)
    try {
      const found = await describe(target)
      if (!inside(root, found.path)) throw Object.assign(new Error('This path is outside the project'), { outside: true })
      return found.path
    } catch (error) {
      if (!missing || (error as { outside?: boolean }).outside || target === root) throw error
      return path.posix.join(await resolve(path.posix.dirname(target), true), path.posix.basename(target))
    }
  }
  const command = async (line: string, signal: AbortSignal, timeout = 60000) => remoteExec(ssh, host, { command: line, directory: root, timeout }, signal)
  const prune = '\\( ' + [...SKIPPED].map(name => '-name ' + quote(name)).join(' -o ') + ' \\) -prune -o'
  return {
    list: async relative => (await ssh<RemoteListing>('list', [host, await resolve(relative)])).entries
      .map(entry => ({ name: entry.name, directory: entry.type === 'directory' || entry.linkToDirectory === true, size: entry.size })),
    read: async relative => (await ssh<RemoteTextFile>('readText', [host, refusePrivate(await resolve(relative))])).content,
    write: async (relative, content, previous) => {
      const target = refusePrivate(await resolve(relative, true))
      if (previous === undefined) await ssh('makeDirectory', [host, path.posix.dirname(target), true])
      const current = previous === undefined ? undefined : await ssh<RemoteTextFile>('readText', [host, target])
      if (current && current.content !== previous) throw new Error('The file changed meanwhile; read it again')
      await ssh('writeText', [host, target, content, current?.revision ?? ''])
    },
    walk: async (relative, signal) => {
      const start = await resolve(relative)
      const result = await command(`find ${quote(start)} ${prune} -type f -print 2>/dev/null | head -n 20001`, signal)
      const files = result.stdout.split('\n').filter(Boolean).map(file => inside(root, file) ? file.slice(root === '/' ? 1 : root.length + 1) : file)
      // The last line may be cut where the output limit was reached.
      return { files: files.slice(0, 20000), truncated: files.length > 20000 }
    },
    search: async (relative, pattern, ignoreCase, accepts, signal) => {
      const start = await resolve(relative)
      const excluded = [...SKIPPED].map(name => '--exclude-dir=' + quote(name)).join(' ')
      const result = await command(`grep -rnIE ${ignoreCase ? '-i ' : ''}${excluded} -e ${quote(pattern)} -- ${quote(start)} 2>&1 | cut -c1-600 | head -n 3000`, signal)
      const matches: SearchMatch[] = []
      for (const line of result.stdout.split('\n')) {
        const match = /^(.*?):(\d+):(.*)$/.exec(line)
        if (!match) { if (/^grep: /.test(line) && !matches.length && /regular expression|unmatched|invalid/i.test(line)) throw new Error(line); continue }
        const file = inside(root, match[1]) ? match[1].slice(root === '/' ? 1 : root.length + 1) : match[1]
        if (accepts(file) && !privateFile(file)) matches.push({ file, line: Number(match[2]), text: match[3] })
      }
      return matches
    },
    run: async (line, directory, timeout, signal) => {
      const result = await remoteExec(ssh, host, { command: line, directory: await resolve(directory), timeout }, signal)
      return { code: result.code, timedOut: result.timedOut, output: result.stdout + (result.stderr ? (result.stdout && !result.stdout.endsWith('\n') ? '\n' : '') + result.stderr : '') }
    },
  }
}

export function projectFiles(project: ToolProject, ssh?: SshRun): ProjectFiles {
  if (!project.remote) return localFiles(project)
  if (!ssh) throw new Error('Remote projects are not available here')
  return remoteFiles(project, ssh)
}

/** File, search and command tools for the given projects. Read-only projects keep their files and run nothing. */
export function workspaceTools(projects: readonly ToolProject[], ssh?: SshRun): AgentTool[] {
  if (!projects.length) return []
  const single = projects.length === 1
  const files = new Map(projects.map(project => [project.key, projectFiles(project, ssh)]))
  const project = (args: Record<string, unknown>, write = false) => {
    const key = single && args.project === undefined ? projects[0].key : text(args.project, 'project', 80)
    const found = projects.find(item => item.key === key)
    if (!found) throw new Error('Unknown project. Available: ' + projects.map(item => item.key).join(', '))
    if (write && !found.writable) throw new Error(`Project "${key}" is read only`)
    return files.get(key)!
  }
  const define = (name: string, description: string, properties: Record<string, object>, required: string[], run: AgentTool['run']): AgentTool => ({
    name, description, run,
    parameters: { type: 'object', additionalProperties: false, required: single ? required : ['project', ...required],
      properties: { ...(single ? {} : { project: { type: 'string', enum: projects.map(item => item.key), description: 'Which project' } }), ...properties } },
  })
  const where = { type: 'string', description: 'Path relative to the project folder' }
  const tools = [
    define('list_files', 'List the files and folders in one folder of the project.', { path: { ...where, description: 'Folder relative to the project; empty for the project itself' } }, [], async args => {
      const entries = await project(args).list(clean(optional(args.path, 'path')))
      const lines = entries.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name)).map(entry => entry.directory ? entry.name + '/' : entry.name + '  ' + entry.size)
      return clip(lines.join('\n') || '(empty)')
    }),
    define('find_files', 'Find files by a glob such as "src/**/*.ts" or "*.json". Dependency and version-control folders are left out.', { pattern: { type: 'string' }, path: where }, ['pattern'], async (args, signal) => {
      const { files: found, truncated } = await project(args).walk(clean(optional(args.path, 'path')), signal)
      const matches = found.filter(globMatcher(text(args.pattern, 'pattern', 1000)))
      return clip(matches.slice(0, 1000).join('\n') || 'No files match') + (matches.length > 1000 || truncated ? '\n(more files exist; narrow the pattern or path)' : '')
    }),
    define('search_text', 'Search file contents with a regular expression. Returns file:line: text.', { pattern: { type: 'string', description: 'Regular expression' }, path: where, glob: { type: 'string', description: 'Only files matching this glob' }, ignore_case: { type: 'boolean' } }, ['pattern'], async (args, signal) => {
      const glob = optional(args.glob, 'glob', 1000)
      const matches = await project(args).search(clean(optional(args.path, 'path')), text(args.pattern, 'pattern', 2000), args.ignore_case === true, glob ? globMatcher(glob) : () => true, signal)
      return clip(matches.slice(0, 300).map(match => `${match.file}:${match.line}: ${match.text.slice(0, 400)}`).join('\n') || 'No matches') + (matches.length > 300 ? '\n(more matches exist; narrow the search)' : '')
    }),
    define('read_file', 'Read a text file. Lines are numbered; use offset and limit for long files.', { path: where, offset: { type: 'integer', description: 'First line, from 1' }, limit: { type: 'integer', description: 'Number of lines, at most 2000' } }, ['path'], async args => {
      const content = await project(args).read(clean(text(args.path, 'path')))
      const lines = content.split(/\r?\n/), from = whole(args.offset, 1, 1, Math.max(1, lines.length)), count = whole(args.limit, 800, 1, 2000)
      let output = '', line = from
      for (; line < from + count && line <= lines.length; line++) {
        const next = line + '\t' + lines[line - 1].slice(0, 2000) + '\n'
        if (output.length + next.length > FILE_LIMIT * 2) break
        output += next
      }
      return (output || '(empty file)') + (line <= lines.length ? `(lines ${from}–${line - 1} of ${lines.length})` : '')
    }),
  ]
  if (!projects.some(item => item.writable)) return tools
  const shells = [...new Set(projects.filter(item => item.writable).map(item => item.remote ? 'bash or sh on the server' : localShell().name))].join('; ')
  return [...tools,
    define('write_file', 'Create a text file or replace all of it. Missing folders are created. Use edit_file for changes to an existing file.', { path: where, content: { type: 'string' } }, ['path', 'content'], async args => {
      const target = clean(text(args.path, 'path')), written = text(args.content, 'content', READ_LIMIT), access = project(args, true)
      if (!target) throw new Error('A file path is needed')
      const previous = await access.read(target).catch(() => undefined)
      const content = previous?.includes('\r\n') && !written.includes('\r\n') ? written.replace(/\n/g, '\r\n') : written
      await access.write(target, content, previous)
      return `${previous === undefined ? 'Created' : 'Replaced'} ${target} (${content.split('\n').length} lines)`
    }),
    define('edit_file', 'Replace exact text in a file. old_text must occur exactly once unless replace_all is true; include surrounding lines to make it unique.', { path: where, old_text: { type: 'string' }, new_text: { type: 'string' }, replace_all: { type: 'boolean' } }, ['path', 'old_text', 'new_text'], async args => {
      const target = clean(text(args.path, 'path')), access = project(args, true), before = await access.read(target)
      // Models write \n; the file keeps its own line ends.
      const windows = before.includes('\r\n'), ends = (value: string) => windows ? value.replace(/\r?\n/g, '\r\n') : value
      const from = ends(text(args.old_text, 'old_text', READ_LIMIT)), to = ends(text(args.new_text, 'new_text', READ_LIMIT))
      if (!from) throw new Error('old_text is empty')
      const count = before.split(from).length - 1
      if (!count) throw new Error('old_text was not found in ' + target + '. Read the file again and copy the text exactly.')
      if (count > 1 && args.replace_all !== true) throw new Error(`old_text occurs ${count} times in ${target}. Include more surrounding lines, or set replace_all.`)
      await access.write(target, before.split(from).join(to), before)
      return `Changed ${target} (${count} ${count === 1 ? 'place' : 'places'})`
    }),
    define('run_command', `Run a command (${shells}) in the project and return its output and exit code. Not for interactive or never-ending programs.`, { command: { type: 'string' }, path: { ...where, description: 'Folder to run in, relative to the project' }, timeout_seconds: { type: 'integer', description: 'At most 600; 120 by default' } }, ['command'], async (args, signal) => {
      const result = await project(args, true).run(text(args.command, 'command', 50000), clean(optional(args.path, 'path')), whole(args.timeout_seconds, 120, 1, COMMAND_TIMEOUT / 1000) * 1000, signal)
      return (clip(result.output.trim()) || '(no output)') + (result.timedOut ? '\n[stopped: the time limit was reached]' : `\n[exit code ${result.code ?? 'unknown'}]`)
    }),
  ]
}
