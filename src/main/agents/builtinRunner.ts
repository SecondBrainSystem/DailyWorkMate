import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AgentAccount, AgentUsage } from '../../shared/orchestration.ts'
import { describeArguments, type AgentResult, type AgentRunner, type AgentTurn } from './runner.ts'
import type { AgentTool } from './workspaceTools.ts'

interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
export interface ChatMessage { role: 'system' | 'user' | 'assistant' | 'tool'; content: string | null; tool_calls?: ToolCall[]; tool_call_id?: string }
interface Completion { text: string; calls: ToolCall[]; usage?: AgentUsage; finish: string }

const MAX_STEPS = 120
/** About 100,000 tokens of English; a local model with less room says so and the history is cut further. */
const HISTORY_LIMIT = 400000
const TRIMMED = '[old tool output removed to save space; call the tool again if it is needed]'

const size = (messages: readonly ChatMessage[]) => messages.reduce((sum, message) => sum + (message.content?.length || 0) + (message.tool_calls?.reduce((length, call) => length + call.function.arguments.length, 0) || 0), 0)
/** Shortens a conversation by its oldest tool output. The latest results stay whole. */
export function trimHistory(messages: readonly ChatMessage[], limit: number): ChatMessage[] {
  let excess = size(messages) - limit
  if (excess <= 0) return [...messages]
  return messages.map((message, index) => {
    if (excess <= 0 || index >= messages.length - 4) return message
    if (message.role === 'tool' && (message.content?.length || 0) > TRIMMED.length) { excess -= message.content!.length - TRIMMED.length; return { ...message, content: TRIMMED } }
    // A whole file written long ago is in the project; the call only has to stay valid.
    const calls = message.tool_calls?.map(call => {
      if (excess <= 0 || call.function.arguments.length < 2000) return call
      excess -= call.function.arguments.length
      return { ...call, function: { ...call.function, arguments: JSON.stringify({ note: 'arguments removed to save space' }) } }
    })
    return calls ? { ...message, tool_calls: calls } : message
  })
}

/** Reads one streamed chat completion. Servers that ignore `stream` answer with a single JSON body. */
export async function readCompletion(response: Response, onText: (text: string) => void): Promise<Completion> {
  const usageOf = (usage: any): AgentUsage | undefined => usage && typeof usage === 'object' ? { input: Number(usage.prompt_tokens) || 0, output: Number(usage.completion_tokens) || 0, cached: Number(usage.prompt_tokens_details?.cached_tokens) || 0 } : undefined
  if (!(response.headers.get('content-type') || '').includes('text/event-stream')) {
    const body = await response.json() as any
    if (body?.error) throw new Error(String(body.error.message || body.error))
    const message = body?.choices?.[0]?.message || {}
    return { text: typeof message.content === 'string' ? message.content : '', calls: normalizeCalls(message.tool_calls || []), usage: usageOf(body?.usage), finish: String(body?.choices?.[0]?.finish_reason || '') }
  }
  let text = '', usage: AgentUsage | undefined, buffered = '', finish = '', ended = false
  const calls = new Map<number, { id: string; name: string; arguments: string }>(), decoder = new TextDecoder()
  const accept = (line: string) => {
    if (!line.startsWith('data:')) return
    const data = line.slice(5).trim()
    if (data === '[DONE]') { ended = true; return }
    if (!data) return
    const event = JSON.parse(data)
    if (event.error) throw new Error(String(event.error.message || event.error))
    usage = usageOf(event.usage) ?? usage
    const choice = event.choices?.[0]
    if (!choice) return
    if (typeof choice.delta?.content === 'string' && choice.delta.content) onText(text += choice.delta.content)
    for (const call of choice.delta?.tool_calls || []) {
      const index = Number(call.index) || 0, current = calls.get(index) || { id: '', name: '', arguments: '' }
      // Some servers repeat the whole name in every piece.
      const name = call.function?.name || ''
      calls.set(index, { id: call.id || current.id, name: name && name !== current.name ? current.name + name : current.name, arguments: current.arguments + (call.function?.arguments || '') })
    }
    if (choice.finish_reason) finish = choice.finish_reason
  }
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffered += decoder.decode(chunk, { stream: true })
    const lines = buffered.split(/\r?\n/)
    buffered = lines.pop() || ''
    lines.forEach(accept)
  }
  if (buffered) accept(buffered)
  if (!ended && !finish) throw new Error('The model connection ended before the reply was complete')
  return { text, usage, finish, calls: normalizeCalls([...calls].sort(([a], [b]) => a - b).map(([, call]) => ({ id: call.id, function: { name: call.name, arguments: call.arguments } }))) }
}
const normalizeCalls = (calls: any[]): ToolCall[] => calls.filter(call => call?.function?.name).map(call => ({ id: String(call.id || 'call_' + randomUUID()), type: 'function' as const,
  function: { name: String(call.function.name), arguments: typeof call.function.arguments === 'string' ? call.function.arguments.trim() || '{}' : JSON.stringify(call.function.arguments ?? {}) } }))

