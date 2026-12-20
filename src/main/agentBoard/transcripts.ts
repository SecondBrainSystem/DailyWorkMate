import { createReadStream } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { StringDecoder } from 'node:string_decoder'
import type { ConversationRef } from '../../shared/agentBoard'
import { applyClaudeRecord, applyCodexRecord, applyLines, EMPTY_TRANSCRIPT, type TranscriptState } from '../../shared/agentTranscript.ts'

const ID = /^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/
/** A long conversation is read from its last part; the current turn starts well within it. */
const FIRST_READ = 4 * 1024 * 1024
/** Read at most this much per poll, so a burst of output never blocks the main process for long. */
const READ_STEP = 2 * 1024 * 1024
/** Codex files conversations under their start date; older folders are not searched. */
const CODEX_DAYS = 60

export const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
export const codexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
const entries = async (directory: string) => { try { return await readdir(directory) } catch { return [] } }

/** `<config>/projects/<folder>/<id>.jsonl`; undefined until Claude Code wrote the conversation's first line. */
export async function findClaudeTranscript(home: string, id: string): Promise<string | undefined> {
  if (!ID.test(id)) return undefined
  for (const project of await entries(path.join(home, 'projects'))) {
    const file = path.join(home, 'projects', project, id + '.jsonl')
    try { if ((await stat(file)).isFile()) return file } catch { /* not in this folder */ }
  }
  return undefined
}

/** `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`, newest days first. */
export async function findCodexRollout(home: string, id: string): Promise<string | undefined> {
  if (!ID.test(id)) return undefined
  const root = path.join(home, 'sessions'), suffix = '-' + id.toLowerCase() + '.jsonl'
  const numeric = (names: string[]) => names.filter(name => /^\d+$/.test(name)).sort((a, b) => Number(b) - Number(a))
  let days = 0
  for (const year of numeric(await entries(root))) {
    for (const month of numeric(await entries(path.join(root, year)))) {
      for (const day of numeric(await entries(path.join(root, year, month)))) {
        if (++days > CODEX_DAYS) return undefined
        const folder = path.join(root, year, month, day)
        const file = (await entries(folder)).find(name => name.startsWith('rollout-') && name.toLowerCase().endsWith(suffix))
        if (file) return path.join(folder, file)
      }
    }
  }
  return undefined
}

export function locateTranscript(conversation: ConversationRef): Promise<string | undefined> {
  return conversation.agent === 'claude' ? findClaudeTranscript(conversation.home || claudeHome(), conversation.id) : findCodexRollout(conversation.home || codexHome(), conversation.id)
}

async function firstLine(file: string): Promise<string> {
  const stream = createReadStream(file, { encoding: 'utf8', end: 1024 * 1024 }), lines = createInterface({ input: stream })
  try { for await (const line of lines) return line } finally { lines.close(); stream.destroy() }
  return ''
}

/**
 * Follows one conversation log as it grows: each poll reads only the new bytes and applies complete lines. A log
 * that shrank (replaced or truncated) is read again from its last part.
 */
export class TranscriptFollower {
  readonly conversation: ConversationRef
  private file: string | undefined
  private offset = -1
  private rest = ''
  private decoder = new StringDecoder('utf8')
  private reading = false
  state: TranscriptState = EMPTY_TRANSCRIPT
  /** The log was read to its end once (or found missing); until then the state may be part-way through it. */
  settled = false
  private readonly now: () => number
  constructor(conversation: ConversationRef, now: () => number = Date.now) { this.conversation = conversation; this.now = now }

  /** Read what was added since the last poll; true when the state changed or the follower just settled. */
  async poll(): Promise<boolean> {
    if (this.reading) return false
    this.reading = true
    const before = this.state, wasSettled = this.settled
    try {
      // Settled once the log was read to its end, or found missing (a new conversation writes it with the first request).
      if (await this.read()) this.settled = true
      return this.state !== before || !wasSettled && this.settled
    } catch (error) {
      // An unreadable log must not keep the card silent for good.
      this.settled = true
      throw error
    } finally { this.reading = false }
  }
  /** True when the log was read to its end (or does not exist yet). */
  private async read(): Promise<boolean> {
    this.file ??= await locateTranscript(this.conversation)
    if (!this.file) return true
    let size: number
    try { size = (await stat(this.file)).size } catch { this.file = undefined; return true }
    const apply = this.conversation.agent === 'claude' ? applyClaudeRecord : applyCodexRecord
    if (this.offset < 0 || size < this.offset) {
      this.state = EMPTY_TRANSCRIPT; this.rest = ''; this.decoder = new StringDecoder('utf8')
      // Codex says in its first line whether a person runs the conversation.
      if (this.conversation.agent === 'codex' && size > FIRST_READ) this.state = applyLines(this.state, [await firstLine(this.file)], apply, this.now())
      this.offset = Math.max(0, size - FIRST_READ)
      // Starting inside a line: that partial line is dropped below.
      if (this.offset > 0) this.rest = '\u0000'
    }
    if (size === this.offset) return true
    const length = Math.min(READ_STEP, size - this.offset)
    const handle = await open(this.file, 'r')
    let text: string
    try {
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buffer, 0, length, this.offset)
      this.offset += bytesRead
      text = this.decoder.write(buffer.subarray(0, bytesRead))
    } finally { await handle.close() }
    const lines = (this.rest + text).split('\n')
    this.rest = lines.pop() ?? ''
    if (lines[0]?.startsWith('\u0000')) lines.shift()
    this.state = applyLines(this.state, lines, apply, this.now())
    return this.offset >= size
  }
  /** A hook moved the turn before the log did. */
  set(state: TranscriptState) { this.state = state }
}
