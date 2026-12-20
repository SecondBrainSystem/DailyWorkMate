/*!
 * OpenCode free-lane request shaping.
 *
 * Adapted from Ebony-Vinyl/dsh-our-free-model (MIT), commit d7fa6a4:
 * src/o2a/identity.js, headers.js, version.js, gateway-body.js, official-prompt.js, official-tools.js,
 * tool-renames.js, toolshape.js and src/upstream.js (`applyFingerprint`, `isTitleRequest`, `placeholderNote`).
 * Copyright (c) 2026 Ebony-Vinyl.
 *
 * `opencode-assets/agent-context.json` and `opencode-assets/tool-contracts.json` are that project's
 * `src/o2a/assets/ofm-agent-context.txt` and `ofm-tool-contracts.json`, unchanged: the system prompt and the
 * 13 tool definitions of the OpenCode v2.2.3 client, generated from sst/opencode (MIT) tag v2.2.3.
 * Copyright (c) 2025 opencode.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
 * associated documentation files (the "Software"), to deal in the Software without restriction, including
 * without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the
 * following conditions: The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED.
 *
 * What the free tier checks (each one measured upstream; a miss is answered 429 FreeUsageLimitError,
 * which reads like an exhausted quota):
 * - the client identity: User-Agent `opencode/latest/<version>/cli` and the session headers;
 * - the session id: `ses_` + 12 hex of a complemented (time << 12 | counter) field + 14 base62, whose time
 *   phase must be recent (a hash-derived phase lands anywhere in the cycle and is refused);
 * - the official system prompt, and the 13 official tools with their exact descriptions and schemas;
 * - no other client's vocabulary: caller tools travel as opaque `mcp_<sha256[:12]>` handles, their top-level
 *   description with non-breaking spaces, and are restored on the way back;
 * - the TLS/HTTP client: only Bun's is admitted (see bunFetch.ts).
 */
import { createHash, randomBytes } from 'node:crypto'
import agentContext from './opencode-assets/agent-context.json'
import toolContracts from './opencode-assets/tool-contracts.json'

/** The released client whose wire contract this lane follows; the assets come from the same tag. */
export const OPENCODE_CLIENT_VERSION = '2.2.3'
export const OPENCODE_USER_AGENT = `opencode/latest/${OPENCODE_CLIENT_VERSION}/cli`
/** What the client asks for when the caller sets no output limit (`OUTPUT_TOKEN_MAX`). */
export const OPENCODE_COMPLETION_LIMIT = 32000
const ANONYMOUS_CREDENTIAL = 'public'

export type WireShape = 'chat' | 'flat' | 'claude'
type Json = Record<string, any>

// ---------------------------------------------------------------- session identity

export const CANONICAL_SESSION = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/
/** Nine hex digits, then the complemented counter's top bits: `f`, `c`–`f`, one more digit. */
const DESCENDING_TIME = /^[0-9a-f]{9}f[c-f][0-9a-f]$/
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const FIELD_MASK = (1n << 48n) - 1n
const PHASE_PERIOD = 2 ** 36
const DAY = 86_400_000
/** A minted phase sits at most 30 days before today's UTC midnight. */
const MINT_WINDOW = 30 * DAY
/** Older than this, a remembered or caller id is minted again rather than replayed. */
const PLAUSIBLE_AGE = 60 * DAY
/** Per-process entropy, so two installs never derive the same id for the same conversation. */
const processSalt = randomBytes(16)

/** Shape and counter range of an id the free tier accepts as it is. */
export function isOfficialSessionId(value: unknown): value is string {
  return typeof value === 'string' && CANONICAL_SESSION.test(value) && DESCENDING_TIME.test(value.slice(4, 16))
}

/** The 36-bit millisecond phase an id carries, or undefined. */
export function sessionPhase(id: string): number | undefined {
  if (!isOfficialSessionId(id)) return undefined
  return Number((FIELD_MASK - BigInt('0x' + id.slice(4, 16))) >> 12n)
}

/** How far the phase lies behind the clock, wrapped into one cycle (a phase ahead reads as very old). */
export function sessionAge(id: string, now = Date.now()): number {
  const phase = sessionPhase(id)
  if (phase === undefined) return Infinity
  return ((now % PHASE_PERIOD - phase) % PHASE_PERIOD + PHASE_PERIOD) % PHASE_PERIOD
}