/** Where the built-in agent keeps a conversation. */
export function builtinSessionFile(home: string, sessionId: string) {
  if (!/^[0-9a-f-]{36}$/.test(sessionId)) throw new Error('Invalid agent session')
  return path.join(home, 'data', 'orchestration', 'sessions', sessionId + '.json')
}
/** A saved conversation of the built-in agent; [] when there is none. */
export async function readBuiltinSession(home: string, sessionId: string): Promise<ChatMessage[]> {
  try { const messages = JSON.parse(await readFile(builtinSessionFile(home, sessionId), 'utf8')); return Array.isArray(messages) ? messages : [] }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
}

/** This application's own agent: any configured model that can call tools, also one that runs on this computer. */
export class BuiltinRunner implements AgentRunner {
  readonly kind = 'builtin' as const
  private readonly options: { home: string; connect: (model: string, account: AgentAccount) => Promise<{ baseURL: string; apiKey: string; model: string; headers?: Record<string, string> }>; fetch?: typeof fetch }
  constructor(options: BuiltinRunner['options']) { this.options = options }
  async program() { return { kind: this.kind, available: true, path: '' } }

  private file(sessionId: string) { return builtinSessionFile(this.options.home, sessionId) }
  private load(sessionId: string): Promise<ChatMessage[]> { return readBuiltinSession(this.options.home, sessionId) }
  private async save(sessionId: string, messages: ChatMessage[]) {
    const file = this.file(sessionId), temporary = file + '.' + randomUUID() + '.tmp'
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(temporary, JSON.stringify(messages), { mode: 0o600 })
    await rename(temporary, file)
  }

