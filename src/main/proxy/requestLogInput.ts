type UnknownRecord = Record<string, unknown>

const isRecord = (value: unknown): value is UnknownRecord => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/** Text of a Responses message content: a string, or its input_text / text parts joined. */
function responsesContentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const text = content
    .filter(part => isRecord(part) && (part.type === 'input_text' || part.type === 'text') && typeof part.text === 'string')
    .map(part => (part as UnknownRecord).text as string)
    .join(' ')
  return text || undefined
}

/** The last user input of a Responses request body (`input` string, or user message items). */
function responsesUserInput(input: unknown): string | undefined {
  if (typeof input === 'string') return input
  if (!Array.isArray(input)) return undefined
  const message = input.findLast(item => isRecord(item) && item.role === 'user' && (item.type === undefined || item.type === 'message'))
  return isRecord(message) ? responsesContentText(message.content) : undefined
}

/**
 * User input for a request logged by the server's fallback logger (the route did not log it, e.g. a
 * request rejected before dispatch). Completions `prompt`, then Chat / Anthropic / Ollama `messages`
 * (last user message, as JSON), then the OpenAI Responses `input`.
 */
export function fallbackUserInput(request: unknown): string {
  const body = isRecord(request) ? request : undefined
  if (typeof body?.prompt === 'string') return body.prompt
  if (!Array.isArray(body?.messages) && body?.input !== undefined) {
    const text = responsesUserInput(body.input)
    if (text !== undefined) return text
  }
  const messages = Array.isArray(body?.messages) ? body.messages : []
  return JSON.stringify(messages.filter(message => isRecord(message) && message.role === 'user').slice(-1))
}
