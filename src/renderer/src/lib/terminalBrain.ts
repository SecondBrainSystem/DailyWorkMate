import { jsonSchema, stepCountIs, streamText, tool, type ModelMessage, type ToolSet } from 'ai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { AgentTool } from '../../../shared/companion'
import { BRAIN_TOOLS, type BrainToolName, type SupervisorAPI } from '../../../shared/terminalBrain'
import { INTERNAL_INFERENCE_HEADERS } from '../../../shared/inference'

/** Requests reach the proxy through the main process like every other chat request (see internalInferenceClient). */
export type InternalFetch = (path: string, init?: RequestInit) => Promise<Response>
export interface BrainTurnInput {
  model: string
  system: string
  history: Array<{ role: 'user' | 'assistant'; content: string }>
  prompt: string
  grantId: string
  signal: AbortSignal
  supervisor: Pick<SupervisorAPI, 'call' | 'cancel'>
  fetch: InternalFetch
  /** Delegates file work to the workspace agent and returns its answer; absent without a connected workspace. */
  workspaceAgent?: (task: string, signal: AbortSignal) => Promise<string>
  onText: (text: string) => void
  onReasoning?: (text: string) => void
  onTools: (tools: AgentTool[]) => void
  /** Short labels for tool calls, e.g. "读取 T1". */
  describe: (name: string, input: Record<string, unknown>) => string
  maxSteps?: number
}
export const WORKSPACE_TOOL = 'use_workspace_agent'
const MAX_TOOL_RESULT = 16000
/** Above this much tool output in one turn, older reads are shortened to keep the context small. */
const CONTEXT_BUDGET = 60000

const asText = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value)
const clip = (value: unknown) => { const text = asText(value); return text.length > MAX_TOOL_RESULT ? text.slice(0, MAX_TOOL_RESULT) + '\n…[truncated]' : text }

/** Tool definitions for one turn; every terminal tool runs in the main process under the conversation's grant. */
export function brainTools(input: Pick<BrainTurnInput, 'grantId' | 'supervisor' | 'workspaceAgent' | 'signal'>): ToolSet {
  const tools: ToolSet = {}
  for (const [name, definition] of Object.entries(BRAIN_TOOLS) as Array<[BrainToolName, typeof BRAIN_TOOLS[BrainToolName]]>) {
    tools[name] = tool({
      description: definition.description,
      inputSchema: jsonSchema(definition.parameters as never),
      execute: async (args: unknown, { toolCallId, abortSignal }) => {
        const stop = () => { void input.supervisor.cancel(toolCallId).catch(error => console.error('[Terminal brain] Cancel failed:', error)) }
        abortSignal?.addEventListener('abort', stop, { once: true })
        try { return clip(await input.supervisor.call(input.grantId, name, args, toolCallId)) }
        finally { abortSignal?.removeEventListener('abort', stop) }
      },
    })
  }
  if (input.workspaceAgent) {
    const run = input.workspaceAgent
    tools[WORKSPACE_TOOL] = tool({
      description: 'Ask the workspace agent to read, search or edit files in the connected workspace (or run commands there). Give it a complete task; it returns its answer.',
      inputSchema: jsonSchema({ type: 'object', properties: { task: { type: 'string', minLength: 1, maxLength: 20000 } }, required: ['task'], additionalProperties: false } as never),
      execute: async (args: unknown, { abortSignal }) => clip(await run(String((args as { task?: unknown }).task || ''), abortSignal || input.signal)),
    })
  }
  return tools
}

/** One assistant turn with terminal tools: streams text, keeps the tool list current, and returns the final text. */
export async function runBrainTurn(input: BrainTurnInput): Promise<{ text: string; tools: AgentTool[] }> {
  const provider = createOpenAICompatible({
    name: 'dailyworkmate', baseURL: 'http://dailyworkmate.internal/v1',
    // The internal route accepts only its own headers; AI SDK adds others (User-Agent), which are dropped here.
    fetch: ((url: string | URL | Request, init?: RequestInit) => input.fetch(new URL(typeof url === 'string' ? url : url instanceof URL ? url.href : url.url).pathname,
      { ...init, headers: Object.fromEntries([...new Headers(init?.headers).entries()].filter(([name]) => INTERNAL_INFERENCE_HEADERS.includes(name.toLowerCase()))) })) as typeof fetch,
  })
  let text = '', reasoning = ''
  let tools: AgentTool[] = []
  const setTool = (id: string, change: Partial<AgentTool> & { name?: string }) => {
    const existing = tools.find(item => item.id === id)
    tools = existing ? tools.map(item => item.id === id ? { ...item, ...change } : item) : [...tools, { id, name: change.name || '', status: change.status || 'running', title: change.title || '' }]
    input.onTools(tools)
  }
  const messages: ModelMessage[] = [...input.history.map(message => ({ role: message.role, content: message.content }) as ModelMessage), { role: 'user', content: input.prompt }]
  const result = streamText({
    model: provider.chatModel(input.model),
    system: input.system,
    messages,
    tools: brainTools(input),
    stopWhen: stepCountIs(input.maxSteps ?? 30),
    abortSignal: input.signal,
    // The user picked this model; routing rules must not replace it.
    headers: { 'X-DailyWorkMate-Model-Selection': 'explicit' },
    maxRetries: 0,
    // The error also arrives as an `error` part below and is shown in the chat; AI SDK would print it to the console again.
    onError: () => {},
    prepareStep: ({ messages: current }) => {
      const size = current.reduce((total, message) => total + JSON.stringify(message.content).length, 0)
      if (size <= CONTEXT_BUDGET) return undefined
      // Keep the latest tool results; shorten older ones.
      const lastTool = current.map(message => message.role).lastIndexOf('tool')
      return { messages: current.map((message, index) => message.role !== 'tool' || index >= lastTool - 1 ? message : {
        ...message, content: message.content.map(part => part.type === 'tool-result' ? { ...part, output: { type: 'text' as const, value: '[earlier terminal output omitted to save space; read again if needed]' } } : part),
      } as ModelMessage) }
    },
  })
  for await (const part of result.fullStream) {
    switch (part.type) {
      case 'text-delta': text += part.text; input.onText(text); break
      case 'reasoning-delta': reasoning += part.text; input.onReasoning?.(reasoning); break
      case 'tool-call': setTool(part.toolCallId, { name: part.toolName, status: 'running', title: input.describe(part.toolName, (part.input || {}) as Record<string, unknown>) }); break
      case 'tool-result': setTool(part.toolCallId, { status: 'completed' }); break
      case 'tool-error': setTool(part.toolCallId, { status: 'error' }); break
      case 'error': throw part.error instanceof Error ? part.error : new Error(String((part.error as { message?: string })?.message || part.error))
      default: break
    }
    // A step that only called tools ends its text; separate the next step's text.
    if (part.type === 'finish-step' && text && !text.endsWith('\n\n')) text += '\n\n'
  }
  return { text: text.trim(), tools }
}
