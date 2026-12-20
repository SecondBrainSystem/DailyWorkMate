import type { AgentEntry } from './orchestration.ts'

/**
 * The built-in agent in a Work tab of its own: the user talks to it directly, as to Claude Code in a terminal. It works
 * in the session's folders (also on a server) with the app's file tools; commands wait for the user's yes.
 */
export interface DirectAgentInput {
  /** The Work session. */
  session: string
  workspaceId: string
  groupId: string
  accessScope: 'group' | 'folder'
  relativePath: string
  /** A model of this application, or the model the global routing forces. */
  account: 'app' | 'global'
  model: string
  /** The conversation to continue; '' starts one. */
  sessionId: string
  message: string
}
export type DirectAgentStatus = 'idle' | 'running' | 'done' | 'failed' | 'stopped'
export interface DirectAgentState {
  status: DirectAgentStatus
  entries: AgentEntry[]
  sessionId: string
  error: string
  /** A command waiting for the user's yes or no. */
  approval?: { id: string; command: string; folder: string }
}
export interface DirectAgentAPI {
  state: (session: string) => Promise<DirectAgentState>
  send: (input: DirectAgentInput) => Promise<DirectAgentState>
  stop: (session: string) => Promise<void>
  answer: (session: string, id: string, allow: boolean) => Promise<void>
  /** What a saved conversation said, for a tab opened again after a restart. */
  history: (sessionId: string) => Promise<AgentEntry[]>
  /** The tab closed: its turn stops and the agent is forgotten (the conversation stays saved). */
  close: (session: string) => Promise<void>
  onChange: (listener: (session: string) => void) => () => void
}

export const MAX_DIRECT_MESSAGE = 100000
const text = (value: unknown, name: string, limit: number) => {
  if (typeof value !== 'string' || value.length > limit) throw new Error('Invalid ' + name)
  return value
}
export function readDirectAgentInput(value: unknown): DirectAgentInput {
  const input = value as Record<string, unknown> | null
  if (!input || typeof input !== 'object') throw new Error('Invalid agent request')
  const session = text(input.session, 'Work session', 80), model = text(input.model ?? '', 'model', 300).trim(), sessionId = text(input.sessionId ?? '', 'agent session', 80)
  if (!session) throw new Error('Invalid Work session')
  if (sessionId && !/^[0-9a-f-]{36}$/.test(sessionId)) throw new Error('Invalid agent session')
  const account = input.account === 'global' ? 'global' : 'app'
  if (account === 'app' && !model) throw new Error('请选择模型。 / Choose a model.')
  if (/[\u0000-\u001f\u007f]/.test(model)) throw new Error('Invalid model')
  const message = text(input.message, 'message', MAX_DIRECT_MESSAGE)
  if (!message.trim()) throw new Error('The message is empty')
  return { session, workspaceId: text(input.workspaceId, 'folder', 80), groupId: text(input.groupId ?? '', 'group', 80), accessScope: input.accessScope === 'folder' ? 'folder' : 'group',
    relativePath: text(input.relativePath ?? '', 'path', 4096), account, model: account === 'global' ? '' : model, sessionId, message }
}
