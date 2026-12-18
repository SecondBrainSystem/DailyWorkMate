import { readFile, readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { SshForward, SshHostInput } from '../../shared/ssh.ts'
import { randomUUID } from 'node:crypto'

// Reads the parts of ssh_config(5) that map to a saved host. Which directives matter (first value wins,
// Include, ProxyJump, pattern-only blocks skipped) follows t8y2/motty (Apache-2.0): internal/sshconfig.

interface Block { patterns: string[]; match: boolean; options: Map<string, string[]> }
const MAX_FILES = 64, MAX_DEPTH = 8, MAX_SIZE = 1024 * 1024

/** `Keyword value`, `Keyword=value`, with quoted words. */
export function configWords(line: string): string[] {
  const text = line.trim()
  if (!text || text.startsWith('#')) return []
  const match = /^([A-Za-z]+)(?:\s*=\s*|\s+)(.*)$/.exec(text)
  if (!match) return []
  const words = [...match[2].matchAll(/"([^"]*)"|(\S+)/g)]
  const comment = words.findIndex(word => word[2]?.startsWith('#'))
  return [match[1].toLowerCase(), ...(comment < 0 ? words : words.slice(0, comment)).map(word => word[1] ?? word[2])]
}
const wildcard = (pattern: string) => new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i')
function applies(block: Block, alias: string): boolean {
  if (block.match) return false
  if (block.patterns.some(pattern => pattern.startsWith('!') && wildcard(pattern.slice(1)).test(alias))) return false
  return block.patterns.some(pattern => !pattern.startsWith('!') && wildcard(pattern).test(alias))
}

async function expandInclude(pattern: string, directory: string, home: string): Promise<string[]> {
  const expanded = pattern.startsWith('~/') ? path.join(home, pattern.slice(2)) : path.isAbsolute(pattern) ? pattern : path.join(directory, pattern)
  const name = path.basename(expanded)
  if (!/[*?]/.test(name)) return [expanded]
  const folder = path.dirname(expanded)
  const names = await readdir(folder).catch(() => [] as string[])
  return names.filter(item => wildcard(name).test(item) && (!item.startsWith('.') || name.startsWith('.'))).sort().map(item => path.join(folder, item))
}
async function readBlocks(file: string, directory: string, home: string, blocks: Block[], seen: { files: number }, depth: number, inherited?: Block) {
  if (depth > MAX_DEPTH || ++seen.files > MAX_FILES) return
  let text: string
  try { text = await readFile(file, 'utf8') } catch (error) { if (!depth && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return }
  if (text.length > MAX_SIZE) return
  // Lines before the first Host apply to every host, or to the block that includes this file.
  let current = inherited || { patterns: ['*'], match: false, options: new Map<string, string[]>() }
  if (!inherited) blocks.push(current)
  for (const line of text.split(/\r?\n/)) {
    const [keyword, ...words] = configWords(line)
    if (!keyword) continue
    if (keyword === 'host' || keyword === 'match') {
      current = { patterns: keyword === 'host' ? words : [], match: keyword === 'match', options: new Map() }
      blocks.push(current)
    } else if (keyword === 'include') {
      for (const pattern of words) for (const target of await expandInclude(pattern, directory, home)) await readBlocks(target, directory, home, blocks, seen, depth + 1, current)
    } else if (words.length) {
      // Forwards and key files add up; for everything else the first value wins.
      const values = current.options.get(keyword) || []
      if (!values.length || ['localforward', 'remoteforward', 'dynamicforward', 'identityfile'].includes(keyword)) current.options.set(keyword, [...values, words.join(' ')])
    }
  }
}

const portOf = (value: string | undefined) => { const port = Number(value); return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined }
function forward(type: SshForward['type'], value: string): SshForward[] {
  const [bind, target] = value.split(/\s+/)
  const bindPort = portOf(bind.split(':').pop())
  if (!bindPort) return []
  if (type === 'dynamic') return [{ id: randomUUID(), type, bindPort, targetHost: '', targetPort: 0, label: '', auto: false }]
  const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(target || '')
  const targetPort = portOf(match?.[3])
  return match && targetPort ? [{ id: randomUUID(), type, bindPort, targetHost: match[1] || match[2], targetPort, label: '', auto: false }] : []
}

export interface ConfigHost { alias: string; jump: string; host: SshHostInput }
/** Every concrete `Host` alias with its effective settings. `jump` names another alias or `user@host:port`. */
export async function readSshConfig(file = path.join(os.homedir(), '.ssh', 'config'), home = os.homedir()): Promise<ConfigHost[]> {
  const blocks: Block[] = []
  await readBlocks(file, path.dirname(file), home, blocks, { files: 0 }, 0)
  const aliases = [...new Set(blocks.flatMap(block => block.match ? [] : block.patterns.filter(pattern => !/[*?!]/.test(pattern))))].slice(0, 500)
  return aliases.map(alias => {
    const options = new Map<string, string[]>()
    for (const block of blocks) if (applies(block, alias)) for (const [key, values] of block.options) {
      const existing = options.get(key)
      options.set(key, existing && ['localforward', 'remoteforward', 'dynamicforward', 'identityfile'].includes(key) ? [...existing, ...values] : existing || values)
    }
    const value = (key: string) => options.get(key)?.[0]
    const host = (value('hostname') || alias).replace(/%h/g, alias).replace(/%%/g, '%')
    const user = value('user') || ''
    const identity = value('identityfile')?.replace(/%d/g, home).replace(/%h/g, host).replace(/%r/g, user)
    const jump = value('proxyjump')
    const forwards = [...(options.get('localforward') || []).flatMap(item => forward('local', item)), ...(options.get('remoteforward') || []).flatMap(item => forward('remote', item)), ...(options.get('dynamicforward') || []).flatMap(item => forward('dynamic', item))]
    const alive = Number(value('serveraliveinterval'))
    return { alias, jump: jump && jump.toLowerCase() !== 'none' ? jump : '', host: {
      name: alias, host, port: portOf(value('port')) ?? 22, user,
      ...(identity && identity.toLowerCase() !== 'none' ? { auth: 'auto' as const, keyPath: identity.startsWith('~/') ? path.join(home, identity.slice(2)) : identity } : {}),
      ...(forwards.length ? { forwards: forwards.slice(0, 16) } : {}),
      ...(Number.isInteger(alive) && alive > 0 && alive <= 3600 ? { keepAlive: alive } : {}),
    } }
  })
}
