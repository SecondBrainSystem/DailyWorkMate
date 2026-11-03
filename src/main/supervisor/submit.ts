/**
 * Typing into a terminal on the supervisor's behalf.
 *
 * Shells receive the command and Enter in one write. Coding agents (Codex, Claude Code, OpenCode) detect pastes by
 * timing, so the text and Enter are separate writes after the screen settles, and submission is confirmed. The order
 * follows agent-of-empires `submit_text` / `send_keys_with_delay` (src/tmux/session.rs, MIT, Copyright (c) 2026
 * Nathan Brake): paste the text, wait about 150 ms, then send Enter on its own; slash commands get a trailing space
 * so autocomplete cannot swallow the Enter.
 */
import type { TerminalLiveInfo } from '../../shared/terminalBrain'
import { keySequence, type TerminalKey } from '../../shared/terminalKeys'

export interface SubmitTarget {
  info: () => Promise<TerminalLiveInfo>
  screen: () => Promise<string>
  write: (data: string, command?: string) => Promise<void>
  sleep: (ms: number) => Promise<void>
  now: () => number
  platform: NodeJS.Platform
  signal?: AbortSignal
}
export interface SubmitResult {
  /** The program visibly started working (agents), or the command was entered (shells). */
  started: boolean
  /** Extra Enter presses needed. */
  retries: number
  /** How the text was delivered. */
  delivery: 'command' | 'lines' | 'paste' | 'typed'
  /** Multi-line text was joined into one line (Codex on Windows has no paste events). */
  flattened: boolean
}

const PASTE_START = '\x1b[200~', PASTE_END = '\x1b[201~'
const AGENTS = new Set(['codex', 'claude', 'opencode', 'interactive'])
const PASTED = /\[Pasted text/i

/** Control characters other than line breaks and tabs are never typed on the model's behalf. */
export function cleanTerminalText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f\u0080-\u009f]/g, '')
}

const aborted = (signal?: AbortSignal) => { if (signal?.aborted) throw new DOMException('Terminal send cancelled', 'AbortError') }

export async function submitText(target: SubmitTarget, raw: string, submit: boolean): Promise<SubmitResult> {
  const text = cleanTerminalText(raw)
  if (!text.trim()) throw new Error('Nothing to send')
  const info = await target.info()
  aborted(target.signal)
  if (!AGENTS.has(info.program)) {
    if (!text.includes('\n')) {
      await target.write(text + (submit ? '\r' : ''), submit ? text : undefined)
      return { started: submit, retries: 0, delivery: 'command', flattened: false }
    }
    if (info.bracketedPaste) {
      await target.write(PASTE_START + text.replace(/\n/g, '\r') + PASTE_END + (submit ? '\r' : ''), submit ? text : undefined)
      return { started: submit, retries: 0, delivery: 'paste', flattened: false }
    }
    // Without paste mode a shell runs each line as it arrives; send them one at a time like typed lines.
    const lines = text.split('\n')
    for (const [index, line] of lines.entries()) {
      aborted(target.signal)
      const last = index === lines.length - 1
      await target.write(line + (last && !submit ? '' : '\r'), last && !submit ? undefined : line)
      if (!last) await target.sleep(150)
    }
    return { started: submit, retries: 0, delivery: 'lines', flattened: false }
  }

  let body = text.replace(/\n+$/, '')
  if (/^[/@]\S*$/.test(body)) body += ' '
  const flattened = body.includes('\n') && info.program === 'codex' && target.platform === 'win32'
  if (flattened) body = body.split('\n').map(line => line.trim()).filter(Boolean).join(' ')
  const paste = body.includes('\n') && info.bracketedPaste
  const before = await target.screen()
  await target.write(paste ? PASTE_START + body.replace(/\n/g, '\r') + PASTE_END : body, body)
  const delivery = paste ? 'paste' : 'typed'
  if (!submit) return { started: false, retries: 0, delivery, flattened }

  // Let the program take in the text: the screen must change and then stay still briefly.
  const snippet = body.split('\n').find(line => line.trim())!.trim().slice(0, 24)
  let previous = before, stableSince = target.now(), changed = false
  const settleEnd = target.now() + 2000
  await target.sleep(150)
  while (target.now() < settleEnd) {
    aborted(target.signal)
    const screen = await target.screen()
    if (screen !== previous) { previous = screen; stableSince = target.now(); changed = changed || screen !== before }
    else if (changed && target.now() - stableSince >= 150) break
    await target.sleep(80)
  }
  const pending = (screen: string) => {
    const bottom = screen.split('\n').filter(line => line.trim()).slice(-6).join('\n')
    return bottom.includes(snippet) || PASTED.test(bottom)
  }
  let retries = 0
  for (let attempt = 0; ; attempt++) {
    aborted(target.signal)
    await target.write('\r')
    const end = target.now() + 3000
    while (target.now() < end) {
      await target.sleep(200)
      aborted(target.signal)
      const state = await target.info()
      if (state.activity === 'working' || state.waitingFor) return { started: true, retries, delivery, flattened }
      if (!pending(await target.screen())) return { started: true, retries, delivery, flattened }
    }
    if (attempt >= 2) return { started: false, retries, delivery, flattened }
    retries++
  }
}

export async function pressKeys(target: Pick<SubmitTarget, 'info' | 'write' | 'sleep' | 'signal'>, keys: TerminalKey[]) {
  const info = await target.info()
  for (const [index, key] of keys.entries()) {
    aborted(target.signal)
    await target.write(keySequence(key, info.applicationCursor))
    if (index < keys.length - 1) await target.sleep(60)
  }
}