  private async complete(turn: AgentTurn, messages: ChatMessage[]): Promise<Completion> {
    const connection = await this.options.connect(turn.model, turn.account), request = this.options.fetch ?? fetch
    let limit = HISTORY_LIMIT
    for (let attempt = 0; ; attempt++) {
      turn.signal.throwIfAborted()
      try {
        const response = await request(connection.baseURL.replace(/\/$/, '') + '/chat/completions', { method: 'POST', signal: turn.signal,
          headers: { ...connection.headers, 'Content-Type': 'application/json', Authorization: 'Bearer ' + connection.apiKey },
          body: JSON.stringify({ model: connection.model, stream: true, stream_options: { include_usage: true }, messages: trimHistory(messages, limit),
            ...(turn.tools.length ? { tools: turn.tools.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } })) } : {}) }) })
        if (!response.ok) {
          const body = await response.text()
          let message = body.slice(0, 2000)
          try { const parsed = JSON.parse(body); message = String(parsed.error?.message || parsed.message || parsed.error || message) } catch { /* plain text */ }
          throw Object.assign(new Error(message || 'HTTP ' + response.status), { status: response.status })
        }
        return await readCompletion(response, text => turn.onEvent({ type: 'partial', text }))
      } catch (error) {
        turn.signal.throwIfAborted()
        const status = (error as { status?: number }).status
        const tooLong = status === 413 || (status === 400 && /context|token|too long|maximum.*length/i.test((error as Error).message))
        if (tooLong && attempt < 4 && size(messages) > limit / 2 ** 4 && limit > 8000) { limit = Math.min(limit, size(messages)) / 2; continue }
        if (attempt < 2 && (status === undefined || status === 429 || status >= 500)) { turn.onEvent({ type: 'partial', text: '' }); await wait(1500 * 2 ** attempt, turn.signal); continue }
        throw error
      }
    }
  }

  async run(turn: AgentTurn): Promise<AgentResult> {
    const sessionId = turn.sessionId || randomUUID()
    const messages = turn.sessionId ? repair(await this.load(sessionId)) : []
    // The orchestrator starts over with everything the agent has to know.
    if (turn.sessionId && !messages.length) throw new Error('The session of this agent was not found')
    if (!messages.length) messages.push({ role: 'system', content: turn.instructions })
    messages.push({ role: 'user', content: turn.prompt })
    turn.onEvent({ type: 'session', id: sessionId })
    const usage: AgentUsage = { input: 0, output: 0, cached: 0 }
    let last = '', nudged = false
    try {
      for (let step = 0; step < MAX_STEPS; step++) {
        const reply = await this.complete(turn, messages)
        if (reply.usage) { usage.input += reply.usage.input; usage.output += reply.usage.output; usage.cached += reply.usage.cached }
        turn.onEvent({ type: 'partial', text: '' })
        if (reply.text.trim()) { last = reply.text; turn.onEvent({ type: 'text', text: reply.text }) }
        messages.push({ role: 'assistant', content: reply.text || null, ...(reply.calls.length ? { tool_calls: reply.calls } : {}) })
        if (!reply.calls.length) {
          if (!reply.text.trim() && !nudged) { nudged = true; messages.pop(); messages.push({ role: 'user', content: 'Your reply was empty. Continue the task, or state the result.' }); continue }
          if (!reply.text.trim()) return { sessionId, text: last, error: 'The model returned an empty reply', usage }
          if (reply.finish === 'length') return { sessionId, text: last, error: 'The reply was cut off at the model\'s output limit', usage }
          return { sessionId, text: last, error: '', usage }
        }
        for (const call of reply.calls) messages.push({ role: 'tool', tool_call_id: call.id, content: await this.call(turn, call) })
        await this.save(sessionId, messages)
      }
      return { sessionId, text: last, error: `Stopped after ${MAX_STEPS} steps`, usage }
    } finally { await this.save(sessionId, messages).catch(error => console.error('[Agents] Cannot save a session:', error instanceof Error ? error.message : String(error))) }
  }

  private async call(turn: AgentTurn, call: ToolCall): Promise<string> {
    const tool: AgentTool | undefined = turn.tools.find(item => item.name === call.function.name)
    let args: unknown, title = ''
    try { args = JSON.parse(call.function.arguments); title = describeArguments(args) } catch { /* reported below */ }
    turn.onEvent({ type: 'tool', id: call.id, name: call.function.name, title, status: 'running' })
    try {
      if (!tool) throw new Error('Unknown tool. Available: ' + turn.tools.map(item => item.name).join(', '))
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('The arguments are not a JSON object')
      const result = await tool.run(args as Record<string, unknown>, turn.signal)
      turn.onEvent({ type: 'tool', id: call.id, name: call.function.name, title, status: 'completed' })
      return result
    } catch (error) {
      turn.signal.throwIfAborted()
      turn.onEvent({ type: 'tool', id: call.id, name: call.function.name, title, status: 'error' })
      return 'Error: ' + (error instanceof Error ? error.message : String(error))
    }
  }
}

/** A turn that was stopped can leave calls without results, which model APIs refuse. */
export function repair(messages: ChatMessage[]): ChatMessage[] {
  const answered = new Set(messages.filter(message => message.role === 'tool').map(message => message.tool_call_id))
  return messages.flatMap(message => [message, ...(message.tool_calls || []).filter(call => !answered.has(call.id)).map(call => ({ role: 'tool' as const, tool_call_id: call.id, content: 'Stopped before it finished' }))])
}
const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const stop = () => { clearTimeout(timer); reject(signal.reason) }
  const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, ms)
  signal.addEventListener('abort', stop, { once: true })
})