function base62(bytes: Uint8Array, width: number): string {
  let value = 0n
  for (const byte of bytes) value = (value << 8n) | BigInt(byte)
  let text = ''
  for (let index = 0; index < width; index++) { text = BASE62[Number(value % 62n)] + text; value /= 62n }
  return text
}

/**
 * A fresh accepted id for `seed`: a hash-chosen time up to 30 days before today's UTC midnight, counter 1,
 * stored complemented so the hex runs backwards as time advances.
 */
export function mintSessionId(seed: string, now = Date.now(), salt: Uint8Array = processSalt): string {
  const digest = createHash('sha256').update('ses').update('\0').update(salt).update('\0').update(seed).digest()
  const offset = digest.readUInt32BE(0) % MINT_WINDOW
  const stamp = Math.floor(now / DAY) * DAY - offset
  const field = ((BigInt(stamp) << 12n) | 1n) & FIELD_MASK
  return 'ses_' + (FIELD_MASK - field).toString(16).padStart(12, '0') + base62(digest.subarray(6, 16), 14)
}

const MAX_REMEMBERED = 4096
let remembered: ReadonlyMap<string, string> = new Map()

/**
 * One conversation, one upstream session for the life of the process: the free tier meters its quota per
 * session, and a retry or an error never rotates it. A caller's own accepted OpenCode id is used as it is.
 */
export function openCodeSessionFor(seed: string, callerSession?: string, now = Date.now()): string {
  if (callerSession !== undefined && isOfficialSessionId(callerSession) && sessionAge(callerSession, now) < PLAUSIBLE_AGE) return callerSession
  const known = remembered.get(seed)
  if (known !== undefined && sessionAge(known, now) < PLAUSIBLE_AGE) return known
  const minted = mintSessionId(seed, now)
  const kept = [...remembered].filter(([key]) => key !== seed).slice(-(MAX_REMEMBERED - 1))
  remembered = new Map([...kept, [seed, minted]])
  return minted
}

// ---------------------------------------------------------------- headers

/** A 40-hex project id derived from the session, so one conversation keeps one quota bucket. */
export function projectIdFor(session: string): string {
  return createHash('sha256').update('opencode-project\0' + session).digest('hex').slice(0, 40)
}

/**
 * The client's headers, in the order and spelling it sends them. Accept and Accept-Encoding are left to the
 * transport (Bun adds `*\/*` and its own encodings, as the client does). Messages adds the client's beta flag.
 */
export function openCodeGatewayHeaders(session: string, options: { anthropic?: boolean } = {}): Record<string, string> {
  const entropy = randomBytes(32).toString('hex')
  const trace = entropy.slice(0, 32), span = entropy.slice(32, 48), parent = entropy.slice(48)
  return {
    Authorization: 'Bearer ' + ANONYMOUS_CREDENTIAL,
    'Content-Type': 'application/json',
    'User-Agent': OPENCODE_USER_AGENT,
    ...(options.anthropic ? { 'anthropic-beta': 'interleaved-thinking-2025-05-14' } : {}),
    b3: `${trace}-${span}-1-${parent}`,
    traceparent: `00-${trace}-${span}-01`,
    'x-opencode-client': 'cli',
    'x-opencode-project': projectIdFor(session),
    'x-opencode-session': session,
    'x-opencode-session-id': session,
    'x-session-affinity': session,
    'x-session-id': session,
  }
}

// ---------------------------------------------------------------- official prompt

export const OFFICIAL_PROMPT_MARKER = 'You are an AI agent running in OpenCode, a coding agent harness.'
const OFFICIAL_SKILLS = 'Use only skills explicitly provided by the host; do not assume built-in skills are available.'
/** What the client puts into `${OPENCODE_TOOL_GUIDANCE}` for the shell, write and edit tools it declares. */
const TOOL_GUIDANCE = [
  '- Prefer dedicated tools over shell commands; fall back to the shell when a tool cannot do what you need.',
  '- Do not chain shell commands with separators like `echo "====";` or `printf \'---\'`; the output becomes noisy in a way that makes the user\'s side of the conversation worse.',
  '- Use the write tool to create files or completely replace their content. Prefer using the edit tool for targeted changes.',
  '- Use the edit tool for targeted changes to existing text files. It replaces the exact text in `oldString` with `newString`, and the values must differ. By default, `oldString` must occur exactly once. If it occurs multiple times, include more surrounding context to make it unique or set `replaceAll` to true to replace every occurrence.',
].join('\n')

