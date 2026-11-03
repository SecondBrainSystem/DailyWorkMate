/**
 * Commands that always need the user's confirmation, even when automatic sending is allowed.
 * Based on the default `chat.tools.terminal.autoApprove` deny rules of VS Code
 * (src/vs/workbench/contrib/terminalContrib/chatAgentTools/common/terminalChatAgentToolsConfiguration.ts, MIT,
 * Copyright (c) Microsoft Corporation), extended with Windows, git and package publishing commands.
 */
import type { BrainRisk, TerminalInfo } from '../../shared/terminalBrain'

const DANGEROUS: Array<[RegExp, string]> = [
  [/(?:^|[\s;&|(])(?:sudo\s+)?rm\b/i, 'rm'],
  [/(?:^|[\s;&|(])(?:eval|xargs)\b/i, 'eval / xargs'],
  [/(?:^|[\s;&|(])find\b[^\n]*\s-(?:delete|exec|execdir|ok|okdir)\b/i, 'find -delete / -exec'],
  [/(?:^|[\s;&|(])rmdir\b/i, 'rmdir'],
  [/(?:^|[\s;&|(])(?:Remove-Item|ri|rd|del|erase)\b/i, 'Remove-Item / del / rd'],
  [/(?:^|[\s;&|(])(?:format|diskpart|mkfs(?:\.\w+)?|dd)\b/i, 'disk formatting'],
  [/(?:^|[\s;&|(])reg(?:\.exe)?\s+(?:delete|add|import)\b/i, 'registry change'],
  [/(?:^|[\s;&|(])(?:Remove-ItemProperty|Set-ItemProperty|New-ItemProperty)\b.*HK(?:LM|CU)/i, 'registry change'],
  [/(?:^|[\s;&|(])(?:taskkill|Stop-Process|kill|pkill|killall|spps)\b/i, 'stopping processes'],
  [/(?:^|[\s;&|(])(?:shutdown|Restart-Computer|Stop-Computer|reboot|halt|poweroff)\b/i, 'shutdown / restart'],
  [/(?:^|[\s;&|(])(?:Set-ExecutionPolicy|bcdedit|vssadmin|wevtutil\s+cl|cipher\s+\/w)\b/i, 'system configuration'],
  [/(?:^|[\s;&|(])(?:icacls|takeown|chmod|chown|attrib|Set-Acl)\b/i, 'permission change'],
  [/\b(?:Invoke-Expression|iex)\b/i, 'Invoke-Expression'],
  [/\b(?:curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^\n]*\|\s*(?:iex|sh|bash|zsh|pwsh|powershell|python\d?|node)\b/i, 'download and run'],
  [/(?:^|[\s;&|(])(?:curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod|scp|sftp|ftp|nc|ncat)\b/i, 'network transfer'],
  [/\bgit\s+push\b[^\n]*(?:--force\b|-f\b|--force-with-lease\b|--delete\b|\s:\S)/i, 'git push --force / delete'],
  [/\bgit\s+(?:reset\s+--hard|clean\s+-[a-z]*[fdx]|checkout\s+--\s|restore\s+(?:--source|--staged\s+--worktree|\.)|branch\s+-D|stash\s+(?:drop|clear)|filter-branch|rebase)\b/i, 'git history / work tree reset'],
  [/\b(?:npm|pnpm|yarn|cargo|twine|gem|dotnet\s+nuget)\s+(?:publish|push|upload|unpublish)\b/i, 'package publishing'],
  [/\b(?:docker|podman)\s+(?:system\s+prune|volume\s+rm|rm\s+-f|rmi)\b/i, 'container removal'],
  [/(?:^|[\s;&|(])(?:Format-Volume|Clear-Disk|Initialize-Disk|Remove-Partition)\b/i, 'disk formatting'],
  [/>\s*(?:\/dev\/sd[a-z]|\\\\\.\\PhysicalDrive)/i, 'raw disk write'],
]

/** Names of the dangerous patterns the text matches (deduplicated). */
export function dangerousCommand(text: string): string[] {
  return [...new Set(DANGEROUS.filter(([pattern]) => pattern.test(text)).map(([, reason]) => reason))]
}

export interface RiskInput { kind: 'text' | 'keys'; text: string; target: TerminalInfo; now: number }
/** Why sending this needs the user's attention; empty when it may be sent under the grant's mode. */
export function assessRisk({ kind, text, target, now }: RiskInput): { risks: BrainRisk[]; reasons: string[] } {
  const risks: BrainRisk[] = []
  const shellCommand = target.program === 'shell' && kind === 'text'
  const reasons = shellCommand || target.program === 'interactive' ? dangerousCommand(text) : []
  // A coding agent turns instructions into commands itself and confirms risky ones; dangerous wording there is
  // reported but does not need a second confirmation, unless the agent is asking for permission right now.
  if (reasons.length) risks.push('dangerous')
  if (target.waitingFor === 'approval' || target.waitingFor === 'question') risks.push('agent-approval')
  if (target.waitingFor === 'password') risks.push('password')
  if (target.program === 'shell' && !target.atPrompt && target.activity === 'working') risks.push('command-running')
  if (target.lastUserInputAt && now - target.lastUserInputAt < 3000) risks.push('user-typing')
  return { risks, reasons }
}
