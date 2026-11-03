import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { normalizeModelId } from '../../src/main/catalog/sameModel.ts'

// modelsDev.ts imports Electron for its default cache path; bundle it with a stub `app`.
const root = mkdtempSync(path.join(tmpdir(), 'models-dev-'))
const userData = path.join(root, 'userData')
const output = path.resolve('tmp/qa/models-dev-test.mjs')
const fixture = JSON.parse(readFileSync(path.resolve('tests/fixtures/models-dev-sample.json'), 'utf8'))
let api: typeof import('../../src/main/catalog/modelsDev.ts')

before(async () => {
  mkdirSync(path.dirname(output), { recursive: true })
  await build({
    entryPoints: [path.resolve('src/main/catalog/modelsDev.ts')], outfile: output, bundle: true, format: 'esm', platform: 'node', packages: 'external',
    plugins: [{ name: 'electron-stub', setup(b) {
      b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: `export const app = { getPath: () => ${JSON.stringify(userData)} }`, loader: 'js' }))
    } }],
  })
  api = await import(pathToFileURL(output).href)
})
after(() => { rmSync(output, { force: true }); rmSync(root, { recursive: true, force: true }) })

type FetchCall = { url: string; init?: RequestInit }
function server(body: () => unknown = () => fixture) {
  const calls: FetchCall[] = []
  let failure: 'network' | 'http' | null = null
  const fetcher = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    if (failure === 'network') throw new TypeError('fetch failed')
    if (failure === 'http') return new Response('nope', { status: 500 })
    return new Response(JSON.stringify(body()), { headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return { calls, fetcher, fail(kind: 'network' | 'http' | null) { failure = kind } }
}

function quietWarnings(t: { after(fn: () => void): void }) {
  const warn = console.warn
  const messages: string[] = []
  console.warn = (...args: unknown[]) => { messages.push(args.map(String).join(' ')) }
  t.after(() => { console.warn = warn })
  return messages
}

test('normalizeModelId lowercases and strips :free, vendor prefix, date snapshots and . / _ spellings', () => {
  const cases: [string, string][] = [
    ['Claude-Sonnet-4-20250514', 'claude-sonnet-4'],
    ['anthropic/claude-sonnet-4-2025-05-14', 'claude-sonnet-4'],
    ['claude-opus-4@20250514', 'claude-opus-4'],
    ['deepseek/deepseek-r1:free', 'deepseek-r1'],
    ['GPT-4.1_mini', 'gpt-4-1-mini'],
    ['claude-opus-4.5', 'claude-opus-4-5'],
    ['  Qwen3-Coder  ', 'qwen3-coder'],
    ['accounts/fireworks/models/x', 'fireworks/models/x'],
    // Kept: a four-digit release, a variant after ":", a non-date eight-digit number.
    ['qwen3-coder-2507', 'qwen3-coder-2507'],
    ['model:batch', 'model:batch'],
    ['model-12345678', 'model-12345678'],
  ]
  for (const [input, expected] of cases) assert.equal(normalizeModelId(input), expected, input)
  assert.equal(api.normalizeModelId('A/B.C'), 'b-c', 're-exported from modelsDev')
})

test('lookup matches exact id, then the part after "/", then the normalised id, honouring catalogIds', async () => {
  const { fetcher } = server()
  const catalog = new api.ModelsDevCatalog({ fetch: fetcher, now: () => 1_000 })
  assert.equal(catalog.lookup('gpt-4o'), undefined, 'nothing before the first refresh without a cache')
  assert.deepEqual(await catalog.refresh(), { updatedAt: 1_000, stale: false })

  const sonnet = catalog.lookup('claude-sonnet-4-20250514')
  assert.deepEqual(sonnet, { id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4', contextLimit: 200000, outputLimit: 64000, vision: true,
    reasoning: true, toolCall: true, temperature: true, free: false, releaseDate: '2025-05-22' })
  assert.equal(Object.hasOwn(sonnet!, 'cost'), false, 'prices are never exposed (D3)')

  // Level 1, exact, in the requested provider.
  assert.equal(catalog.lookup('openai/gpt-4o', ['openrouter'])?.contextLimit, 64000)
  // Level 2, the part after "/": a bare id finds openrouter's prefixed one, and a prefixed id finds a bare one.
  assert.equal(catalog.lookup('gpt-4o', ['openrouter'])?.contextLimit, 64000)
  assert.equal(catalog.lookup('azure/gpt-4o', ['openai'])?.contextLimit, 128000)
  // Level 3, normalised.
  assert.equal(catalog.lookup('claude-sonnet-4', ['anthropic'])?.id, 'claude-sonnet-4-20250514')
  assert.equal(catalog.lookup('GPT-4.1-Mini', ['openai'])?.id, 'gpt-4.1-mini')
  assert.equal(catalog.lookup('deepseek-r1', ['openrouter'])?.id, 'deepseek/deepseek-r1:free')
  // catalogIds restricts the search, in the order given.
  assert.equal(catalog.lookup('deepseek-reasoner', ['openrouter']), undefined)
  assert.equal(catalog.lookup('gpt-4o', ['unknown']), undefined)
  assert.equal(catalog.lookup('azure/gpt-4o', ['openrouter', 'openai'])?.contextLimit, 64000)
  assert.equal(catalog.lookup('azure/gpt-4o', ['openai', 'openrouter'])?.contextLimit, 128000)
  // An exact hit in a later provider beats a looser hit in an earlier one.
  assert.equal(catalog.lookup('gpt-4o', ['openrouter', 'openai'])?.contextLimit, 128000)
  assert.equal(catalog.lookup('openai/gpt-4o', ['openai', 'openrouter'])?.contextLimit, 64000)

  // Without catalogIds the provider named by the prefix is tried first, then all providers.
  assert.equal(catalog.lookup('openai/gpt-4o')?.contextLimit, 128000)
  assert.equal(catalog.lookup('gpt-4o')?.contextLimit, 128000)
  assert.equal(catalog.lookup('deepseek-reasoner')?.temperature, false)
  assert.equal(catalog.lookup('somevendor/claude-sonnet-4-2025-05-14')?.id, 'claude-sonnet-4-20250514')

  // Invalid providers and ids are ignored; results are copies.
  assert.equal(catalog.lookup('x'), undefined)
  assert.equal(catalog.lookup(''), undefined)
  assert.equal(catalog.lookup('a'.repeat(400)), undefined)
  const copy = catalog.lookup('gpt-4o')!
  copy.contextLimit = 1
  assert.equal(catalog.lookup('gpt-4o')?.contextLimit, 128000)
})

test('free requires every listed price, including cache and tiered prices, to be zero; deprecated is mapped', async () => {
  const catalog = new api.ModelsDevCatalog({ fetch: server().fetcher, now: () => 1 })
  await catalog.refresh()
  assert.equal(catalog.lookup('big-pickle')?.free, true)
  assert.equal(catalog.lookup('deepseek/deepseek-r1:free')?.free, true, 'cache prices may be absent')
  assert.equal(catalog.lookup('qwen/qwen3-coder')?.free, false, 'a nonzero cache read price is not free')
  assert.equal(catalog.lookup('google/gemini-tiered')?.free, false, 'a nonzero context tier is not free')
  assert.equal(catalog.lookup('gpt-4o')?.free, false)
  assert.equal(catalog.lookup('gpt-4.1-mini')?.free, false, 'an upstream "free" field is ignored; only prices decide')
  for (const id of ['big-pickle', 'qwen/qwen3-coder', 'gpt-4o']) assert.equal(Object.hasOwn(catalog.lookup(id)!, 'cost'), false, id)
  const haiku = catalog.lookup('claude-3-5-haiku-20241022')!
  assert.equal(haiku.deprecated, true)
  assert.equal(haiku.reasoning, false)
  assert.equal(catalog.lookup('gpt-4o')?.deprecated, undefined)
  assert.equal(catalog.lookup('google/gemini-tiered')?.vision, undefined, 'unknown modalities stay unknown')
})

test('refresh uses a 24 hour cache, waits 60 seconds after a failure, keeps old data and coalesces requests', async (t) => {
  const warnings = quietWarnings(t)
  let now = 10_000
  const { calls, fetcher, fail } = server()
  const catalog = new api.ModelsDevCatalog({ fetch: fetcher, now: () => now })

  const [first, second] = await Promise.all([catalog.refresh(), catalog.refresh()])
  assert.deepEqual(first, second)
  assert.equal(calls.length, 1, 'concurrent refreshes share one request')
  assert.equal(calls[0].url, 'https://models.dev/api.json')
  assert.equal(calls[0].init?.redirect, 'error')
  assert.ok(calls[0].init?.signal instanceof AbortSignal)

  now += api.MODELS_DEV_TTL - 1
  assert.deepEqual(await catalog.refresh(), { updatedAt: 10_000, stale: false })
  assert.equal(calls.length, 1, 'fresh within 24 hours')

  now += 1
  fail('http')
  const failed = await catalog.refresh()
  assert.equal(calls.length, 2)
  assert.equal(failed.stale, true)
  assert.equal(failed.updatedAt, 10_000)
  assert.match(failed.error ?? '', /HTTP 500/)
  assert.match(failed.error ?? '', / \/ /, 'bilingual message')
  assert.equal(catalog.lookup('gpt-4o')?.contextLimit, 128000, 'stale data is still served')

  fail(null)
  now += api.MODELS_DEV_RETRY_AFTER - 1
  assert.equal((await catalog.refresh()).error, failed.error)
  assert.equal(calls.length, 2, 'no retry within 60 seconds of a failure')

  now += 1
  fail('network')
  assert.match((await catalog.refresh()).error ?? '', /models\.dev/)
  assert.equal(calls.length, 3)
  fail(null)
  assert.deepEqual(await catalog.refresh(true), { updatedAt: now, stale: false }, 'force skips the cool-down')
  assert.equal(calls.length, 4)
  assert.ok(warnings.some(message => message.includes('refresh failed')), 'failures are logged')
})

test('catalog is written to disk atomically and read back by a new instance', async (t) => {
  quietWarnings(t)
  const dir = mkdtempSync(path.join(root, 'cache-'))
  const cachePath = path.join(dir, 'nested', 'models-dev.json')
  const { fetcher } = server()
  await new api.ModelsDevCatalog({ fetch: fetcher, now: () => 5_000, cachePath }).refresh()
  assert.deepEqual(readdirSync(path.dirname(cachePath)), ['models-dev.json'], 'no temporary files are left')
  const saved = JSON.parse(readFileSync(cachePath, 'utf8'))
  assert.equal(saved.version, 1)
  assert.equal(saved.catalog['../evil'], undefined)
  assert.doesNotMatch(readFileSync(cachePath, 'utf8'), /"cost"|cache_read|cache_write/, 'no prices are written to disk')
  assert.equal(saved.catalog.opencode.models['big-pickle'].free, true)
  assert.equal(saved.catalog.openai.models['gpt-4.1-mini'].free, false)

  const offline = server()
  offline.fail('network')
  const reopened = new api.ModelsDevCatalog({ fetch: offline.fetcher, now: () => 6_000, cachePath })
  // lookup never reads the disk itself: it starts the read and answers "unknown" until it is done.
  assert.equal(reopened.lookup('claude-sonnet-4'), undefined, 'the first lookup does not block on the disk')
  await Promise.all([reopened.load(), reopened.load()])
  assert.equal(reopened.lookup('claude-sonnet-4')?.contextLimit, 200000, 'the disk cache is loaded in the background')
  assert.equal(reopened.lookup('qwen/qwen3-coder')?.free, false, 'free is read back from the cache')
  assert.equal(reopened.lookup('big-pickle')?.free, true)
  assert.equal(reopened.lookup('google/gemini-tiered')?.free, false)
  assert.equal(Object.hasOwn(reopened.lookup('big-pickle')!, 'cost'), false)
  assert.deepEqual(await reopened.refresh(), { updatedAt: 5_000, stale: false })
  assert.equal(offline.calls.length, 0, 'a fresh disk cache needs no request')

  // Expired disk cache: refresh is attempted, and the old data stays when it fails.
  const expired = new api.ModelsDevCatalog({ fetch: offline.fetcher, now: () => 5_000 + api.MODELS_DEV_TTL, cachePath })
  const result = await expired.refresh()
  assert.equal(result.stale, true)
  assert.equal(result.updatedAt, 5_000)
  assert.equal(offline.calls.length, 1)
  assert.equal(expired.lookup('gpt-4o')?.contextLimit, 128000)
})

test('invalid, future-dated or unreadable cache files are ignored with a warning', async (t) => {
  const warnings = quietWarnings(t)
  const dir = mkdtempSync(path.join(root, 'bad-cache-'))
  const garbage = path.join(dir, 'garbage.json')
  writeFileSync(garbage, '{not json')
  const loaded = async (catalog: InstanceType<typeof api.ModelsDevCatalog>) => { await catalog.load(); return catalog }
  assert.equal((await loaded(new api.ModelsDevCatalog({ cachePath: garbage, fetch: server().fetcher }))).lookup('gpt-4o'), undefined)
  const future = path.join(dir, 'future.json')
  writeFileSync(future, JSON.stringify({ version: 1, updatedAt: 9_999, catalog: fixture }))
  assert.equal((await loaded(new api.ModelsDevCatalog({ cachePath: future, now: () => 1_000, fetch: server().fetcher }))).lookup('gpt-4o'), undefined)
  assert.equal(warnings.length, 2)
  assert.equal((await loaded(new api.ModelsDevCatalog({ cachePath: path.join(dir, 'missing.json'), fetch: server().fetcher }))).lookup('gpt-4o'), undefined)
  assert.equal(warnings.length, 2, 'a missing cache is not an error')
})

test('responses over 24 MiB are rejected, by header or while streaming, and bad catalogs report an error', async (t) => {
  quietWarnings(t)
  const big = (async () => new Response('{}', { headers: { 'content-length': String(api.MODELS_DEV_MAX_BYTES + 1) } })) as unknown as typeof fetch
  const byHeader = await new api.ModelsDevCatalog({ fetch: big, now: () => 1 }).refresh()
  assert.match(byHeader.error ?? '', /24 MiB/)
  assert.equal(byHeader.updatedAt, null)

  let sent = 0
  const chunk = new Uint8Array(1024 * 1024)
  const streaming = (async () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) { if (sent >= 30) controller.close(); else { sent++; controller.enqueue(chunk) } },
  }))) as unknown as typeof fetch
  const byStream = await new api.ModelsDevCatalog({ fetch: streaming, now: () => 1 }).refresh()
  assert.match(byStream.error ?? '', /24 MiB/)
  assert.ok(sent <= 26, 'reading stops soon after the limit')

  const empty = await new api.ModelsDevCatalog({ fetch: server(() => ({ x: { models: {} } })).fetcher, now: () => 1 }).refresh()
  assert.match(empty.error ?? '', /no usable models/)
  const notJson = (async () => new Response('<html>')) as unknown as typeof fetch
  assert.match((await new api.ModelsDevCatalog({ fetch: notJson, now: () => 1 }).refresh()).error ?? '', /JSON/)
})

test('the application catalog keeps its cache under userData/catalog/models-dev.json', async () => {
  const cachePath = path.join(userData, 'catalog', 'models-dev.json')
  assert.equal(existsSync(cachePath), false)
  await new api.ModelsDevCatalog({ fetch: server().fetcher, now: () => Date.now(), cachePath }).refresh()
  await api.modelsDevCatalog.load()
  assert.equal(api.modelsDevCatalog.lookup('big-pickle')?.free, true)
})
