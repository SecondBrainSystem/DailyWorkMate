export interface TerminalSnippet { id: string; name: string; command: string; group: string; /** Press Enter after inserting it. */ run: boolean }
const KEY = 'dailyworkmate.terminal.snippets', EVENT = 'dailyworkmate:terminal-snippets'
const MAX_SNIPPETS = 500, MAX_COMMAND = 20000

export function validateSnippet(value: Partial<TerminalSnippet>): TerminalSnippet {
  const text = (input: unknown, limit: number) => typeof input === 'string' ? input.slice(0, limit) : ''
  const command = text(value.command, MAX_COMMAND).replace(/\r\n?/g, '\n').replace(/\n+$/, '')
  if (!command.trim()) throw new Error('请填写命令。 / Enter a command.')
  return { id: text(value.id, 64) || crypto.randomUUID(), name: text(value.name, 80).trim() || command.split('\n')[0].slice(0, 60), command, group: text(value.group, 40).trim(), run: value.run !== false }
}
export function readSnippets(): TerminalSnippet[] {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || '[]')
    return Array.isArray(saved) ? saved.flatMap(item => { try { return [validateSnippet(item)] } catch { return [] } }) : []
  } catch { return [] }
}
function write(snippets: TerminalSnippet[]) { localStorage.setItem(KEY, JSON.stringify(snippets)); window.dispatchEvent(new CustomEvent(EVENT)) }
export function saveSnippet(value: Partial<TerminalSnippet>): TerminalSnippet {
  const snippet = validateSnippet(value), snippets = readSnippets(), existing = snippets.some(item => item.id === snippet.id)
  if (!existing && snippets.length >= MAX_SNIPPETS) throw new Error('At most ' + MAX_SNIPPETS + ' snippets can be saved')
  write(existing ? snippets.map(item => item.id === snippet.id ? snippet : item) : [...snippets, snippet])
  return snippet
}
export const removeSnippet = (id: string) => write(readSnippets().filter(item => item.id !== id))
export function onSnippets(apply: () => void): () => void {
  const storage = (event: StorageEvent) => { if (event.key === KEY) apply() }
  window.addEventListener(EVENT, apply); window.addEventListener('storage', storage)
  return () => { window.removeEventListener(EVENT, apply); window.removeEventListener('storage', storage) }
}
/** Text typed into a terminal: each line is entered the way the Enter key would do it. */
export const typedText = (command: string, run: boolean) => command.replace(/\n/g, '\r') + (run ? '\r' : '')
