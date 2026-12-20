import type { IDecoration, IMarker, Terminal } from '@xterm/xterm'

// Marks the words people scan logs for. The idea and the groups are from t8y2/motty (Apache-2.0):
// docs/highlight-rules.md; drawn here with xterm decorations, so the output itself stays unchanged.

export type HighlightKind = 'error' | 'warning' | 'success' | 'address'
const RULES: Array<[HighlightKind, RegExp]> = [
  ['address', /\bhttps?:\/\/[^\s"'<>]+|\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}(?::\d{1,5})?\b/g],
  ['error', /\b(?:error|errors|failed|failure|fatal|panic|denied|refused|exception|traceback|critical|unreachable)\b/gi],
  ['warning', /\b(?:warn|warning|warnings|deprecated|timeout|timed out|retrying|skipped)\b/gi],
  ['success', /\b(?:success|successful|successfully|succeeded|passed|completed|done|ok|active|running|enabled)\b/gi],
]
/** Matches in one line, left to right and without overlaps; the first rule wins. */
export function highlightMatches(line: string): Array<{ kind: HighlightKind; start: number; end: number }> {
  const found: Array<{ kind: HighlightKind; start: number; end: number }> = []
  for (const [kind, pattern] of RULES) for (const match of line.matchAll(pattern)) {
    const start = match.index, end = start + match[0].length
    if (!found.some(item => start < item.end && end > item.start)) found.push({ kind, start, end })
  }
  return found.sort((a, b) => a.start - b.start)
}

/** Highlights what is on screen; lines that scroll away lose their decorations, so long output costs nothing. */
export function enableHighlight(terminal: Terminal, enabled: () => boolean): { refresh: () => void; dispose: () => void } {
  let shown: Array<{ marker: IMarker; decoration: IDecoration }> = [], timer: ReturnType<typeof setTimeout> | undefined
  const clear = () => { for (const item of shown) { item.decoration.dispose(); item.marker.dispose() } shown = [] }
  const colors = (): Record<HighlightKind, string | undefined> => { const theme = terminal.options.theme || {}; return { error: theme.brightRed || '#ff7b86', warning: theme.brightYellow || '#e9c46a', success: theme.brightGreen || '#7fd1a0', address: theme.brightCyan || '#79c0ff' } }
  const draw = () => {
    timer = undefined
    clear()
    const buffer = terminal.buffer.active
    // Full-screen programs colour their own screens.
    if (!enabled() || buffer.type !== 'normal') return
    const palette = colors(), cursor = buffer.baseY + buffer.cursorY
    for (let row = 0; row < terminal.rows; row++) {
      const y = buffer.viewportY + row, line = buffer.getLine(y)
      const text = line?.translateToString(true)
      if (!line || !text) continue
      for (const match of highlightMatches(text)) {
        // Wide characters take two cells: string positions are not columns on such lines.
        let column = 0, position = 0
        while (position < match.start && column < terminal.cols) { const cell = line.getCell(column); position += cell?.getWidth() ? (cell.getChars() || ' ').length : 0; column++ }
        const cell = line.getCell(column)
        if (!cell?.isFgDefault()) continue
        const marker = terminal.registerMarker(y - cursor)
        const decoration = marker && terminal.registerDecoration({ marker, x: column, width: match.end - match.start, foregroundColor: palette[match.kind], layer: 'top' })
        if (marker && decoration) shown.push({ marker, decoration }); else marker?.dispose()
      }
    }
  }
  const schedule = () => { if (!timer && (enabled() || shown.length)) timer = setTimeout(draw, 120) }
  const listeners = [terminal.onWriteParsed(schedule), terminal.onScroll(schedule), terminal.onResize(schedule)]
  return { refresh: schedule, dispose: () => { clearTimeout(timer); for (const listener of listeners) listener.dispose(); clear() } }
}
