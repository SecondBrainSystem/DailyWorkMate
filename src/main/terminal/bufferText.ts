/*!
 * Logical-line extraction adapted from Gemini CLI `getFullBufferText` / `findLastContentLine`
 * packages/core/src/services/shellExecutionService.ts
 * https://github.com/google-gemini/gemini-cli
 *
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 *
 * Changed: returns logical lines for a line range instead of one string, so callers can take a tail.
 */
export interface BufferLineLike { readonly isWrapped: boolean; translateToString(trimRight?: boolean): string }
export interface BufferLike { readonly length: number; getLine(y: number): BufferLineLike | undefined }

/** Index of the last line with visible text at or after `start`; -1 when there is none. */
export function lastContentLine(buffer: BufferLike, start = 0): number {
  for (let index = buffer.length - 1; index >= start; index--) {
    if (buffer.getLine(index)?.translateToString(true).length) return index
  }
  return -1
}

/**
 * Rows `start`..`end` (inclusive) as logical lines: a row continued by soft wrapping (`isWrapped` on the next row)
 * keeps its trailing spaces and is joined with its continuation, so a long command or path stays one line.
 */
export function logicalLines(buffer: BufferLike, start: number, end: number): string[] {
  const lines: string[] = []
  let chunks: string[] = []
  for (let index = Math.max(0, start); index <= end; index++) {
    const line = buffer.getLine(index)
    const continued = index + 1 <= end && !!buffer.getLine(index + 1)?.isWrapped
    chunks.push(line ? line.translateToString(!continued) : '')
    if (!continued) { lines.push(chunks.join('')); chunks = [] }
  }
  if (chunks.length) lines.push(chunks.join(''))
  return lines
}