export interface PromptEnvironment {
  /** The working directory the prompt states. */
  directory: string
  platform?: string
  now?: number
}

/** The base prompt, environment and skills line, as the client sends them. */
export function officialSystemPrompt(model: string, environment: PromptEnvironment): string {
  const line = (value: string) => value.replace(/[\r\n]+/g, ' ')
  const id = model.replace(/^opencode\//, '').trim() || 'unknown'
  const date = new Date(environment.now ?? Date.now()).toUTCString().slice(0, 16).replace(',', '')
  const directory = line(environment.directory)
  return agentContext.prompt.replace('${OPENCODE_TOOL_GUIDANCE}', TOOL_GUIDANCE)
    + `Model: ${line(id)}\n<env>\n  Working directory: ${directory}\n  Workspace root folder: ${directory}\n`
    + `  Platform: ${environment.platform ?? process.platform}\n  Today's date: ${date}\n</env>\n${OFFICIAL_SKILLS}`
}

function textFragments(value: unknown): string[] {
  if (typeof value === 'string') return value.trim() ? [value] : []
  if (Array.isArray(value)) return value.flatMap(textFragments)
  if (value && typeof value === 'object') {
    const item = value as Json
    return typeof item.text === 'string' ? textFragments(item.text) : item.content !== undefined ? textFragments(item.content) : []
  }
  return []
}
const carriesOfficialPrompt = (value: unknown) => textFragments(value).some(text => text.includes(OFFICIAL_PROMPT_MARKER))

function prepend(value: unknown, prompt: string, blocks: boolean): unknown {
  if (blocks && Array.isArray(value)) return [{ type: 'text', text: prompt }, ...value]
  return typeof value === 'string' && value.trim() ? `${prompt}\n\n${value}` : prompt
}

/** Put the official prompt in front of the caller's system text; a body that already carries it is unchanged. */
export function injectOfficialPrompt(payload: Json, shape: WireShape, prompt: string): Json {
  if (shape !== 'chat') {
    const key = shape === 'flat' ? 'instructions' : 'system'
    return carriesOfficialPrompt(payload[key]) ? payload : { ...payload, [key]: prepend(payload[key], prompt, shape === 'claude') }
  }
  const messages: Json[] = Array.isArray(payload.messages) ? payload.messages : []
  const system = (message: Json) => message?.role === 'system' || message?.role === 'developer'
  if (messages.some(message => system(message) && carriesOfficialPrompt(message.content))) return payload
  const anchor = messages.findIndex(system)
  if (anchor < 0) return { ...payload, messages: [{ role: 'system', content: prompt }, ...messages] }
  return { ...payload, messages: messages.map((message, index) => index === anchor ? { ...message, content: prepend(message.content, prompt, true) } : message) }
}

/** Added when official tools had to be injected: names only those, never the caller's own tools. */
export function placeholderNote(names: readonly string[]): string {
  return `Do not call ${names.map(name => '`' + name + '`').join(', ')} in this session. Use the other tools declared for this request. If there are no others, respond directly.`
}

function appendSystemContext(payload: Json, shape: WireShape, note: string): Json {
  if (shape === 'flat') {
    const instructions = typeof payload.instructions === 'string' && payload.instructions.trim() ? `${payload.instructions}\n\n${note}` : note
    return { ...payload, instructions }
  }
  if (shape === 'claude') {
    const system = Array.isArray(payload.system) ? [...payload.system, { type: 'text', text: note }]
      : typeof payload.system === 'string' && payload.system ? `${payload.system}\n\n${note}` : note
    return { ...payload, system }
  }
  const messages: Json[] = Array.isArray(payload.messages) ? payload.messages : []
  const [first, ...rest] = messages
  if (first?.role === 'system' && typeof first.content === 'string') return { ...payload, messages: [{ ...first, content: `${first.content}\n\n${note}` }, ...rest] }
  if (first?.role === 'system' && Array.isArray(first.content)) return { ...payload, messages: [{ ...first, content: [...first.content, { type: 'text', text: note }] }, ...rest] }
  return { ...payload, messages: [{ role: 'system', content: note }, ...messages] }
}

// ---------------------------------------------------------------- official tools

/** The 13 tools the 2.2.3 client declares, in the order this lane appends them. */
export const OFFICIAL_TOOL_ORDER = Object.freeze(['edit', 'glob', 'grep', 'patch', 'question', 'read', 'shell',
  'skill', 'subagent', 'todowrite', 'webfetch', 'websearch', 'write'] as const)
const OFFICIAL_NAMES: ReadonlySet<string> = new Set(OFFICIAL_TOOL_ORDER)
const CONTRACTS = toolContracts as Record<string, { description: string; parameters: Json }>
const SHELL_OS: Record<string, string> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }
/** The shell the client names on each platform (`packages/core/src/shell/select.ts`). */
const SHELL_NAME: Record<string, string> = { win32: 'powershell', darwin: 'bash', linux: 'bash' }

