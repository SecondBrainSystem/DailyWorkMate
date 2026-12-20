/**
 * The working directory the OpenCode system prompt states.
 *
 * Adapted from magpie-community/plugins (MIT): packages/zen-free/provider.mjs
 * (`statedDirectory()`; Copyright (c) 2026 xiaozhou26).
 *
 * Fixed text that only a proxy sends (e.g. `Working directory: unknown`) is itself a fingerprint, so the
 * directory is a real one: the path the client states, or the caller's fallback (the local home folder).
 */
import type { ChatMessage } from '../proxy/types.ts'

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

/** 从 system/developer 消息及首条 user 消息中找客户端写明的绝对工作目录。 */
export function statedDirectory(messages: readonly ChatMessage[]): string | undefined {
  const texts = [
    ...messages.filter(message => SYSTEM_ROLES.includes(message?.role as string)).map(message => textOf(message.content)),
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
