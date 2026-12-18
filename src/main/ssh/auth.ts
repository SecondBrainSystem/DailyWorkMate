import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
// ssh2 is a CommonJS package: only its default import works both in the bundle and in plain Node.
import ssh2, { type AnyAuthMethod, type ParsedKey, type Prompt } from 'ssh2'
import type { SshHost, SshPrompt, SshPromptReply } from '../../shared/ssh.ts'

/** Everything the connection layer needs to know to show a question; the manager adds who is asking. */
export type SshQuestion = Pick<SshPrompt, 'kind' | 'attempt'> & Partial<SshPrompt>
export type SshAsk = (question: SshQuestion) => Promise<SshPromptReply>
const MAX_ATTEMPTS = 3
const KEY_FILE_LIMIT = 64 * 1024
export class SshCancelled extends Error { constructor() { super('已取消连接。 / The connection was cancelled.') } }

/** The running OpenSSH agent, if any: the Windows service's pipe or SSH_AUTH_SOCK. */
export function agentAddress(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, exists: (file: string) => boolean = existsSync): string | undefined {
  const configured = env.SSH_AUTH_SOCK
  if (configured && (platform === 'win32' ? configured.startsWith('\\\\.\\pipe\\') : exists(configured))) return configured
  const pipe = '\\\\.\\pipe\\openssh-ssh-agent'
  return platform === 'win32' && exists(pipe) ? pipe : undefined
}
export const defaultIdentities = (home = os.homedir()) => ['id_ed25519', 'id_ecdsa', 'id_rsa'].map(name => path.join(home, '.ssh', name))
export const expandHome = (file: string, home = os.homedir()) => /^~(?=$|[\\/])/.test(file) ? path.join(home, file.slice(1)) : file

const parseKey = (text: Buffer, passphrase?: string): ParsedKey | Error => {
  const parsed = ssh2.utils.parseKey(text, passphrase) as ParsedKey | ParsedKey[] | Error
  return Array.isArray(parsed) ? parsed[0] : parsed
}
/** Undefined when the user skips the key. A key file the user chose must work; a default one may be missing. */
async function loadKey(file: string, required: boolean, ask: SshAsk): Promise<ParsedKey | undefined> {
  let text: Buffer
  try { text = await readFile(file) }
  catch (error) {
    if (!required) return undefined
    throw new Error('无法读取私钥文件。 / Cannot read the private key ' + file + ': ' + (error instanceof Error ? error.message : String(error)))
  }
  if (text.length > KEY_FILE_LIMIT) { if (required) throw new Error('这不是私钥文件。 / This is not a private key: ' + file); return undefined }
  let key = parseKey(text)
  const encrypted = key instanceof Error && /encrypted|passphrase/i.test(key.message)
  for (let attempt = 1; encrypted && key instanceof Error; attempt++) {
    if (attempt > MAX_ATTEMPTS) throw new Error('私钥密码不正确。 / Wrong passphrase for ' + file)
    const reply = await ask({ kind: 'passphrase', attempt, keyPath: file, canRemember: required, fields: [{ label: '', echo: false }] })
    if (!reply.accept) { if (required) throw new SshCancelled(); return undefined }
    key = parseKey(text, reply.answers?.[0] || '')
  }
  if (key instanceof Error || !key.isPrivateKey()) {
    if (!required) return undefined
    if (text.includes('PuTTY-User-Key-File-3')) throw new Error('暂不支持 PPK v3 私钥，请用 PuTTYgen 导出为 OpenSSH 格式。 / PPK v3 keys are not supported; export the key in OpenSSH format with PuTTYgen.')
    throw new Error('无法识别私钥文件。 / Unsupported private key ' + file + (key instanceof Error ? ': ' + key.message : ''))
  }
  return key
}

/**
 * The order OpenSSH uses: what the server accepts without a login, the agent, key files, then typed answers.
 * Each `yield` is one attempt; it resumes with what the server still accepts.
 */
async function* attempts(host: SshHost, username: string, ask: SshAsk, options: { agent?: string; identities: string[] }): AsyncGenerator<AnyAuthMethod, void, { left: string[]; partial: boolean }> {
  let state = yield { type: 'none', username }
  const allows = (method: string) => state.left.includes(method)
  const keys = host.auth === 'auto' || host.auth === 'key' || host.auth === 'agent'
  let partial = false
  if (keys && host.auth !== 'key' && options.agent && allows('publickey')) {
    state = yield { type: 'agent', username, agent: options.agent }
    partial ||= state.partial
  }
  if (host.auth === 'agent' && !options.agent) throw new Error('没有找到 SSH 代理（ssh-agent）。请启动 OpenSSH Authentication Agent 服务。 / No SSH agent is running.')
  if (host.auth === 'auto' || host.auth === 'key') {
    const chosen = host.keyPath ? [expandHome(host.keyPath)] : options.identities
    for (const file of chosen) {
      if (partial || !allows('publickey')) break
      const key = await loadKey(file, !!host.keyPath, ask)
      if (!key) continue
      state = yield { type: 'publickey', username, key: key as unknown as string }
      partial ||= state.partial
    }
  }
  // A server may ask for a code or password on top of an accepted key.
  if (host.auth !== 'auto' && host.auth !== 'password' && !partial) return
  let silent = false
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (allows('keyboard-interactive') && !silent) {
      let asked = false
      let cancelled: Error | undefined
      state = yield { type: 'keyboard-interactive', username, prompt: (name: string, instructions: string, _language: string, prompts: Prompt[], finish: (answers: string[]) => void) => {
        if (!prompts.length) { finish([]); return }
        asked = true
        // A lone hidden "Password:" question is the account password, which can be remembered.
        const password = prompts.length === 1 && !prompts[0].echo && /password|passwort|mot de passe|密码|口令/i.test(prompts[0].prompt)
        void ask({ kind: password ? 'password' : 'interactive', attempt, title: name, instructions, canRemember: password,
          fields: prompts.map(prompt => ({ label: prompt.prompt, echo: prompt.echo !== false })) })
          .then(reply => { if (!reply.accept) throw new SshCancelled(); finish(prompts.map((_prompt, index) => reply.answers?.[index] || '')) })
          .catch(error => { cancelled = error instanceof Error ? error : new SshCancelled(); finish(prompts.map(() => '')) })
      } } as AnyAuthMethod
      if (cancelled) throw cancelled
      // Some servers list the method but never ask anything; go on with the plain password.
      if (!asked) { silent = true; attempt-- }
    } else if (allows('password')) {
      const reply = await ask({ kind: 'password', attempt, canRemember: true, fields: [{ label: '', echo: false }] })
      if (!reply.accept) throw new SshCancelled()
      state = yield { type: 'password', username, password: reply.answers?.[0] || '' }
    } else return
  }
}

/** An ssh2 `authHandler`; `failure` explains why it gave up. */
export function authHandler(host: SshHost, username: string, ask: SshAsk, options: { agent?: string; identities?: string[] } = {}) {
  const generator = attempts(host, username, ask, { agent: options.agent, identities: options.identities ?? defaultIdentities() })
  const result: { failure?: Error; methods: string[] } = { methods: [] }
  const handler = (left: string[] | null | undefined, partial: boolean | null, next: (method: AnyAuthMethod | false) => void) => {
    if (left) result.methods = left
    void generator.next({ left: left || [], partial: partial === true })
      .then(step => next(step.done ? false : step.value), error => { result.failure = error instanceof Error ? error : new Error(String(error)); next(false) })
    return undefined
  }
  return { handler, result }
}