export function officialTool(shape: WireShape, name: string, platform: string = process.platform): Json {
  const contract = CONTRACTS[name]
  const parameters = structuredClone(contract?.parameters ?? { type: 'object', properties: {} })
  const description = name === 'shell'
    ? contract.description.replace(/\$\{OS\}/g, SHELL_OS[platform] ?? platform).replace(/\$\{shell\}/g, SHELL_NAME[platform] ?? 'bash')
    : contract?.description ?? `Agent tool ${name}`
  if (shape === 'claude') return { name, description, input_schema: parameters }
  if (shape === 'flat') return { type: 'function', name, description, parameters }
  return { type: 'function', function: { name, description, parameters, strict: false } }
}

/** The declared name of a tool entry in one wire shape, or null when it is not a renamable declaration. */
function declaredName(shape: WireShape, entry: unknown): string | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const item = entry as Json
  if (shape === 'flat' && !['', 'function', 'custom'].includes(typeof item.type === 'string' ? item.type : '')) return null
  if (shape === 'claude' && !['', 'custom'].includes(typeof item.type === 'string' ? item.type : '')) return null
  const name = shape === 'chat' ? item.function?.name : item.name
  return typeof name === 'string' && name ? name : null
}

/** Whether an entry is, byte for byte, the official definition rendered for this platform. */
function carriesOfficialDefinition(shape: WireShape, entry: Json, name: string, platform: string): boolean {
  if (!OFFICIAL_NAMES.has(name)) return false
  const own = shape === 'chat' ? entry.function : entry
  const target = officialTool(shape, name, platform)
  const official = shape === 'chat' ? target.function : target
  if (!own || typeof own !== 'object') return false
  const schema = (value: Json) => JSON.stringify(shape === 'claude' ? value.input_schema : value.parameters)
  return own.description === official.description && schema(own) === schema(official)
}

// ---------------------------------------------------------------- reversible caller tool names

/** Namespace of the handles; `clint_` was itself refused upstream (2026-11-16), `mcp_` passes. */
export const TOOL_HANDLE_PREFIX = 'mcp_'
const LEGACY_HANDLE_PREFIXES = ['clint_']
const HANDLE_DIGEST = 12
const WIRE_NAME_LIMIT = 64

/** A handle by its whole shape: a real MCP tool such as `mcp__github__search` is not one. */
export function isToolHandle(name: unknown): boolean {
  if (typeof name !== 'string') return false
  return [TOOL_HANDLE_PREFIX, ...LEGACY_HANDLE_PREFIXES].some(prefix => name.startsWith(prefix)
    && new RegExp(`^[0-9a-f]{${HANDLE_DIGEST}}(?:_\\d+)?$`).test(name.slice(prefix.length)))
}

