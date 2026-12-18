import { build } from 'esbuild'
import { mkdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)
// Any property, call or construction of this value yields the value again.
const anything = new Proxy(function () {}, {
  get: (_target, key) => key === 'then' || typeof key === 'symbol' ? undefined : anything, apply: () => anything, construct: () => anything,
})
/** An object of which only `members` matter to the test. */
export const partial = members => Object.assign(Object.create(anything), members)
let loads = 0

/**
 * Bundle a main-process module and load it with stand-ins: `stubs` maps import paths as written in the source
 * (and 'electron') to objects. `isolate` also replaces every other relative import of the entry, except those in `keep`.
 * `as` holds process values (see withProcess) for code that reads them while loading; esbuild needs the real ones.
 */
export async function loadMain(entry, stubs, { isolate = false, keep = [], as = {} } = {}) {
  const key = '__mainStubs' + process.pid + '_' + ++loads
  const output = path.resolve('tmp/qa', key + '.cjs')
  const source = path.resolve(entry)
  globalThis[key] = { ...stubs }
  await mkdir(path.dirname(output), { recursive: true })
  await build({ entryPoints: [source], outfile: output, bundle: true, platform: 'node', format: 'cjs', packages: 'external', logLevel: 'error',
    plugins: [{ name: 'stubs', setup(builder) {
      builder.onResolve({ filter: /.*/ }, ({ path: request, importer }) => {
        const unlisted = isolate && path.resolve(importer) === source && request.startsWith('.') && !keep.includes(request)
        if (unlisted && !(request in stubs)) globalThis[key][request] = Object.create(anything)
        return request in globalThis[key] ? { path: request, namespace: 'stub' } : undefined
      })
      builder.onLoad({ filter: /.*/, namespace: 'stub' }, ({ path: request }) => ({ contents: `module.exports = globalThis[${JSON.stringify(key)}][${JSON.stringify(request)}]` }))
    } }] })
  try { return await withProcess(as, () => require(output)) } finally { await rm(output, { force: true }) }
}

/** Run with another platform or executable path, as the process on that system would see them. */
export async function withProcess(values, work) {
  const original = Object.fromEntries(Object.keys(values).map(name => [name, Object.getOwnPropertyDescriptor(process, name)]))
  for (const [name, value] of Object.entries(values)) Object.defineProperty(process, name, { ...original[name], value })
  try { return await work() } finally { for (const [name, descriptor] of Object.entries(original)) Object.defineProperty(process, name, descriptor) }
}

/** Set environment variables (undefined removes one) for the duration of a test. */
export function useEnvironment(t, values) {
  const original = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]))
  const apply = entries => { for (const [name, value] of Object.entries(entries)) { if (value === undefined) delete process.env[name]; else process.env[name] = value } }
  apply(values)
  t.after(() => apply(original))
}
