import { boundedText } from './companion.ts'

/** `auto`: SSH agent, the usual key files, then password. */
export type SshAuthMethod = 'auto' | 'agent' | 'key' | 'password'
/** `dynamic` is a SOCKS5 proxy on this computer. Every local listener is bound to loopback. */
export type SshForwardType = 'local' | 'remote' | 'dynamic'
export interface SshForward {
  id: string; type: SshForwardType
  /** Port that accepts connections: on this computer (local, dynamic) or on the server (remote). */
  bindPort: number
  targetHost: string; targetPort: number
  label: string
  /** Start whenever a terminal connects to this host. */
  auto: boolean
}
export interface SshProxy { type: 'socks5' | 'http'; host: string; port: number }
/** A saved server. Passwords and key passphrases are never part of it (see SshHostView). */
export interface SshHost {
  id: string; name: string
  host: string; port: number; user: string
  auth: SshAuthMethod; keyPath: string
  /** Another saved host to connect through; empty: connect directly. */
  jumpId: string
  proxy?: SshProxy
  group: string; color: string
  /** Folder new terminals start in; empty: the account's home folder. */
  directory: string
  /** Typed into new terminals once the shell is ready. */
  startup: string
  /** Seconds between keep-alive probes; 0 turns them off. */
  keepAlive: number
  forwards: SshForward[]
  createdAt: number; lastUsedAt: number
}
export type SshHostInput = Partial<SshHost> & Pick<SshHost, 'host'>
export interface SshHostView extends SshHost { savedPassword: boolean; savedPassphrase: boolean }
/** A server found in ssh_config. `jump`: address of the server it connects through, when that one is not saved yet. */
export type SshImportCandidate = SshHostInput & { jump?: string }

export type SshPromptKind = 'host-key' | 'host-key-changed' | 'password' | 'passphrase' | 'interactive'
/** A question only the user (or the encrypted password store) can answer while connecting. */
export interface SshPrompt {
  id: string; hostId: string; hostName: string; address: string
  kind: SshPromptKind
  /** 1 for the first question of this kind, higher after a wrong answer. */
  attempt: number
  title: string; instructions: string
  fields: Array<{ label: string; echo: boolean }>
  canRemember: boolean
  keyType?: string; fingerprint?: string; previousFingerprint?: string; keyPath?: string
}
export interface SshPromptReply { accept: boolean; answers?: string[]; remember?: boolean }

export type SshForwardStatus = { id: string; status: 'starting' | 'active' | 'error'; error: string; connections: number; bindPort: number }
export interface SshConnectionInfo {
  hostId: string; status: 'connecting' | 'connected'; since: number
  terminals: number
  system: string
  forwards: SshForwardStatus[]
}
export interface SshTransfer {
  id: string; hostId: string; direction: 'upload' | 'download'
  name: string; status: 'running' | 'done' | 'error' | 'cancelled'
  bytes: number; total: number; files: number; filesDone: number
  current: string; error: string; startedAt: number; endedAt: number
  target: string
}
export interface SshStatus { connections: SshConnectionInfo[]; transfers: SshTransfer[] }

export interface RemoteEntry { name: string; path: string; type: 'file' | 'directory' | 'link' | 'other'; size: number; modifiedAt: number; mode: number; linkToDirectory?: boolean }
export interface RemoteListing { path: string; parent: string; entries: RemoteEntry[]; truncated: boolean }
export interface RemoteTextFile { content: string; revision: string; size: number }
export interface RemoteExecResult { code: number | null; signal: string; stdout: string; stderr: string; timedOut: boolean; truncated: boolean }
export interface RemoteStats {
  system: string; hostname: string; uptime: number; load: number[]; cores: number
  cpu: number | null
  memoryTotal: number; memoryUsed: number; swapTotal: number; swapUsed: number
  disks: Array<{ mount: string; total: number; used: number }>
  receiveRate: number | null; sendRate: number | null
  processes: Array<{ pid: number; user: string; cpu: number; memory: number; command: string }>
  sampledAt: number
}

/**
 * A folder on a server that terminals opened or moved to (`cd`), or that the user pinned. Like recent folders per host
 * in VS Code Remote-SSH and bookmarks in MobaXterm, ranked like zoxide: often and recently used first.
 */
