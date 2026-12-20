import type { ActivityState } from './terminalActivity'

/** How a reply ended while the chat was not on screen; cleared once the chat is shown again. */
export type UnseenReply = 'done' | 'error' | null

/**
 * The assistant chat's state for marks outside the chat (Chat tab, sidebar): a pending approval first,
 * because the reply cannot go on without the user; then a running reply; then an unseen result.
 */
export function assistantActivity({ busy, waiting, unseen }: { busy: boolean; waiting: boolean; unseen: UnseenReply }): ActivityState {
  if (busy && waiting) return 'waiting'
  if (busy) return 'working'
  return unseen ?? 'idle'
}

/** The unseen mark a finished reply leaves: none while the chat is shown, after a stop, or when nothing was added. */
export function unseenReply({ chatShown, aborted, answered, failed }: { chatShown: boolean; aborted: boolean; answered: boolean; failed: boolean }): UnseenReply {
  if (chatShown || aborted || !answered) return null
  return failed ? 'error' : 'done'
}
