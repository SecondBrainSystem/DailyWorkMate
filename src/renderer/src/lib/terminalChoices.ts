import type { ShellKind, TerminalSession, TerminalShell } from '@shared/terminal'
import type { SshHostView } from '@shared/ssh'

const NAMES: Record<ShellKind, string> = { powershell: 'PowerShell', cmd: 'CMD', wsl: 'WSL', opencode: 'OpenCode', shell: 'Shell', ssh: 'SSH' }
const BADGES: Record<ShellKind, string> = { powershell: 'PS', cmd: 'CMD', wsl: 'WSL', opencode: 'OC', shell: 'SH', ssh: 'SSH' }

/** Something a new terminal can run: a shell on this computer, or a saved server. */
export interface TerminalChoice { value: string; kind: ShellKind; profile?: string; name: string; available: boolean; reason: string }
/** The name of a kind of terminal, for one without a better name. */
export const kindName = (kind: ShellKind): string => NAMES[kind]
const choiceValue = (kind: ShellKind, profile?: string) => profile ? kind + ':' + profile : kind
export const shellChoice = (shell: TerminalShell): TerminalChoice => ({
  value: choiceValue(shell.kind, shell.profile), kind: shell.kind, ...(shell.profile ? { profile: shell.profile } : {}),
  name: shell.kind === 'wsl' && shell.profile ? 'WSL · ' + (shell.label || shell.profile) : shell.label || NAMES[shell.kind], available: shell.available, reason: shell.reason,
})
export const hostChoice = (host: SshHostView): TerminalChoice => ({ value: choiceValue('ssh', host.id), kind: 'ssh', profile: host.id, name: host.name, available: true, reason: '' })

/** Two to five letters on the tab: `git-bash`, `zsh` and others are named after their program. */
export function kindBadge(session: Pick<TerminalSession, 'kind' | 'profile'>): string {
  if (session.kind !== 'shell' || !session.profile) return BADGES[session.kind]
  const program = session.profile.split(/[\\/]/).pop()!.replace(/\.exe$/i, '')
  return /^powershell$/i.test(program) ? 'PS' : program.slice(0, 5).toUpperCase()
}
/** The shell entry a session was opened from; a server needs none. */
export const shellOf = (session: Pick<TerminalSession, 'kind' | 'profile'>, shells: readonly TerminalShell[]): TerminalShell | undefined =>
  shells.find(shell => shell.kind === session.kind && shell.profile === session.profile) || shells.find(shell => shell.kind === session.kind)