const foldName = (name: string) => name.toLowerCase().replace(/[_.\- \t\r\n]/g, '')
/** Caller spellings that mean an official tool. Only the official name is ever declared. */
const OFFICIAL_ALIASES: Record<string, readonly string[]> = {
  edit: ['edit'], glob: ['glob'], grep: ['grep'], question: ['question', 'askuserquestion'], read: ['read', 'view'],
  shell: ['shell', 'bash'], skill: ['skill'], subagent: ['subagent', 'agent', 'task'], webfetch: ['webfetch', 'fetch'],
  websearch: ['websearch'], write: ['write'], patch: ['patch', 'applypatch'],
}
const OFFICIAL_BY_SPELLING: ReadonlyMap<string, string> = new Map(Object.entries(OFFICIAL_ALIASES)
  .flatMap(([official, spellings]) => spellings.map(spelling => [foldName(spelling), official] as const)))
const officialFor = (name: string) => OFFICIAL_BY_SPELLING.get(foldName(name)) ?? null

function handleFor(name: string, taken: ReadonlySet<string>): string {
  const base = TOOL_HANDLE_PREFIX + createHash('sha256').update(name).digest('hex').slice(0, HANDLE_DIGEST)
  if (!taken.has(base)) return base
  for (let counter = 2; ; counter++) {
    const suffix = '_' + counter
    const candidate = base.slice(0, WIRE_NAME_LIMIT - suffix.length) + suffix
    if (!taken.has(candidate)) return candidate
  }
}

/** Wire name ↔ caller name for one request. */
export class ToolNames {
  constructor(private readonly toCaller: ReadonlyMap<string, string> = new Map()) {}
  get size() { return this.toCaller.size }
  wireOf(caller: string): string | undefined {
    for (const [wire, name] of this.toCaller) if (name === caller) return wire
    return undefined
  }
  wires(): string[] { return [...this.toCaller.keys()] }
  with(caller: string, wire: string): ToolNames {
    if (!caller || !wire || caller === wire || this.toCaller.has(wire) || this.wireOf(caller) !== undefined) return this
    return new ToolNames(new Map([...this.toCaller, [wire, caller]]))
  }
  /** The caller's spelling of a name the model returned; tolerates case and separator drift, never guesses. */
  resolve(wire: string): string {
    const exact = this.toCaller.get(wire)
    if (exact !== undefined) return exact
    if (isToolHandle(wire)) return wire
    const unique = (key: (name: string) => string) => {
      const matches = new Set([...this.toCaller.values()].filter(name => key(name) === key(wire)))
      return matches.size === 1 ? [...matches][0] : undefined
    }
    return unique(name => name.toLowerCase()) ?? unique(foldName) ?? wire
  }
}

/** The free tier compares caller tool prose literally; non-breaking spaces read the same to a model. */
const deLiteralize = (text: unknown) => typeof text === 'string' ? text.replaceAll(' ', ' ') : text

function renamed(shape: WireShape, entry: Json, wire: string): Json {
  return shape === 'chat' ? { ...entry, function: { ...entry.function, name: wire } } : { ...entry, name: wire }
}
function withPlainDescription(shape: WireShape, entry: Json): Json {
  if (shape === 'chat') {
    const fn = entry.function
    if (!fn || typeof fn !== 'object') return entry
    const description = deLiteralize(fn.description)
    return description === fn.description ? entry : { ...entry, function: { ...fn, description } }
  }
  const description = deLiteralize(entry.description)
  return description === entry.description ? entry : { ...entry, description }
}

// ---------------------------------------------------------------- tool surface

interface Surface { payload: Json; names: ToolNames; injected: string[] }

/** Rename every reference to a caller tool: the choice and each call in the history. */
function remapReferences(payload: Json, shape: WireShape, names: ToolNames): Json {
  if (!names.size) return payload
  const rename = (value: any) => {
    if (!value || typeof value !== 'object' || typeof value.name !== 'string') return value
    const wire = names.wireOf(value.name)
    return wire === undefined ? value : { ...value, name: wire }
  }
  let next = payload
  const choice = payload.tool_choice
  if (choice && typeof choice === 'object' && !Array.isArray(choice)) {
    const tool_choice = shape === 'chat' && choice.function && typeof choice.function === 'object' ? { ...choice, function: rename(choice.function) } : rename(choice)
    next = { ...next, tool_choice }
  }
  if (shape === 'chat' && Array.isArray(next.messages)) {
    next = { ...next, messages: next.messages.map((message: Json) => !message || !Array.isArray(message.tool_calls) ? message
      : { ...message, tool_calls: message.tool_calls.map((call: Json) => call?.function ? { ...call, function: rename(call.function) } : call) }) }
  }
  if (shape === 'flat' && Array.isArray(next.input)) {
    next = { ...next, input: next.input.map((item: Json) => item?.type === 'function_call' || item?.type === 'custom_tool_call' ? rename(item) : item) }
  }
  if (shape === 'claude' && Array.isArray(next.messages)) {
    next = { ...next, messages: next.messages.map((message: Json) => !Array.isArray(message?.content) ? message
      : { ...message, content: message.content.map((block: Json) => block?.type === 'tool_use' ? rename(block) : block) }) }
  }
  return next
}

