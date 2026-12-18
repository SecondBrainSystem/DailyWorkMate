/** Text of a message's content: a string as it is, or the text parts of a content array, one per line. */
export function messageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(part => part?.type === 'text' && part.text).map(part => part.text).join('\n')
}

/** An assistant turn with tool calls: what it said first, then the calls in the provider's text format. */
export function withMessageText(content: unknown, toolCalls: string): string {
  const text = messageText(content)
  return text.trim() ? `${text}\n\n${toolCalls}` : toolCalls
}
