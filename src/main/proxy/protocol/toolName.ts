/**
 * Some OpenAI-compatible upstreams repeat the whole tool name in every delta, others send it
 * cumulatively or in pieces. Append only a piece that is genuinely new.
 */
export function mergeToolName(previous: string, piece: string): string {
  if (!previous) return piece
  if (!piece || piece === previous || previous.startsWith(piece)) return previous
  if (piece.startsWith(previous)) return piece
  return previous + piece
}