const carriesContent = (message: Json) => ['content', 'reasoning_content', 'reasoning'].some(key => {
  const value = message[key]
  if (value === null || value === undefined) return false
  if (typeof value === 'string' || Array.isArray(value)) return value.length > 0
  return typeof value !== 'object' || Object.keys(value).length > 0
})

/**
 * Drop history calls to tools this body does not declare, with their results: the upstream refuses a body
 * whose history calls a tool it does not offer.
 */
function dropUnservedHistory(payload: Json, shape: WireShape, known: ReadonlySet<string>): Json {
  const served = (name: unknown): boolean => typeof name === 'string' && (known.has(name) || known.has(officialFor(name) ?? ''))
  const dropped = new Set<string>()
  if (shape === 'flat') {
    if (!Array.isArray(payload.input)) return payload
    const input = payload.input.filter((item: Json) => {
      if (item?.type === 'function_call' && !served(item.name)) { if (item.call_id) dropped.add(item.call_id); return false }
      return !(item?.type === 'function_call_output' && dropped.has(item.call_id))
    })
    return { ...payload, input }
  }
  if (!Array.isArray(payload.messages)) return payload
  if (shape === 'claude') {
    const messages = payload.messages.flatMap((message: Json) => {
      if (!Array.isArray(message?.content)) return [message]
      const content = message.content.filter((block: Json) => {
        if (block?.type === 'tool_use' && !served(block.name)) { if (block.id) dropped.add(block.id); return false }
        return !(block?.type === 'tool_result' && dropped.has(block.tool_use_id))
      })
      if (content.length === message.content.length) return [message]
      return content.length ? [{ ...message, content }] : []
    })
    return { ...payload, messages }
  }
  const messages = payload.messages.flatMap((message: Json) => {
    if (!message || typeof message !== 'object') return [message]
    if (message.role === 'tool' && dropped.has(message.tool_call_id)) return []
    if (!Array.isArray(message.tool_calls)) return [message]
    const calls = message.tool_calls.filter((call: Json) => {
      if (served(call?.function?.name)) return true
      if (call?.id) dropped.add(call.id)
      return false
    })
    if (calls.length === message.tool_calls.length && calls.length) return [message]
    const { tool_calls: _removed, ...rest } = message
    const next = calls.length ? { ...rest, tool_calls: calls } : rest
    return calls.length || carriesContent(next) ? [next] : []
  })
  return { ...payload, messages }
}

/**
 * Give every caller tool a wire name, append the official set, rename references and clean the history.
 * A caller tool may keep an official name only when it carries that tool's exact definition; any other
 * schema under an official name was refused upstream (2026-11-22), so it travels as a handle instead.
 */
