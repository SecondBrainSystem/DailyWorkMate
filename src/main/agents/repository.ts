import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isWithin } from '../companion/workspaces.ts'
import type { TaskChanges } from '../../shared/orchestration.ts'
import { remoteExec, type SshRun, type ToolProject } from './workspaceTools.ts'

const PATCH_LIMIT = 20 * 1024 * 1024
const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'"
/** Repository hooks and file monitors are the user's; they are not run for this bookkeeping. */
const PLAIN = ['-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'), '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', '-c', 'core.safecrlf=false']
const REMOTE_PLAIN = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', '-c', 'core.safecrlf=false']

function localGit(directory: string, args: string[], env: Record<string, string> = {}, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', [...PLAIN, ...args], { cwd: directory, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', ...env }, windowsHide: true, maxBuffer: PATCH_LIMIT, timeout: 120000, encoding: 'utf8' },
      (error, stdout, stderr) => error ? reject(new Error(stderr.trim().slice(-2000) || error.message)) : resolve(stdout))
    child.stdin?.on('error', () => {})
    child.stdin?.end(input ?? '')
  })
}

/**
 * States of a project's git repository: what a task changed, and separate working copies. A snapshot is a tree
 * object made through a temporary index, so it includes new files and never touches the user's index or branches.
 */
export class Repository {
  private readonly project: ToolProject
  private readonly ssh?: SshRun
  constructor(project: ToolProject, ssh?: SshRun) { this.project = project; this.ssh = ssh }

  private async git(args: string[], env: Record<string, string> = {}, input?: string, directory = this.project.path): Promise<string> {
    if (!this.project.remote) return localGit(directory, args, env, input)
    const variables = Object.entries({ GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', ...env }).map(([name, value]) => name + '=' + quote(value)).join(' ')
    const result = await remoteExec(this.ssh!, this.project.remote.hostId, { command: variables + ' git ' + [...REMOTE_PLAIN, ...args].map(quote).join(' '), directory, timeout: 120000, ...(input === undefined ? {} : { stdin: input }) }, new AbortController().signal)
    if (result.code) throw new Error(result.stderr.trim().slice(-2000) || 'git failed')
    // A patch with its middle missing must not look like the whole one.
    if (result.truncated) throw new Error('更改内容过大，无法从服务器完整读取。 / This change is too large to read from the server.')
    return result.stdout
  }

  /** The top folder of the repository, or '' when the project is not in one or another repository around it ignores it. */
  async root(): Promise<string> {
    const top = await this.git(['rev-parse', '--show-toplevel']).then(value => value.trim(), () => '')
    if (!top) return ''
    return this.git(['check-ignore', '--quiet', '--', '.']).then(() => '', () => top)
  }

  /** The current files as a tree, without ignored ones. '' outside a repository. */
  async snapshot(directory = this.project.path): Promise<string> {
    if (!await this.root()) return ''
    const remote = !!this.project.remote, name = 'dwm-index-' + randomUUID()
    const index = remote ? '/tmp/' + name : path.join(os.tmpdir(), name)
    const env = { GIT_INDEX_FILE: index }
    const write = async () => {
      await this.git(['add', '-A', '--', '.'], env, undefined, directory)
      return (await this.git(['write-tree'], env, undefined, directory)).trim()
    }
    try {
      try {
        // A copy of the user's index knows which files are unchanged, so large repositories are not read again.
        const current = (await this.git(['rev-parse', '--git-path', 'index'], {}, undefined, directory)).trim()
        if (remote) { if ((await remoteExec(this.ssh!, this.project.remote!.hostId, { command: 'cp -- ' + quote(current) + ' ' + quote(index), directory, timeout: 60000 }, new AbortController().signal)).code) throw new Error('No index') }
        else await copyFile(path.resolve(directory, current), index)
        return await write()
      } catch {
        // No index yet, or one in the middle of a merge. Files outside the project folder stay as in HEAD.
        await this.git(['read-tree', 'HEAD'], env, undefined, directory).catch(() => this.git(['read-tree', '--empty'], env, undefined, directory))
        return await write()
      }
    } finally {
      if (remote) await remoteExec(this.ssh!, this.project.remote!.hostId, { command: 'rm -f ' + quote(index) + ' ' + quote(index + '.lock'), directory: this.project.path, timeout: 10000 }, new AbortController().signal).catch(() => {})
      else await Promise.all([rm(index, { force: true }), rm(index + '.lock', { force: true })])
    }
  }

  async changes(before: string, after: string): Promise<TaskChanges> {
    const lines = (await this.git(['diff', '--numstat', before, after])).split('\n').filter(Boolean)
    return lines.reduce((sum, line) => {
      const [added, removed] = line.split('\t')
      return { files: sum.files + 1, additions: sum.additions + (Number(added) || 0), deletions: sum.deletions + (Number(removed) || 0) }
    }, { files: 0, additions: 0, deletions: 0 })
  }
  patch(before: string, after: string): Promise<string> { return this.git(['diff', '--binary', '--full-index', before, after]) }

  /** A copy of the current files, uncommitted changes included, on its own branch in `directory`. Returns the project's folder in it. */
  async createWorktree(directory: string, branch: string): Promise<{ base: string; project: string }> {
    if (this.project.remote) throw new Error('Separate copies are available for projects on this computer only')
    const top = await this.root()
    if (!top) throw new Error('A separate copy needs a git repository')
    const base = await this.snapshot()
    const author = { GIT_AUTHOR_NAME: 'DailyWorkMate', GIT_AUTHOR_EMAIL: 'dailyworkmate@localhost', GIT_COMMITTER_NAME: 'DailyWorkMate', GIT_COMMITTER_EMAIL: 'dailyworkmate@localhost' }
    const parent = await this.git(['rev-parse', '--verify', 'HEAD']).then(value => ['-p', value.trim()], () => [])
    const commit = (await this.git(['commit-tree', base, ...parent, '-m', 'State of the project when the task started'], author)).trim()
    await mkdir(path.dirname(directory), { recursive: true })
    await this.git(['worktree', 'add', '-b', branch, directory, commit])
    const inner = path.relative(top, this.project.path)
    return { base, project: inner && !inner.startsWith('..') ? path.join(directory, inner) : directory }
  }
  /** Puts changes into the project's files without staging them. Nothing is changed when a part does not fit. */
  async apply(patch: string): Promise<void> {
    if (!patch.trim()) return
    const top = await this.root()
    if (!top) throw new Error('The project is no longer a git repository')
    await this.git(['apply', '--binary', '--whitespace=nowarn', '-'], {}, patch, top)
  }
  /** `directory` is what createWorktree was given. Only folders inside `managed`, this application's own folder, are deleted. */
  async removeWorktree(directory: string, branch: string, managed: string): Promise<void> {
    if (!path.isAbsolute(managed) || !isWithin(managed, directory) || path.relative(managed, directory) === '') throw new Error('Not a working copy of this application')
    await this.git(['worktree', 'remove', '--force', directory]).catch(async () => {
      await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
      await this.git(['worktree', 'prune']).catch(() => {})
    })
    if (branch.startsWith('dwm/')) await this.git(['branch', '-D', branch]).catch(() => {})
  }
}