export interface RemoteFolder { path: string; uses: number; lastUsedAt: number; pinned: boolean }
/** One server's folders, and its home folder as its shell reported it (never listed itself). */
export interface RemoteFolderSet { home: string; folders: RemoteFolder[] }
/** By saved host ID. */
export type RemoteFolderIndex = Record<string, RemoteFolderSet>

export type SshEvent = { type: 'status'; status: SshStatus } | { type: 'prompt'; prompt: SshPrompt } | { type: 'prompt-closed'; id: string } | { type: 'hosts'; hosts: SshHostView[] } | { type: 'folders'; folders: RemoteFolderIndex }
export interface SshAPI {
  hosts: () => Promise<SshHostView[]>
  saveHost: (input: SshHostInput) => Promise<SshHostView>
  removeHost: (id: string) => Promise<void>
  /** Password and passphrase kept in the encrypted store; null forgets it. */
  setSecret: (id: string, kind: 'password' | 'passphrase', value: string | null) => Promise<SshHostView>
  canStoreSecrets: () => Promise<boolean>
  /** Hosts in ~/.ssh/config that are not saved yet. */
  importCandidates: () => Promise<SshImportCandidate[]>
  /** Saves the servers and links their jump hosts. Returns those whose jump host is not saved. */
  importHosts: (hosts: SshImportCandidate[]) => Promise<Array<{ name: string; jump: string }>>
  status: () => Promise<SshStatus>
  prompts: () => Promise<SshPrompt[]>
  reply: (promptId: string, reply: SshPromptReply) => Promise<void>
  connect: (hostId: string) => Promise<SshConnectionInfo>
  disconnect: (hostId: string) => Promise<void>
  list: (hostId: string, path: string) => Promise<RemoteListing>
  readText: (hostId: string, path: string) => Promise<RemoteTextFile>
  writeText: (hostId: string, path: string, content: string, revision: string) => Promise<RemoteTextFile>
  makeDirectory: (hostId: string, path: string) => Promise<void>
  renamePath: (hostId: string, from: string, to: string) => Promise<void>
  removePath: (hostId: string, path: string) => Promise<void>
  changeMode: (hostId: string, path: string, mode: number) => Promise<void>
  /** Absolute local paths dropped on a remote folder. Existing names are returned as conflicts unless `overwrite`. */
  upload: (hostId: string, localPaths: string[], remoteDirectory: string, overwrite: boolean) => Promise<SshTransfer | { conflicts: string[] }>
  pickUpload: (folders: boolean) => Promise<string[]>
  download: (hostId: string, remotePaths: string[]) => Promise<SshTransfer | null>
  cancelTransfer: (id: string) => Promise<void>
  /** Opens the local folder a finished download was saved in. */
  revealTransfer: (id: string) => Promise<void>
  clearTransfers: () => Promise<void>
  startForward: (hostId: string, forward: SshForward) => Promise<void>
  stopForward: (hostId: string, forwardId: string) => Promise<void>
  stats: (hostId: string) => Promise<RemoteStats>
  pickKey: () => Promise<string | null>
  /** Remembered folders of every saved server. */
  folders: () => Promise<RemoteFolderIndex>
  /** Pins a folder (adding it when it is not remembered yet) or unpins it. */
  pinFolder: (hostId: string, path: string, pinned: boolean) => Promise<void>
  forgetFolder: (hostId: string, path: string) => Promise<void>
  onEvent: (listener: (event: SshEvent) => void) => () => void
}

export const MAX_SSH_HOSTS = 256
export const MAX_SSH_FORWARDS = 16
/** Editable text files are read and written whole. */
export const REMOTE_TEXT_LIMIT = 2 * 1024 * 1024

