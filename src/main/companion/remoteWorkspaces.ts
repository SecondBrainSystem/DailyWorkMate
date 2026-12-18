import path from 'node:path'
import { boundedText, type RemoteWorkspace, type WorkspaceEntry } from '../../shared/companion.ts'
import type { RemoteListing, RemoteTextFile } from '../../shared/ssh.ts'
import type { SshRun } from '../agents/workspaceTools.ts'

const inside = (root: string, target: string) => target === root || target.startsWith(root.replace(/\/$/, '') + '/')

/** Where a path of a remote workspace really is. Links are followed on the server, so none leads out of the folder. */
async function resolve(workspace: RemoteWorkspace, relativePath: string, ssh: SshRun): Promise<string> {
  const relative = boundedText(relativePath, 'relative path', 4096)
  const target = path.posix.resolve(workspace.path, relative)
  if (relative.startsWith('/') || !inside(workspace.path, target)) throw new Error('Path must stay inside the authorized folder')
  const found = await ssh<{ path: string }>('describePath', [workspace.hostId, target])
  if (!inside(workspace.path, found.path)) throw new Error('This link points outside the authorized folder')
  return found.path
}
export async function listRemoteWorkspace(workspace: RemoteWorkspace, relativePath: string, ssh: SshRun): Promise<WorkspaceEntry[]> {
  const { entries } = await ssh<RemoteListing>('list', [workspace.hostId, await resolve(workspace, relativePath, ssh)])
  return entries.filter(entry => entry.type === 'directory' || entry.type === 'file')
    .sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name))
    .slice(0, 500).map(entry => ({ name: entry.name, relativePath: path.posix.join(relativePath, entry.name), directory: entry.type === 'directory' }))
}
export async function readRemoteWorkspace(workspace: RemoteWorkspace, relativePath: string, ssh: SshRun): Promise<string> {
  const { content, size } = await ssh<RemoteTextFile>('readText', [workspace.hostId, await resolve(workspace, relativePath, ssh)])
  if (size > 512 * 1024) throw new Error('Choose a text file smaller than 512 KiB')
  return content
}
