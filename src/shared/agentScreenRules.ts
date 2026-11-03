/*!
 * "Waiting for the user" screen rules adapted from agent-of-empires
 * src/tmux/detect/manifests/{claude,codex,opencode,shared}.toml
 * https://github.com/agent-of-empires/agent-of-empires
 *
 * MIT License. Copyright (c) 2026 Nathan Brake.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
 * documentation files (the "Software"), to deal in the Software without restriction, including without limitation
 * the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and
 * to permit persons to whom the Software is furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in all copies or substantial portions
 * of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED.
 *
 * Changed: only the waiting rules, kept as data and evaluated on the bottom of the rendered screen;
 * a password rule was added. Running/idle detection stays in terminalActivity.
 */
export type ScreenProgram = 'shell' | 'codex' | 'claude' | 'opencode' | 'interactive'
export type WaitingFor = 'approval' | 'question' | 'password'
interface ScreenRule { id: string; waiting: WaitingFor; programs: ScreenProgram[]; containsAny?: string[]; containsAll?: string[]; lineRegex?: RegExp[] }

const AGENTS: ScreenProgram[] = ['codex', 'claude', 'opencode']
// U+276F ❯ (Claude, OpenCode) and U+203A › (Codex) mark the highlighted menu entry.
const RULES: ScreenRule[] = [
  { id: 'claude_approval', waiting: 'approval', programs: ['claude'], containsAny: ['do you want to', 'would you like to proceed'], lineRegex: [/^\s*❯\s*[1-9]\./] },
  { id: 'claude_question', waiting: 'question', programs: ['claude'], lineRegex: [/^\s*enter to select.*to navigate/i, /^\s*[❯>]?\s*[1-9]\./] },
  { id: 'claude_folder_trust', waiting: 'approval', programs: ['claude'], containsAll: ['is this a project you created or one you trust', 'yes, i trust this folder'] },
  { id: 'codex_choice', waiting: 'approval', programs: ['codex'], lineRegex: [/^\s*[❯›]\s*[1-9]\.\s*\S/] },
  { id: 'codex_plan_question', waiting: 'question', programs: ['codex'], containsAny: ['enter to submit answer'] },
  { id: 'opencode_permission', waiting: 'approval', programs: ['opencode'], lineRegex: [/allow once\s+allow always/i] },
  { id: 'opencode_choice', waiting: 'question', programs: ['opencode'], lineRegex: [/❯(?:\s*|.* )[123]\./] },
  { id: 'agent_yes_no', waiting: 'approval', programs: AGENTS, containsAny: ['(y/n)', '[y/n]', 'proceed?'] },
]
const PASSWORD = /(?:password|passphrase|passcode|one-time code|verification code|otp|pin|密码|验证码)[^\n]{0,40}[:：]\s*$/i
const INTERRUPT = /\b(?:esc|escape|ctrl\+c)\b[\s·•:]{0,3}(?:to\s+)?interrupt\b/i

/**
 * What the program on screen is waiting for, judged from the last non-empty rows. A visible interrupt hint means the
 * agent is still working, so a menu quoted in its output is not a prompt. Undefined: nothing recognised.
 */
export function screenWaitingFor(screen: string, program: ScreenProgram): WaitingFor | undefined {
  const lines = screen.split('\n').filter(line => line.trim()).slice(-14)
  if (!lines.length) return undefined
  if (PASSWORD.test(lines[lines.length - 1])) return 'password'
  if (!AGENTS.includes(program) || lines.some(line => INTERRUPT.test(line))) return undefined
  const text = lines.join('\n').toLowerCase()
  for (const rule of RULES) {
    if (!rule.programs.includes(program)) continue
    if (rule.containsAny && !rule.containsAny.some(item => text.includes(item))) continue
    if (rule.containsAll && !rule.containsAll.every(item => text.includes(item))) continue
    if (rule.lineRegex && !rule.lineRegex.every(pattern => lines.some(line => pattern.test(line)))) continue
    return rule.waiting
  }
  return undefined
}