const uuid = /^[a-f0-9-]{32,36}$/
export function sshId(value: unknown, name = 'SSH host'): string {
  const id = boundedText(value, name, 36, true)
  if (!uuid.test(id)) throw new Error('Invalid ' + name)
  return id
}
const line = (value: unknown, name: string, limit: number, required = false) => {
  const text = boundedText(value ?? '', name, limit, required).trim()
  if (/[\u0000-\u001f\u007f]/.test(text)) throw new Error('Invalid ' + name)
  return text
}
export function sshPort(value: unknown, name = 'SSH port'): number {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 65535) throw new Error('端口应为 1–65535。 / Ports are 1–65535: ' + name)
  return value as number
}
/** A host name or address: never an option, a URL or a command line. */
export function sshAddress(value: unknown, name = 'SSH address'): string {
  const address = line(value, name, 253, true).replace(/^\[([0-9a-fA-F:.%\w]+)\]$/, '$1')
  if (address.startsWith('-') || /[\s/\\@'"`$;&|<>(){}]/.test(address)) throw new Error('服务器地址无效。 / Invalid server address: ' + address)
  return address
}
/** An absolute POSIX path (also used for `C:/…` on Windows servers, which SFTP reports as `/C:/…`). */
export function remotePath(value: unknown, name = 'remote path'): string {
  const text = boundedText(value, name, 4096, true)
  if (!text.startsWith('/') || /[\u0000]/.test(text)) throw new Error('远程路径必须是绝对路径。 / Remote paths must be absolute: ' + name)
  return normalizeRemotePath(text)
}
/** Resolves `.`, `..` and repeated slashes without touching the server. */
export function normalizeRemotePath(value: string): string {
  const parts: string[] = []
  for (const part of value.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return '/' + parts.join('/')
}
export const remoteJoin = (directory: string, name: string) => normalizeRemotePath(directory + '/' + name)
export const remoteParent = (value: string) => normalizeRemotePath(value + '/..')
export const remoteBaseName = (value: string) => normalizeRemotePath(value).split('/').pop() || '/'
export function isRemoteWithin(root: string, target: string): boolean {
  const base = normalizeRemotePath(root), path = normalizeRemotePath(target)
  return base === '/' || path === base || path.startsWith(base + '/')
}

export function validateSshForward(value: unknown): SshForward {
  const input = value as Partial<SshForward> | null
  if (!input || typeof input !== 'object' || !['local', 'remote', 'dynamic'].includes(input.type as string)) throw new Error('Invalid port forward')
  const dynamic = input.type === 'dynamic'
  return {
    id: sshId(input.id, 'port forward'), type: input.type as SshForwardType, bindPort: sshPort(input.bindPort, 'port forward'),
    targetHost: dynamic ? '' : sshAddress(input.targetHost || '127.0.0.1', 'forward target'), targetPort: dynamic ? 0 : sshPort(input.targetPort, 'forward target'),
    label: line(input.label, 'forward label', 80), auto: input.auto === true,
  }
}
/** Validates a complete host record from the renderer or disk. `id` and times are set by the store. */
export function validateSshHost(value: unknown): SshHost {
  const input = value as Partial<SshHost> | null
  if (!input || typeof input !== 'object') throw new Error('Invalid SSH host')
  const host = sshAddress(input.host)
  const auth = input.auth ?? 'auto'
  if (!['auto', 'agent', 'key', 'password'].includes(auth)) throw new Error('Invalid SSH sign-in method')
  const keyPath = line(input.keyPath, 'key file', 4096)
  if (auth === 'key' && !keyPath) throw new Error('请选择私钥文件。 / Choose a private key file.')
  const keepAlive = input.keepAlive ?? 30
  if (!Number.isInteger(keepAlive) || keepAlive < 0 || keepAlive > 3600) throw new Error('Invalid keep-alive interval')
  const directory = line(input.directory, 'start folder', 4096)
  if (directory && !directory.startsWith('/') && !/^~(\/|$)/.test(directory)) throw new Error('起始目录应以 / 或 ~ 开头。 / The start folder begins with / or ~.')
  const color = line(input.color, 'host color', 20)
  if (color && !/^#[0-9a-fA-F]{6}$/.test(color)) throw new Error('Invalid host color')
  const forwards = input.forwards ?? []
  if (!Array.isArray(forwards) || forwards.length > MAX_SSH_FORWARDS) throw new Error('Invalid port forwards')
  // Windows accounts may contain spaces or a domain (`user@domain`); the name is only sent as protocol text.
  const user = line(input.user, 'user name', 128)
  const proxy = input.proxy
  if (proxy !== undefined && (!proxy || typeof proxy !== 'object' || !['socks5', 'http'].includes(proxy.type))) throw new Error('Invalid SSH proxy')
  const time = (stamp: unknown) => typeof stamp === 'number' && Number.isFinite(stamp) && stamp >= 0 ? stamp : 0
  return {
    id: sshId(input.id), name: line(input.name, 'host name', 80) || (user ? user + '@' : '') + host,
    host, port: sshPort(input.port ?? 22), user, auth, keyPath,
    jumpId: input.jumpId ? sshId(input.jumpId, 'jump host') : '',
    ...(proxy ? { proxy: { type: proxy.type, host: sshAddress(proxy.host, 'proxy address'), port: sshPort(proxy.port, 'proxy port') } } : {}),
    group: line(input.group, 'host group', 60), color, directory,
    startup: line(input.startup, 'startup command', 2000), keepAlive,
    forwards: forwards.map(validateSshForward), createdAt: time(input.createdAt), lastUsedAt: time(input.lastUsedAt),
  }
}
/** Jump hosts in connection order, outermost first; the host itself is not included. */
export function jumpChain(host: SshHost, hosts: readonly SshHost[]): SshHost[] {
  const chain: SshHost[] = []
  const seen = new Set([host.id])
  for (let id = host.jumpId; id;) {
    if (seen.has(id)) throw new Error('跳板机设置形成了循环。 / These jump hosts form a loop.')
    const next = hosts.find(item => item.id === id)
    if (!next) throw new Error('跳板机已被删除，请重新选择。 / The jump host was deleted; choose another.')
    seen.add(id)
    chain.unshift(next)
    if (chain.length > 8) throw new Error('At most 8 jump hosts can be chained')
    id = next.jumpId
  }
  return chain
}

/** `user@host:port`, `ssh://user@host:port/`, or `ssh -p 2222 user@host`. Undefined when it is not an SSH address. */
export function parseSshAddress(text: string): Pick<SshHost, 'host' | 'port' | 'user'> | undefined {
  const url = /^ssh:\/\//i.test(text.trim())
  let value = text.trim().replace(/^ssh:\/\//i, '').replace(/\/$/, '')
  let port = 22
  if (/^ssh\s/i.test(value)) {
    const words = value.split(/\s+/).slice(1)
    let user = ''
    let target = ''
    for (let index = 0; index < words.length; index++) {
      if (words[index] === '-p') port = Number(words[++index])
      else if (words[index] === '-l') user = words[++index] || ''
      else if (words[index].startsWith('-') || target) return undefined
      else target = words[index]
    }
    value = user && !target.includes('@') ? user + '@' + target : target
  }
  const match = /^(?:([^\s:]+)@)?(\[[0-9a-fA-F:.]+\]|[^\s@:/]+)(?::(\d{1,5}))?$/.exec(value)
  if (!match) return undefined
  // Only the URL form writes characters such as @ in a user name as %40.
  try { return { host: sshAddress(match[2]), port: sshPort(match[3] ? Number(match[3]) : port), user: url ? decodeURIComponent(match[1] || '') : match[1] || '' } }
  catch { return undefined }
}
/** Unpinned folders kept per server; the least used and oldest go first. Pinned folders are kept up to the same number. */
export const MAX_REMOTE_FOLDERS = 30
const HOUR = 3600_000, DAY = 24 * HOUR, WEEK = 7 * DAY
/** Uses weighted by age, as zoxide does: this hour counts four times, today twice, this week once, older a quarter. */
export function remoteFolderScore(folder: RemoteFolder, now = Date.now()): number {
  const age = now - folder.lastUsedAt
  return folder.uses * (age < HOUR ? 4 : age < DAY ? 2 : age < WEEK ? 1 : 0.25)
}
/** Pinned first, then by score, then the most recent. */
export function rankRemoteFolders(folders: readonly RemoteFolder[], now = Date.now()): RemoteFolder[] {
  return [...folders].sort((a, b) => Number(b.pinned) - Number(a.pinned) || remoteFolderScore(b, now) - remoteFolderScore(a, now) || b.lastUsedAt - a.lastUsedAt || a.path.localeCompare(b.path))
}
/** `~/projects/site` for a folder in the server's home, else the absolute path. */
export function remoteFolderLabel(path: string, home: string): string {
  return !home || home === '/' ? path : path === home ? '~' : path.startsWith(home + '/') ? '~' + path.slice(home.length) : path
}
const EMPTY_SET: RemoteFolderSet = { home: '', folders: [] }
const keep = (folders: RemoteFolder[], now: number): RemoteFolder[] => {
  const ranked = rankRemoteFolders(folders, now)
  return [...ranked.filter(folder => folder.pinned).slice(0, MAX_REMOTE_FOLDERS), ...ranked.filter(folder => !folder.pinned).slice(0, MAX_REMOTE_FOLDERS)]
}
/** A terminal opened or moved to `path`. The root and the home folder are not worth remembering. */
export function visitRemoteFolder(set: RemoteFolderSet | undefined, value: string, now = Date.now()): RemoteFolderSet {
  const current = set ?? EMPTY_SET, path = normalizeRemotePath(value)
  if (path === '/' || path === current.home) return current
  const existing = current.folders.find(folder => folder.path === path)
  const folders = existing ? current.folders.map(folder => folder === existing ? { ...folder, uses: Math.min(folder.uses + 1, 100000), lastUsedAt: now } : folder)
    : [...current.folders, { path, uses: 1, lastUsedAt: now, pinned: false }]
  return { ...current, folders: keep(folders, now) }
}
export function pinRemoteFolder(set: RemoteFolderSet | undefined, value: string, pinned: boolean, now = Date.now()): RemoteFolderSet {
  const current = set ?? EMPTY_SET, path = normalizeRemotePath(value)
  const existing = current.folders.find(folder => folder.path === path)
  if (!existing && !pinned) return current
  const folders = existing ? current.folders.map(folder => folder === existing ? { ...folder, pinned } : folder) : [...current.folders, { path, uses: 0, lastUsedAt: now, pinned: true }]
  return { ...current, folders: keep(folders, now) }
}
export function forgetRemoteFolder(set: RemoteFolderSet | undefined, value: string): RemoteFolderSet {
  const current = set ?? EMPTY_SET, path = normalizeRemotePath(value)
  return { ...current, folders: current.folders.filter(folder => folder.path !== path) }
}
/** The server's home folder as its shell reported it; it leaves the list. */
export function remoteHome(set: RemoteFolderSet | undefined, value: string): RemoteFolderSet {
  const current = set ?? EMPTY_SET, home = normalizeRemotePath(value)
  return home === current.home ? current : { home, folders: current.folders.filter(folder => folder.pinned || folder.path !== home) }
}
/** Saved folders as read from disk: anything malformed is left out. */
export function readRemoteFolders(value: unknown): RemoteFolderIndex {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const index: RemoteFolderIndex = {}
  for (const [id, raw] of Object.entries(value as Record<string, unknown>).slice(0, MAX_SSH_HOSTS)) {
    if (!uuid.test(id) || !raw || typeof raw !== 'object') continue
    const item = raw as { home?: unknown; folders?: unknown }
    const home = typeof item.home === 'string' && item.home.startsWith('/') && item.home.length <= 4096 ? normalizeRemotePath(item.home) : ''
    const folders = (Array.isArray(item.folders) ? item.folders : []).flatMap((entry: Partial<RemoteFolder> | null): RemoteFolder[] => {
      if (!entry || typeof entry.path !== 'string' || !entry.path.startsWith('/') || entry.path.length > 4096 || /[\u0000-\u001f]/.test(entry.path)) return []
      const uses = Number.isFinite(entry.uses) && entry.uses! >= 0 ? Math.min(Math.floor(entry.uses!), 100000) : 0
      return [{ path: normalizeRemotePath(entry.path), uses, lastUsedAt: Number.isFinite(entry.lastUsedAt) && entry.lastUsedAt! >= 0 ? entry.lastUsedAt! : 0, pinned: entry.pinned === true }]
    })
    const unique = folders.filter((folder, at) => folders.findIndex(other => other.path === folder.path) === at)
    index[id] = { home, folders: keep(unique, Date.now()) }
  }
  return index
}
export const sshLabel = (host: Pick<SshHost, 'host' | 'port' | 'user'>) => (host.user ? host.user + '@' : '') + (host.host.includes(':') ? '[' + host.host + ']' : host.host) + (host.port === 22 ? '' : ':' + host.port)
