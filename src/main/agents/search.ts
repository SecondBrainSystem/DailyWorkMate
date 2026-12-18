import { Worker } from 'node:worker_threads'

export interface SearchMatch { file: string; line: number; text: string }

/** Runs in its own thread: an expression from a model can be slow enough to freeze whatever evaluates it. */
const SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads'), fs = require('node:fs')
const { files, pattern, ignoreCase, limit } = workerData
const expression = new RegExp(pattern, ignoreCase ? 'iu' : 'u'), matches = []
for (const file of files) {
  if (matches.length >= limit) break
  try {
    if (fs.statSync(file.path).size > 2 * 1024 * 1024) continue
    const bytes = fs.readFileSync(file.path)
    if (bytes.subarray(0, 4000).includes(0)) continue
    const lines = bytes.toString('utf8').split(/\r?\n/)
    for (let index = 0; index < lines.length && matches.length < limit; index++) if (expression.test(lines[index].slice(0, 4000))) matches.push({ file: file.name, line: index + 1, text: lines[index].slice(0, 600) })
  } catch { /* unreadable or just deleted */ }
}
parentPort.postMessage(matches)
`
export function searchLines(files: Array<{ name: string; path: string }>, pattern: string, ignoreCase: boolean, signal: AbortSignal, timeout = 30000, limit = 3000): Promise<SearchMatch[]> {
  try { new RegExp(pattern, 'u') } catch (error) { return Promise.reject(new Error('Invalid regular expression: ' + (error instanceof Error ? error.message : String(error)))) }
  return new Promise((resolve, reject) => {
    const worker = new Worker(SOURCE, { eval: true, workerData: { files, pattern, ignoreCase, limit } })
    const finish = (settle: () => void) => { clearTimeout(timer); signal.removeEventListener('abort', cancel); void worker.terminate(); settle() }
    const cancel = () => finish(() => reject(new Error('Cancelled')))
    const timer = setTimeout(() => finish(() => reject(new Error('The search took too long; use a simpler expression or a smaller folder'))), timeout)
    signal.addEventListener('abort', cancel, { once: true })
    worker.once('message', (matches: SearchMatch[]) => finish(() => resolve(matches)))
    worker.once('error', error => finish(() => reject(error)))
  })
}