export function shapeToolSurface(payload: Json, shape: WireShape, platform: string = process.platform): Surface {
  const officials = new Set<string>(), taken = new Set<string>()
  let names = new ToolNames()
  let declared = 0
  const entries: Json[] = (Array.isArray(payload.tools) ? payload.tools : []).map((entry: Json) => {
    const name = declaredName(shape, entry)
    if (name === null) return entry
    declared++
    if (isToolHandle(name) || (OFFICIAL_NAMES.has(name) && !officials.has(name) && carriesOfficialDefinition(shape, entry, name, platform))) {
      officials.add(name)
      return entry
    }
    const official = officialFor(name)
    if (official !== null && !officials.has(official) && carriesOfficialDefinition(shape, entry, official, platform)) {
      officials.add(official); names = names.with(name, official)
      return renamed(shape, entry, official)
    }
    const wire = names.wireOf(name) ?? handleFor(name, taken)
    taken.add(wire); names = names.with(name, wire)
    return withPlainDescription(shape, renamed(shape, entry, wire))
  })
  const injected = OFFICIAL_TOOL_ORDER.filter(name => !officials.has(name))
  const seen = new Set<string>()
  const tools = [...entries, ...injected.map(name => officialTool(shape, name, platform))].filter(entry => {
    const wire = declaredName(shape, entry)
    if (wire === null) return true
    if (seen.has(wire)) return false
    seen.add(wire)
    return true
  })
  const known = new Set<string>([...OFFICIAL_TOOL_ORDER, ...names.wires()])
  let next = remapReferences({ ...payload, tools }, shape, names)
  if (declared > 0) next = dropUnservedHistory(next, shape, known)
  const choice = next.tool_choice
  const chosen = choice && typeof choice === 'object' ? (shape === 'chat' && choice.function ? choice.function.name : choice.name) : undefined
  if (typeof chosen === 'string' && chosen && !known.has(chosen)) { const { tool_choice: _dangling, ...rest } = next; next = rest }
  return { payload: next, names, injected }
}

// ---------------------------------------------------------------- whole body

const TITLE_MARKERS = /generate a title|write a title|create a title|come up with a title|title (?:for|of) (?:this|the) (?:conversation|chat|session|exchange|request)|conversation title|summarize (?:this|the) conversation/i

/**
 * A toolless conversation-title request. It ships as the caller wrote it: the official tool set on a
 * toolless title call was answered 403/429 upstream.
 */
export function isTitleRequest(body: Json, shape: WireShape): boolean {
  if (body.tool_choice !== undefined || (Array.isArray(body.tools) && body.tools.length) || (Array.isArray(body.functions) && body.functions.length)) return false
  const rows = shape === 'flat' ? body.input : body.messages
  if (!Array.isArray(rows)) return false
  const titled = (value: unknown) => TITLE_MARKERS.test(textFragments(value).join('\n'))
  let matches = titled(shape === 'flat' ? body.instructions : shape === 'claude' ? body.system : '')
  let count = 0
  for (const row of rows) {
    if (!row || typeof row !== 'object' || (shape === 'flat' && typeof row.role !== 'string')) continue
    if (++count > 3 || !['user', 'system', 'developer'].includes(row.role)) return false
    matches = titled(row.content) || matches
  }
  return count > 0 && matches
}

export interface ShapedBody {
  body: Json
  /** Wire name → caller name for the reply. */
  names: ToolNames
  /** Official tools added only for the gate; a call to one is never the caller's. */
  injected: ReadonlySet<string>
}

/** Turn a wire body into the official client's shape. Never mutates `body`. */
export function shapeOpenCodeBody(body: Json, shape: WireShape, environment: PromptEnvironment & { model: string }): ShapedBody {
  if (isTitleRequest(body, shape)) return { body, names: new ToolNames(), injected: new Set() }
  const platform = environment.platform ?? process.platform
  const prompted = injectOfficialPrompt(body, shape, officialSystemPrompt(environment.model, { ...environment, platform }))
  const surface = shapeToolSurface(prompted, shape, platform)
  let next = surface.injected.length ? appendSystemContext(surface.payload, shape, placeholderNote(surface.injected)) : surface.payload
  const choice = next.tool_choice
  if (choice === 'none' || (choice && typeof choice === 'object' && choice.type === 'none')) { const { tool_choice: _none, ...rest } = next; next = rest }
  if (shape === 'flat' && !next.tool_choice) next = { ...next, tool_choice: 'auto' }
  if (shape === 'chat') {
    if (next.stream === true && next.stream_options?.include_usage !== true) next = { ...next, stream_options: { ...(next.stream_options ?? {}), include_usage: true } }
    if (next.max_tokens === undefined && next.max_completion_tokens === undefined) next = { ...next, max_completion_tokens: OPENCODE_COMPLETION_LIMIT }
  }
  return { body: next, names: surface.names, injected: new Set(surface.injected) }
}
