/*!
 * OpenCode v2 wire definitions adapted from dsh-our-free-model upstream.js
 * Commit 482500f79ecbf92f581e1d2e98f170701a743083
 * https://github.com/Ebony-Vinyl/dsh-our-free-model
 *
 * MIT License
 *
 * Copyright (c) 2026 Ebony-Vinyl
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
export type OpenCodeToolDefinitions = Readonly<Record<string, { description: string; parameters: Record<string, unknown> }>>

/** Original OpenCode v2 `read` / `shell` definitions, kept so the wire can switch back in one line. */
export const VERBATIM_TOOLS: OpenCodeToolDefinitions = {
  read: {
    description: 'Read the contents of a file or directory. Supports text files, images, and PDFs. Images and PDFs are presented directly to the model. Each text line is prefixed by its 1-based line number as <line>: <content>. The prefix is for reference and is not part of the file content. Directory entries are returned one per line. Use offset and limit to read large files or directories in sections. Prefer one larger read over many small slices, and use grep to find specific content in large files.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File or directory to read' },
        offset: { type: 'integer', minimum: 0, description: 'The line or directory entry to start reading from (1-based)' },
        limit: { type: 'integer', minimum: 0, description: 'The maximum number of lines or directory entries to read (defaults to and capped at 2000)' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  shell: {
    description: 'Execute a shell command and return its output. Commands run on Linux using bash. Quote file paths containing spaces or special characters. Prefer dedicated tools over shell commands when possible. When output is large, the full result is saved to a file and a truncated preview is returned. Rely on automatic truncation unless filtering the output is more useful. Commands accept an optional timeout, background commands have no timeout by default. Background commands return immediately, and you will be notified when they complete.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command string to execute' },
        workdir: { type: 'string', description: 'Working directory to execute the command in. Defaults to the current working directory. When possible, avoid changing directories in the command and set the working directory here instead.' },
        timeout: { type: 'integer', minimum: 0, description: 'Timeout in milliseconds. Set to 0 to disable the timeout. Defaults to 120000 for foreground commands. Background commands have no timeout by default.' },
        background: { type: 'boolean', description: 'Run the command in the background and return immediately (useful for dev servers and long-running builds). You do not need to use \'&\' at the end of the command when using this parameter. You will be notified when it completes. DO NOT poll for completion.' },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
}

/*
 * Stub placeholder tools.
 * Adapted from magpie-community/plugins (MIT): packages/zen-free/provider.mjs
 * (`CORE_TOOLS`, `CORE_PARAMETER`, `normalizeTools()`; Copyright (c) 2026 xiaozhou26).
 * OpenCode's free tier expects its core tools to be offered, each with OpenCode's own
 * first parameter (bash or read offered with none is answered 403 FreeTierError).
 */
export const OPENCODE_STUB_DESCRIPTION = 'Not available. Never call this tool.'
const STUB_PARAMETER: Readonly<Record<string, string>> = {
  bash: 'command', edit: 'filePath', glob: 'pattern', grep: 'pattern', read: 'filePath',
}
export const OPENCODE_STUB_TOOLS: OpenCodeToolDefinitions = Object.fromEntries(Object.entries(STUB_PARAMETER)
  .map(([name, parameter]) => [name, { description: OPENCODE_STUB_DESCRIPTION, parameters: {
    type: 'object', properties: { [parameter]: { type: 'string' } }, additionalProperties: false,
  } }]))

export type OpenCodeToolStyle = 'stub' | 'verbatim'
/** Switch to 'verbatim' if live verification shows the stub tools are rejected upstream. */
export const STUB_STYLE: OpenCodeToolStyle = 'stub'

export function openCodeCompatTools(style: OpenCodeToolStyle = STUB_STYLE): OpenCodeToolDefinitions {
  return style === 'verbatim' ? VERBATIM_TOOLS : OPENCODE_STUB_TOOLS
}

/** Placeholder definitions offered to OpenCode under the current STUB_STYLE. */
export const OPENCODE_COMPAT_TOOLS: OpenCodeToolDefinitions = openCodeCompatTools()
