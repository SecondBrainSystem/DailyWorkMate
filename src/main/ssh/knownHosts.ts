import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** `revoked` keys are refused outright; `changed` needs an explicit replacement by the user. */
export type HostKeyVerdict = { status: 'known' | 'unknown' | 'revoked' } | { status: 'changed'; previous: string }
interface Entry { marker: string; hosts: string; type: string; key: string }

/** The SSH wire format starts with the length-prefixed key type. */
export function hostKeyType(key: Buffer): string {
  const length = key.length >= 4 ? key.readUInt32BE(0) : 0
  const type = key.subarray(4, 4 + length).toString('latin1')
  if (!length || length > 64 || key.length < 4 + length || !/^[\w@.-]+$/.test(type)) throw new Error('Invalid server host key')
  return type
}
/** OpenSSH's fingerprint format, so it can be compared with `ssh-keygen -lf`. */
export const fingerprint = (key: Buffer) => 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
/** How OpenSSH names a server in known_hosts. */
export const knownHostName = (host: string, port: number) => port === 22 ? host.toLowerCase() : '[' + host.toLowerCase() + ']:' + port

function parse(text: string): Entry[] {
  return text.split(/\r?\n/).flatMap(line => {
    const words = line.trim().split(/\s+/)
    if (!words[0] || words[0].startsWith('#')) return []
    const marker = words[0].startsWith('@') ? words.shift()! : ''
    const [hosts, type, key] = words
    return hosts && type && key ? [{ marker, hosts, type, key }] : []
  })
}
function matchesPattern(pattern: string, name: string) {
  if (!/[*?]/.test(pattern)) return pattern === name
  return new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$').test(name)
}
function matches(entry: Entry, name: string): boolean {
  const hashed = /^\|1\|([^|]+)\|([^|]+)$/.exec(entry.hosts)
  if (hashed) {
    const expected = Buffer.from(hashed[2], 'base64')
    const actual = createHmac('sha1', Buffer.from(hashed[1], 'base64')).update(name).digest()
    return expected.length === actual.length && timingSafeEqual(expected, actual)
  }
  let found = false
  for (const pattern of entry.hosts.toLowerCase().split(',')) {
    if (pattern.startsWith('!')) { if (matchesPattern(pattern.slice(1), name)) return false }
    else if (matchesPattern(pattern, name)) found = true
  }
  return found
}

/**
 * Server keys the user has accepted, in OpenSSH's known_hosts format. The app writes only its own file;
 * the user's ~/.ssh/known_hosts is read as well, so servers trusted there need no second confirmation.
 */
export class KnownHosts {
  private writing: Promise<unknown> = Promise.resolve()
  private readonly file: string
  private readonly userFile?: string
  constructor(file: string, userFile?: string) { this.file = file; this.userFile = userFile }
  private async read(file: string | undefined): Promise<Entry[]> {
    if (!file) return []
    try { return parse(await readFile(file, 'utf8')) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      // An unreadable record must not look like "never seen": that would hide a changed key.
      throw new Error('无法读取已信任的服务器记录。 / Cannot read the trusted servers in ' + file + ': ' + (error instanceof Error ? error.message : String(error)))
    }
  }
  /** Own entries first: a key replaced in this app overrides a stale one in the user's file. */
  private async sources(name: string): Promise<Entry[][]> {
    const [own, user] = await Promise.all([this.read(this.file), this.read(this.userFile).catch(error => { console.error('[SSH]', error.message); return [] as Entry[] })])
    return [own, user].map(entries => entries.filter(entry => matches(entry, name)))
  }
  /** Key types on record, so the handshake asks for a key that can be compared. */
  async types(host: string, port: number): Promise<string[]> {
    const sources = await this.sources(knownHostName(host, port))
    return [...new Set(sources.flat().filter(entry => !entry.marker).map(entry => entry.type))]
  }
  async check(host: string, port: number, key: Buffer): Promise<HostKeyVerdict> {
    const type = hostKeyType(key), encoded = key.toString('base64')
    const sources = await this.sources(knownHostName(host, port))
    if (sources.flat().some(entry => entry.marker === '@revoked' && entry.key === encoded)) return { status: 'revoked' }
    for (const entries of sources) {
      const same = entries.filter(entry => !entry.marker && entry.type === type)
      if (same.some(entry => entry.key === encoded)) return { status: 'known' }
      if (same.length) return { status: 'changed', previous: fingerprint(Buffer.from(same[0].key, 'base64')) }
    }
    return { status: 'unknown' }
  }
  /** Records the key, replacing an earlier one of the same type for this server. */
  async trust(host: string, port: number, key: Buffer): Promise<void> {
    const name = knownHostName(host, port), type = hostKeyType(key)
    const operation = this.writing.then(async () => {
      let text = ''
      try { text = await readFile(this.file, 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      const kept = text.split(/\r?\n/).filter(line => {
        const [entry] = parse(line)
        return line.trim() && !(entry && !entry.marker && entry.type === type && matches(entry, name))
      })
      // Hashed like OpenSSH's HashKnownHosts: the file does not list the user's servers in plain text.
      const salt = randomBytes(20)
      const hashed = '|1|' + salt.toString('base64') + '|' + createHmac('sha1', salt).update(name).digest('base64')
      await mkdir(path.dirname(this.file), { recursive: true })
      const temporary = this.file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp'
      await writeFile(temporary, [...kept, hashed + ' ' + type + ' ' + key.toString('base64')].join('\n') + '\n', { mode: 0o600 })
      await rename(temporary, this.file)
    })
    this.writing = operation.catch(() => {})
    return operation
  }
}
