import type { SshPromptReply } from '../../shared/ssh.ts'
import type { SshManager } from './manager.ts'

/** What the main process may ask the terminal host to do over SSH. Arguments are checked by the manager. */
const operations = {
  status: ssh => ssh.status(),
  prompts: ssh => ssh.prompts(),
  reply: (ssh, id, reply) => ssh.reply(String(id), reply as SshPromptReply),
  connect: (ssh, id) => ssh.connect(id),
  disconnect: (ssh, id) => ssh.disconnect(id),
  list: (ssh, id, target) => ssh.list(id, target),
  describePath: (ssh, id, target) => ssh.describePath(id, target),
  readText: (ssh, id, target) => ssh.readText(id, target),
  writeText: (ssh, id, target, content, revision) => ssh.writeText(id, target, content, revision),
  makeDirectory: (ssh, id, target, parents) => ssh.makeDirectory(id, target, parents === true),
  renamePath: (ssh, id, from, to) => ssh.renamePath(id, from, to),
  removePath: (ssh, id, target) => ssh.removePath(id, target),
  changeMode: (ssh, id, target, mode) => ssh.changeMode(id, target, mode),
  upload: (ssh, id, paths, directory, overwrite) => ssh.upload(id, paths, directory, overwrite),
  download: (ssh, id, paths, directory) => ssh.download(id, paths, directory),
  cancelTransfer: (ssh, id) => ssh.cancelTransfer(String(id)),
  clearTransfers: ssh => ssh.clearTransfers(),
  startForward: (ssh, id, forward) => ssh.startForward(id, forward),
  stopForward: (ssh, id, forward) => ssh.stopForward(id, forward),
  stats: (ssh, id) => ssh.stats(id),
  exec: (ssh, id, input) => ssh.exec(id, input as Parameters<SshManager['exec']>[1]),
  cancelCommand: (ssh, id) => ssh.cancelCommand(String(id)),
} satisfies Record<string, (ssh: SshManager, ...args: unknown[]) => unknown>
export type SshOperation = keyof typeof operations

export async function sshOperation(ssh: SshManager, name: unknown, args: unknown): Promise<unknown> {
  if (typeof name !== 'string' || !Object.hasOwn(operations, name) || !Array.isArray(args)) throw new Error('Unknown SSH operation')
  return (await (operations[name as SshOperation] as (ssh: SshManager, ...args: unknown[]) => unknown)(ssh, ...args)) ?? null
}
