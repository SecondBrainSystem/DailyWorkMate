import type { ChatCompletionRequest } from './types.ts'
import { ensureToolCallIds, repairToolPairing } from './protocol/chatRepair.ts'
import { splitThinkTagsInCompletion } from './protocol/thinkTags.ts'

/**
 * Request and response hooks around every dispatched chat completion (free channels and accounts).
 * They must stay pure: return a new object, never mutate the argument.
 */

/**
 * Gives tool calls and results without ids deterministic ones, then repairs the pairing of calls
 * and results (see `protocol/chatRepair.ts`). A request that needs no repair, which includes every
 * request without tool messages, comes back as the very same object.
 */
export function preprocessChatRequest(request: ChatCompletionRequest): ChatCompletionRequest {
  if (!Array.isArray(request?.messages)) return request
  const messages = repairToolPairing(ensureToolCallIds(request.messages))
  return messages === request.messages ? request : { ...request, messages }
}

/**
 * Applied to the body of a successful non-streaming completion before it is returned: a leading
 * `<think>` / `<thought>` block in a message's content moves to `reasoning_content`
 * (see `protocol/thinkTags.ts`). Streams are split in `createValidatedOpenAIStream`.
 */
export function postprocessChatResponse(body: unknown): unknown {
  return splitThinkTagsInCompletion(body)
}
