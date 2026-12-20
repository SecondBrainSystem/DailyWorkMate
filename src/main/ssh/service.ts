import path from 'node:path'
import { boundedText } from '../../shared/companion.ts'
import { sshId, type SshEvent, type SshHost, type SshHostInput, type SshHostView, type SshImportCandidate, type SshPrompt, type SshPromptReply, type SshStatus, type SshTransfer } from '../../shared/ssh.ts'
import type { RemoteFolderStore } from './folders.ts'
import type { SshOperation } from './operations.ts'
import type { SecretKind, SshHostStore } from './store.ts'

export interface SshServiceOptions {
  store: SshHostStore
  /** Folders the terminals used on each server. */
  folders?: RemoteFolderStore
  /** Runs an operation in the terminal host, where the connections are. */
  run: <T>(operation: SshOperation, args?: unknown[], timeout?: number) => Promise<T>
  /** Sends changed hosts to a running terminal host. */
  synchronize: () => Promise<void>
  connected: () => boolean
  emit: (event: SshEvent) => void
}
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const secretKind = (prompt: SshPrompt): SecretKind | undefined => prompt.canRemember && (prompt.kind === 'password' || prompt.kind === 'passphrase') ? prompt.kind : undefined

/** Saved servers in the main process: passwords are added here, so the terminal host and the page never store them. */
export class SshService {
  private readonly options: SshServiceOptions
  /** Questions being answered from the password store; the page is not asked. */
  private automatic = new Set<string>()
  private asked = new Map<string, SshPrompt>()
  /** Typed answers to keep once the sign-in has worked. */
  private remembered = new Map<string, Array<{ kind: SecretKind; value: string }>>()
  constructor(options: SshServiceOptions) { this.options = options }

  /** For the terminal host: hosts without anything that changes while they are only used. */
  async contextHosts(): Promise<SshHost[]> { return (await this.options.store.list()).map(host => ({ ...host, lastUsedAt: 0 })) }
  hosts() { return this.options.store.view() }
  private async hostsChanged() {
    const hosts = await this.hosts()
    this.options.emit({ type: 'hosts', hosts })
    return hosts
  }
  async saveHost(input: SshHostInput): Promise<SshHostView> {
    const saved = await this.options.store.save(input)
    await this.options.synchronize()
    await this.hostsChanged()
    return saved
  }
  async removeHost(id: unknown) {
    await this.options.store.remove(id)
    await this.options.folders?.removeHost(id).catch(error => console.warn('[SSH] Remembered folders:', message(error)))
    await this.options.synchronize(); await this.hostsChanged()
  }
  /** A terminal on a saved server opened in or moved to a folder; remembering it must never disturb the terminal. */
  async terminalFolder(hostId: unknown, directory: unknown, previous?: unknown) {
    const folders = this.options.folders
    if (!folders || typeof directory !== 'string') return
    try {
      const host = (await this.options.store.list()).find(item => item.id === hostId)
      if (!host) return
      if (previous === undefined) { if (directory.startsWith('/')) await folders.visit(host.id, directory) }
      else await folders.moved(host.id, directory, typeof previous === 'string' ? previous : '', host.directory)
    } catch (error) { console.warn('[SSH] Remembered folders:', message(error)) }
  }
  async importHosts(inputs: unknown): Promise<Array<{ name: string; jump: string }>> {
    if (!Array.isArray(inputs) || !inputs.length || inputs.length > 500) throw new Error('Choose servers to import')
    try { return await this.options.store.importHosts(inputs as SshImportCandidate[]) }
    finally { await this.options.synchronize(); await this.hostsChanged() }
  }
  async setSecret(id: unknown, kind: SecretKind, value: unknown): Promise<SshHostView> {
    const view = await this.options.store.setSecret(id, kind, value === null ? null : boundedText(value, 'secret', 4096, true))
    await this.hostsChanged()
    return view
  }
  /** Keeps "recently used" order; failing to save it must not stop the connection. */
  async used(id: unknown) {
    try { await this.options.store.used(id); await this.hostsChanged() } catch (error) { console.warn('[SSH] Recent hosts:', message(error)) }
  }

  async status(): Promise<SshStatus> { return this.options.connected() ? this.options.run<SshStatus>('status') : { connections: [], transfers: [] } }
  async prompts(): Promise<SshPrompt[]> {
    if (!this.options.connected()) return []
    const prompts = await this.options.run<SshPrompt[]>('prompts')
    for (const prompt of prompts) this.asked.set(prompt.id, prompt)
    return prompts.filter(prompt => !this.automatic.has(prompt.id))
  }
  async reply(promptId: unknown, reply: SshPromptReply) {
    const id = sshId(promptId, 'SSH question'), prompt = this.asked.get(id), kind = prompt && secretKind(prompt)
    if (prompt && kind && reply?.accept && reply.remember && reply.answers?.[0] && this.options.store.canStoreSecrets()) {
      const others = (this.remembered.get(prompt.hostId) || []).filter(item => item.kind !== kind)
      this.remembered.set(prompt.hostId, [...others, { kind, value: reply.answers[0] }])
    } else if (prompt && kind) this.remembered.set(prompt.hostId, (this.remembered.get(prompt.hostId) || []).filter(item => item.kind !== kind))
    await this.options.run('reply', [id, { accept: reply?.accept, answers: reply?.answers }])
  }

  /** Events from the terminal host on their way to the page. */
  hostEvent(event: SshEvent) {
    if (event.type === 'prompt') { void this.question(event.prompt); return }
    if (event.type === 'prompt-closed') {
      this.asked.delete(event.id)
      if (this.automatic.delete(event.id)) return
    }
    if (event.type === 'status') this.keepSecrets(event.status)
    this.options.emit(event)
  }
  private async question(prompt: SshPrompt) {
    const kind = secretKind(prompt)
    // A saved password is tried once; if the server refuses it, the user is asked.
    if (kind && prompt.attempt === 1) {
      this.automatic.add(prompt.id)
      try {
        const secret = await this.options.store.secret(prompt.hostId, kind)
        if (secret !== undefined) { await this.options.run('reply', [prompt.id, { accept: true, answers: [secret] }]); return }
      } catch (error) { console.warn('[SSH] Saved password:', message(error)) }
      // Closed while the store was read: there is nothing left to ask.
      if (!this.automatic.delete(prompt.id)) return
    }
    this.asked.set(prompt.id, prompt)
    this.options.emit({ type: 'prompt', prompt })
  }
  private keepSecrets(status: SshStatus) {
    for (const [hostId, secrets] of this.remembered) {
      const connection = status.connections.find(item => item.hostId === hostId)
      if (connection?.status === 'connecting') continue
      this.remembered.delete(hostId)
      // Gone from the list: the sign-in failed or was cancelled.
      if (!connection) continue
      void (async () => { for (const secret of secrets) await this.options.store.setSecret(hostId, secret.kind, secret.value); if (secrets.length) await this.hostsChanged() })()
        .catch(error => console.warn('[SSH] The password was not saved:', message(error)))
    }
  }
  /** The local folder of a finished download. */
  async transferFolder(id: unknown): Promise<string> {
    const transfer = (await this.status()).transfers.find((item: SshTransfer) => item.id === id)
    if (transfer?.direction !== 'download' || !path.isAbsolute(transfer.target)) throw new Error('This download is no longer listed')
    return transfer.target
  }
}
