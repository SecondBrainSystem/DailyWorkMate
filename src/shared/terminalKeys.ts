/*!
 * Key names to terminal input sequences, adapted from terminal-mcp src/utils/keys.ts
 * https://github.com/elleryfamilia/terminal-mcp
 *
 * MIT License. Copyright (c) 2026 Ellery Familia.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
 * documentation files (the "Software"), to deal in the Software without restriction, including without limitation
 * the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and
 * to permit persons to whom the Software is furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in all copies or substantial portions
 * of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED.
 *
 * Changed: a fixed set of names the supervisor exposes, and arrows follow application cursor mode (DECCKM).
 */
export const TERMINAL_KEYS = ['enter', 'escape', 'tab', 'backspace', 'space', 'up', 'down', 'left', 'right', 'ctrl+c', 'ctrl+d',
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'y', 'n'] as const
export type TerminalKey = typeof TERMINAL_KEYS[number]

const FIXED: Partial<Record<TerminalKey, string>> = { enter: '\r', escape: '\x1b', tab: '\t', backspace: '\x7f', space: ' ', 'ctrl+c': '\x03', 'ctrl+d': '\x04' }
const ARROWS: Partial<Record<TerminalKey, string>> = { up: 'A', down: 'B', right: 'C', left: 'D' }

export const isTerminalKey = (value: unknown): value is TerminalKey => typeof value === 'string' && (TERMINAL_KEYS as readonly string[]).includes(value)

/** Programs that switched on application cursor keys expect `ESC O A` for the up arrow instead of `ESC [ A`. */
export function keySequence(key: TerminalKey, applicationCursor: boolean): string {
  const arrow = ARROWS[key]
  if (arrow) return (applicationCursor ? '\x1bO' : '\x1b[') + arrow
  return FIXED[key] ?? key
}
