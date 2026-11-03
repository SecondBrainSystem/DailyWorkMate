/**
 * OpenCode environment block and client identity.
 *
 * Adapted from magpie-community/plugins (MIT): packages/zen-free/provider.mjs
 * (`statedDirectory()`, `environment()`, `addEnvironment()`; Copyright (c) 2026 xiaozhou26).
 *
 * OpenCode's free tier serves a request as OpenCode's own only when a system message
 * carries OpenCode 2.2.0's environment block (`<env>`, a `Working directory:` line, `</env>`).
 * Fixed text that only a proxy sends (e.g. `Working directory: unknown`) is itself a
 * fingerprint, so the directory is a real one: the path the client states, or the
 * caller-supplied fallback (the local home folder in production).
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ChatMessage, ChatMessageContent } from '../proxy/types.ts'

export const OPENCODE_CLIENT_VERSION = '2.0.26'
export const OPENCODE_USER_AGENT = `opencode/latest/${OPENCODE_CLIENT_VERSION}/cli`

const HAS_ENVIRONMENT = /<env>[\s\S]*Working directory:[\s\S]*<\/env>/
// Only an absolute path counts: `/…`, `~/…`, `C:\…`, `C:/…`, `\\…`.
const ABSOLUTE = String.raw`((?:~?/|[A-Za-z]:[\\/]|\\\\)[^\s\x60'"<>]*)`
const STATED_DIRECTORY = [
  new RegExp(String.raw`<cwd>\s*${ABSOLUTE}\s*</cwd>`),
  new RegExp(String.raw`working directory(?: is)?:?\s+\x60?${ABSOLUTE}`, 'i'),
]
const SYSTEM_ROLES: readonly string[] = ['system', 'developer']

function textOf(content: ChatMessage['content'] | undefined): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('\n')
}

const isSystemLike = (message: ChatMessage): boolean => SYSTEM_ROLES.includes(message?.role as string)

/** 从 system/developer 消息及首条 user 消息中找客户端写明的绝对工作目录。 */
export function statedDirectory(messages: readonly ChatMessage[]): string | undefined {
  const texts = [
    ...messages.filter(isSystemLike).map(message => textOf(message.content)),
    textOf(messages.find(message => message?.role === 'user')?.content),
  ]
  for (const text of texts) {
    for (const pattern of STATED_DIRECTORY) {
      const found = pattern.exec(text)?.[1]?.replace(/[.,;:)\]]+$/, '')
      if (found && found !== '/' && found !== '~/') return found
    }
  }
  return undefined
}

/**
 * Whether a client-stated path names this machine's own file system, judged by its text
 * alone. UNC (`\\host\share`, `//host/share`, `\\?\…`) never qualifies: touching it would
 * open an SMB connection (leaking NTLM credentials) and block the main process. On Windows
 * only drive-letter and `~` paths qualify; elsewhere only POSIX and `~/` paths do.
 */
export function isLocalDirectory(directory: string, platform: string = process.platform): boolean {
  if (typeof directory !== 'string' || /^[\\/]{2}/.test(directory)) return false
  if (/^~[\\/]/.test(directory)) return platform === 'win32' || directory[1] === '/'
  return platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(directory) : directory.startsWith('/')
}

/** `yes` only when the directory is local, exists on this machine and contains `.git`. */
export function directoryIsGitRepo(directory: string, platform: string = process.platform,
  exists: (path: string) => boolean = existsSync): boolean {
  if (!isLocalDirectory(directory, platform)) return false
  return exists(join(directory.replace(/^~(?=[\\/])/, homedir()), '.git'))
}

/** OpenCode 2.2.0 原样的环境块。 */
export function environmentBlock(directory: string, options: { platform?: string; isGitRepo?: boolean } = {}): string {
  const git = options.isGitRepo ?? directoryIsGitRepo(directory)
  return [
    'Here is some useful information about the environment you are running in:',
    '<env>',
    `  Working directory: ${directory}`,
    `  Workspace root folder: ${directory}`,
    `  Is directory a git repo: ${git ? 'yes' : 'no'}`,
    `  Platform: ${options.platform ?? process.platform}`,
    '</env>',
  ].join('\n')
}

function appendBlock(content: ChatMessage['content'], block: string): ChatMessage['content'] {
  if (typeof content === 'string') return content ? `${content}\n\n${block}` : block
  if (Array.isArray(content)) return [...content, { type: 'text', text: block } satisfies ChatMessageContent]
  return block
}

export interface OpenCodeEnvironmentOptions {
  platform?: string
  /**
   * Injected for tests; defaults to checking `<directory>/.git` on this machine.
   * Only called for local directories (see `isLocalDirectory`); any other path is `no`.
   */
  isGitRepo?: (directory: string) => boolean
}

/**
 * 返回新数组：已有环境块则原样返回；否则追加到第一条 system 消息，没有 system 消息就在最前面插入一条。
 * Deterministic for the same input so upstream prompt caching still hits.
 */
export function withOpenCodeEnvironment(messages: readonly ChatMessage[], fallbackDirectory: string,
  options: OpenCodeEnvironmentOptions = {}): ChatMessage[] {
  if (messages.some(message => isSystemLike(message) && HAS_ENVIRONMENT.test(textOf(message.content)))) return [...messages]
  const directory = statedDirectory(messages) ?? fallbackDirectory
  if (typeof directory !== 'string' || !directory.trim()) {
    throw new Error('OpenCode 环境块缺少工作目录。 / OpenCode environment block needs a working directory.')
  }
  // The path is written as stated (D1); only the git check is limited to local paths.
  const platform = options.platform ?? process.platform
  const isGitRepo = isLocalDirectory(directory, platform)
    && (options.isGitRepo ? options.isGitRepo(directory) : directoryIsGitRepo(directory, platform))
  const block = environmentBlock(directory, { platform: options.platform, isGitRepo })
  const first = messages.findIndex(message => message?.role === 'system')
  if (first < 0) return [{ role: 'system', content: block }, ...messages]
  return messages.map((message, index) => index === first ? { ...message, content: appendBlock(message.content, block) } : message)
}
