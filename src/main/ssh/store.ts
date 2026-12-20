import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { MAX_SSH_HOSTS, jumpChain, parseSshAddress, sshId, sshLabel, validateSshHost, type SshHost, type SshHostInput, type SshHostView, type SshImportCandidate } from '../../shared/ssh.ts'
import { boundedText } from '../../shared/companion.ts'
import { readSshConfig } from './config.ts'

export type SecretKind = 'password' | 'passphrase'
export interface SecretCipher { available: () => boolean; encrypt: (text: string) => string; decrypt: (value: string) => string }
interface Saved { version: 1; hosts: SshHost[] }
type Vault = Record<string, Partial<Record<SecretKind, string>>>

export async function writeJson(file: string, value: unknown) {
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = file + '.' + randomUUID() + '.tmp'
  await writeFile(temporary, JSON.stringify(value, null, 1), { mode: 0o600 })
  await rename(temporary, file)
}
export async function readJson<T>(file: string, limit: number): Promise<T | undefined> {
  let text: string
  try { text = await readFile(file, 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  if (text.length > limit) throw new Error('Saved SSH data exceeds the size limit')
  return JSON.parse(text) as T
}

/**
 * Saved servers and, separately, their passwords encrypted by the operating system. Where the system offers
 * no encryption, passwords are asked for every time instead of being written in plain text.
 */
export class SshHostStore {
  private hosts?: SshHost[]
  private vault?: Vault
  private writing: Promise<unknown> = Promise.resolve()
  private readonly directory: string
  private readonly cipher: SecretCipher
  constructor(directory: string, cipher: SecretCipher) { this.directory = directory; this.cipher = cipher }
  private get hostsFile() { return path.join(this.directory, 'hosts.json') }
  private get vaultFile() { return path.join(this.directory, 'secrets.json') }
  /** The files were deleted: nothing of them may be written again. */
  forget() { this.hosts = undefined; this.vault = undefined }
  canStoreSecrets() { try { return this.cipher.available() } catch { return false } }

  async list(): Promise<SshHost[]> {
    if (!this.hosts) {
      let saved: Saved | undefined
      try {
        saved = await readJson<Saved>(this.hostsFile, 4 * 1024 * 1024)
        if (saved && !Array.isArray(saved.hosts)) throw new Error('Invalid saved SSH hosts')
      } catch (error) {
        // Keep the unreadable file instead of overwriting it with an empty list on the next save.
        const backup = this.hostsFile + '.recovery-' + Date.now()
        console.error('[SSH] Saved hosts were unreadable and kept as ' + backup + ':', error instanceof Error ? error.message : String(error))
        await rename(this.hostsFile, backup)
      }
      this.hosts = (saved?.hosts || []).flatMap(host => { try { return [validateSshHost(host)] } catch (error) { console.error('[SSH] Skipped a saved host:', error instanceof Error ? error.message : String(error)); return [] } })
    }
    return this.hosts
  }
  private async secrets(): Promise<Vault> {
    if (!this.vault) {
      try { this.vault = await readJson<Vault>(this.vaultFile, 4 * 1024 * 1024) || {} }
      catch (error) { console.error('[SSH] Saved passwords are unreadable:', error instanceof Error ? error.message : String(error)); this.vault = {} }
    }
    return this.vault
  }
  private change<T>(work: () => Promise<T>): Promise<T> {
    const operation = this.writing.then(work)
    this.writing = operation.catch(() => {})
    return operation
  }
  private async saveHosts(hosts: SshHost[]) { await writeJson(this.hostsFile, { version: 1, hosts } satisfies Saved); this.hosts = hosts }

  async view(): Promise<SshHostView[]> {
    const [hosts, vault] = await Promise.all([this.list(), this.secrets()])
    return hosts.map(host => ({ ...structuredClone(host), savedPassword: !!vault[host.id]?.password, savedPassphrase: !!vault[host.id]?.passphrase }))
  }
  async save(input: SshHostInput): Promise<SshHostView> {
    if (!input || typeof input !== 'object') throw new Error('Invalid SSH host')
    const id = await this.change(async () => {
      const hosts = await this.list()
      const existing = input.id ? hosts.find(host => host.id === sshId(input.id)) : undefined
      if (input.id && !existing) throw new Error('这台服务器已被删除。 / This server was removed.')
      if (!existing && hosts.length >= MAX_SSH_HOSTS) throw new Error('At most ' + MAX_SSH_HOSTS + ' servers can be saved')
      const host = validateSshHost({ ...existing, ...input, id: existing?.id ?? randomUUID(), createdAt: existing?.createdAt ?? Date.now(), lastUsedAt: existing?.lastUsedAt ?? 0 })
      const next = existing ? hosts.map(item => item.id === host.id ? host : item) : [...hosts, host]
      jumpChain(host, next)
      await this.saveHosts(next)
      // A password belongs to one account: it must not be offered to another server or user.
      if (existing && (existing.host !== host.host || existing.port !== host.port || existing.user !== host.user)) await this.writeSecret(host.id, 'password', null)
      if (existing && existing.keyPath !== host.keyPath) await this.writeSecret(host.id, 'passphrase', null)
      return host.id
    })
    return (await this.view()).find(host => host.id === id)!
  }
  async remove(value: unknown) {
    const id = sshId(value)
    await this.change(async () => {
      const hosts = await this.list()
      const dependent = hosts.find(host => host.jumpId === id)
      if (dependent) throw new Error('“' + dependent.name + '”正在使用它作为跳板机。 / "' + dependent.name + '" connects through this server.')
      await this.saveHosts(hosts.filter(host => host.id !== id))
      const vault = await this.secrets()
      if (vault[id]) { const { [id]: _removed, ...rest } = vault; await writeJson(this.vaultFile, rest); this.vault = rest }
    })
  }
  /** Only moves the host up in "recent" lists. */
  async used(value: unknown) {
    const id = sshId(value)
    await this.change(async () => { const hosts = await this.list(); if (hosts.some(host => host.id === id)) await this.saveHosts(hosts.map(host => host.id === id ? { ...host, lastUsedAt: Date.now() } : host)) })
  }
  private async writeSecret(id: string, kind: SecretKind, value: string | null) {
    const vault = await this.secrets()
    if (value === null && !vault[id]?.[kind]) return
    if (value !== null && !this.canStoreSecrets()) throw new Error('系统没有可用的加密存储，密码不会被保存。 / This system offers no secure storage, so passwords are not saved.')
    const { [kind]: _previous, ...kept } = vault[id] || {}
    const entry = value === null ? kept : { ...kept, [kind]: this.cipher.encrypt(value) }
    const { [id]: _entry, ...rest } = vault
    const next = Object.keys(entry).length ? { ...rest, [id]: entry } : rest
    await writeJson(this.vaultFile, next)
    this.vault = next
  }
  async setSecret(value: unknown, kind: SecretKind, secret: string | null): Promise<SshHostView> {
    const id = sshId(value)
    if (kind !== 'password' && kind !== 'passphrase') throw new Error('Invalid secret')
    if (secret !== null) boundedText(secret, 'secret', 4096, true)
    await this.change(async () => { if (!(await this.list()).some(host => host.id === id)) throw new Error('这台服务器已被删除。 / This server was removed.'); await this.writeSecret(id, kind, secret) })
    return (await this.view()).find(host => host.id === id)!
  }
  async secret(id: string, kind: SecretKind): Promise<string | undefined> {
    const encrypted = (await this.secrets())[id]?.[kind]
    if (!encrypted || !this.canStoreSecrets()) return undefined
    try { return this.cipher.decrypt(encrypted) }
    catch (error) { console.error('[SSH] A saved password could not be decrypted:', error instanceof Error ? error.message : String(error)); return undefined }
  }
  /** Hosts in the user's ssh_config that are not saved yet. Nothing is stored until the user picks them. */
  async importCandidates(file?: string): Promise<SshImportCandidate[]> {
    const [entries, hosts] = await Promise.all([readSshConfig(file), this.list()])
    const known = new Set(hosts.map(host => sshLabel(host).toLowerCase()))
    return entries.flatMap(entry => {
      const host = { ...entry.host, port: entry.host.port ?? 22, user: entry.host.user ?? '' }
      if (known.has(sshLabel(host).toLowerCase())) return []
      try { validateSshHost({ ...host, id: randomUUID() }) } catch { return [] }
      if (!entry.jump) return [host]
      // Saved already: linked now. Otherwise linked by importHosts, which may save the jump host in the same go.
      const jump = jumpLabel(entry.jump, entries), saved = hosts.find(item => sshLabel(item).toLowerCase() === jump.toLowerCase())
      return [{ ...host, ...(saved ? { jumpId: saved.id } : { jump }) }]
    })
  }
  async importHosts(inputs: readonly SshImportCandidate[]): Promise<Array<{ name: string; jump: string }>> {
    const open: Array<{ id: string; name: string; jump: string; host: string }> = []
    for (const input of inputs) {
      const { id: _id, jump, ...host } = input, saved = await this.save(host)
      if (jump) open.push({ id: saved.id, name: saved.name, host: saved.host, jump: boundedText(jump, 'jump host', 1000) })
    }
    const missing: Array<{ name: string; jump: string }> = []
    for (const item of open) {
      const jump = (await this.list()).find(host => host.id !== item.id && sshLabel(host).toLowerCase() === item.jump.toLowerCase())
      const linked = jump && await this.save({ id: item.id, host: item.host, jumpId: jump.id }).then(() => true, error => { console.warn('[SSH] Jump host not linked:', error instanceof Error ? error.message : String(error)); return false })
      if (!linked) missing.push({ name: item.name, jump: item.jump })
    }
    return missing
  }
}

/** The address a `ProxyJump` value leads to. It may name an alias, with or without a user and port of its own. */
function jumpLabel(jump: string, entries: ReadonlyArray<{ alias: string; host: SshHostInput }>): string {
  // Several servers in a row: each of them has to be saved with its own jump host.
  const address = jump.includes(',') ? undefined : parseSshAddress(jump)
  if (!address) return jump
  const alias = entries.find(entry => entry.alias.toLowerCase() === address.host.toLowerCase())?.host
  return sshLabel(alias ? { host: alias.host, port: /:\d+\/?$/.test(jump) ? address.port : alias.port ?? 22, user: address.user || alias.user || '' } : address)
}
