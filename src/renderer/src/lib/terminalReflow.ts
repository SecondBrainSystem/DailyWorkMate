import type { IBufferLine, Terminal } from '@xterm/xterm'

// Windows shells draw through ConPTY, which keeps only the visible screen and re-wraps it by itself after a
// resize, without telling the terminal. xterm re-wraps too, but anchors the screen at the bottom of its history
// while ConPTY starts at the top of what it still has. From then on both disagree about the cursor's row and the
// shell draws over older output. `conptyCursorRow` predicts ConPTY's row, `resizeLikeConpty` moves xterm's
// screen there.

const textLength = (line: IBufferLine | undefined, cols: number): number => {
  if (!line) return 0
  let end = Math.min(line.length, cols)
  while (end > 0 && !line.getCell(end - 1)?.getChars() && line.getCell(end - 1)?.getWidth() !== 0) end--
  return end
}
/** How many rows `cells` (the widths of a line's characters) take, and the row of the cell at `cursor`. */
function wrap(widths: readonly number[], cols: number, cursor: number): { rows: number; cursorRow: number } {
  let row = 0, column = 0, cell = 0, cursorRow = -1
  for (const width of widths) {
    if (column + width > cols) { row++; column = 0 }
    if (cursorRow < 0 && cell >= cursor) cursorRow = row
    column += width; cell += width
  }
  if (cursorRow < 0) {
    // Behind the text: empty cells up to the cursor wrap as well.
    const behind = column + Math.max(0, cursor - cell)
    cursorRow = row + Math.floor(behind / cols)
  }
  return { rows: Math.max(row, cursorRow) + 1, cursorRow }
}

/** The row ConPTY's cursor is on after it changed from the terminal's current size to `cols` × `rows`. */
export function conptyCursorRow(terminal: Pick<Terminal, 'buffer' | 'cols' | 'rows'>, cols: number, rows: number): number {
  const buffer = terminal.buffer.active, top = buffer.baseY
  let last = buffer.cursorY
  for (let row = terminal.rows - 1; row > last; row--) if (textLength(buffer.getLine(top + row), terminal.cols)) { last = row; break }
  let used = 0, cursorRow = 0
  for (let row = 0; row <= last;) {
    const widths: number[] = []
    let cells = 0, cursor = -1, next = row
    for (; next <= last && (next === row || buffer.getLine(top + next)?.isWrapped); next++) {
      const line = buffer.getLine(top + next), continues = next < last && !!buffer.getLine(top + next + 1)?.isWrapped
      if (next === buffer.cursorY) cursor = cells + buffer.cursorX
      const end = continues ? terminal.cols : textLength(line, terminal.cols)
      for (let column = 0; column < end; column++) {
        const width = line?.getCell(column)?.getWidth() ?? 1
        if (width) { widths.push(width); cells += width }
      }
    }
    const size = wrap(widths, cols, cursor)
    if (cursor >= 0) cursorRow = used + size.cursorRow
    used += cursor >= 0 ? size.rows : wrap(widths, cols, 0).rows
    row = next
  }
  return Math.min(rows - 1, Math.max(0, cursorRow - Math.max(0, used - rows)))
}

interface InternalBuffer { ybase: number; ydisp: number; y: number; lines: { length: number; maxLength: number; get: (index: number) => { getTrimmedLength: () => number } | undefined; pop: () => unknown } }
/** Resizes a terminal whose output comes from ConPTY and keeps both screens on the same row. */
export function resizeLikeConpty(terminal: Terminal, cols: number, rows: number) {
  if (terminal.cols === cols && terminal.rows === rows) return
  // Full-screen programs draw their whole screen again.
  const target = terminal.buffer.active.type === 'normal' ? conptyCursorRow(terminal, cols, rows) : undefined
  terminal.resize(cols, rows)
  const buffer = terminal.buffer.active
  if (target === undefined || buffer.type !== 'normal') return
  const lower = buffer.cursorY - target
  if (lower > 0) {
    // New lines at the bottom push the top of the screen into the history.
    terminal.write(`\x1b[${rows};1H` + '\n'.repeat(lower) + `\x1b[${target + 1};${Math.min(buffer.cursorX, cols - 1) + 1}H`)
  } else if (lower < 0) {
    // Bring lines back from the history in place of empty ones below. No escape sequence does this.
    const inner = (terminal as unknown as { _core?: { buffer?: InternalBuffer } })._core?.buffer
    if (!inner?.lines || typeof inner.ybase !== 'number' || typeof inner.lines.pop !== 'function') return
    let back = Math.min(-lower, inner.ybase)
    for (; back > 0 && inner.lines.length > inner.ybase + inner.y + 1 && !inner.lines.get(inner.lines.length - 1)?.getTrimmedLength(); back--) { inner.lines.pop(); inner.ybase--; inner.y++; if (inner.ydisp > inner.ybase) inner.ydisp = inner.ybase }
    terminal.refresh(0, terminal.rows - 1)
  }
}
