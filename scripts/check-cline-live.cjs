// Explicit live check of the Cline free-model preset (WP18). It spends free allowance: one
// non-streamed and one streamed request to one Cline free model, through this project's real
// /v1/chat/completions route (middleware → route → dispatch → forwarder). Retries are off, so each
// request reaches Cline exactly once. The key check of the add flow is not run (it would spend a
// third request).
//
//   CLINE_API_KEY=<key> node scripts/check-cline-live.cjs [--model <free model id>] [--base-url <url>]
//
// --base-url replaces https://api.cline.bot/api/v1 (for a dry run against a local mock).
//
// The key is read from CLINE_API_KEY only and is never printed: every console line and the report
// are scrubbed of it. Evidence goes to tmp/qa/cline-live-<time>/report.json.
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const crypto = require('node:crypto')
const util = require('node:util')
const { build } = require('esbuild')

const KEY = (process.env.CLINE_API_KEY || '').trim()
const redact = value => KEY ? String(value).split(KEY).join('[redacted]') : String(value)
for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
  const write = console[level].bind(console)
  console[level] = (...args) => write(redact(util.format(...args)))
}
process.on('uncaughtException', error => { console.error(error && error.stack || error); process.exit(1) })
process.on('unhandledRejection', error => { console.error(error && error.stack || error); process.exit(1) })

if (!KEY) {
  console.error('CLINE_API_KEY is not set. Get a key at https://app.cline.bot and run: CLINE_API_KEY=<key> node scripts/check-cline-live.cjs')
  process.exit(1)
}
const argument = name => { const index = process.argv.indexOf(name); return index > 0 ? process.argv[index + 1] : undefined }
const requestedModel = argument('--model')
const baseUrlArg = argument('--base-url')

const root = path.resolve(__dirname, '..')
const output = path.join(root, 'tmp', 'qa', 'cline-live-' + Date.now())
fs.mkdirSync(output, { recursive: true })
const bundle = path.join(output, 'proxy.cjs')
// Real public middleware, routes, dispatch and forwarder; only Electron, storage and management are isolated.
const buildProxy = () => build({
  stdin: { contents: `export { ProxyServer } from './src/main/proxy/server.ts';
    export { state } from './src/main/store/store';
    export { listApiModels, withClientHeaders } from './src/main/providers/apiProviders.ts';
    export { apiPreset } from './src/shared/apiProviders.ts';`, resolveDir: root },
  outfile: bundle, bundle: true, platform: 'node', format: 'cjs', packages: 'external', logLevel: 'error',
  plugins: [{ name: 'isolate-cline-live', setup(builder) {
    builder.onResolve({ filter: /(?:^electron$|\/store\/store(?:\.ts)?$|^\.\/routes\/management$)/ }, args => ({
      path: args.path === 'electron' ? 'electron' : args.path.endsWith('/management') ? 'management' : 'store', namespace: 'qa',
    }))
    builder.onLoad({ filter: /.*/, namespace: 'qa' }, args => ({ resolveDir: root, contents: {
      electron: `export const app = {isPackaged:false,getVersion:()=> 'QA'}; export const net = {}; export const shell = {}; export const BrowserWindow = { getAllWindows:()=>[] };`,
      management: 'export default []',
      store: `import { DEFAULT_CONFIG } from './src/main/store/types.ts';
        export const state = { config:{...DEFAULT_CONFIG}, providers:[], accounts:[], logs:[] };
        export const storeManager = {
          getConfig:()=>state.config,getSessionConfig:()=>DEFAULT_CONFIG.sessionConfig,
          getProviders:()=>state.providers,getEffectiveModels:id=>(state.providers.find(p=>p.id===id)?.supportedModels||[]).map(id=>({displayName:id,actualModelId:id})),
          getAccountsByProviderId:id=>state.accounts.filter(a=>a.providerId===id),
          getAccountById:id=>state.accounts.find(a=>a.id===id),
          recordApiKeyUsage:()=>{},recordRequestInStats:()=>{},recordTokenUsage:()=>{},recordAccountUsage:()=>{},updateProvider:()=>null,
          addLog:(...args)=>{state.logs=[...state.logs,args]},
          addRequestLog:log=>({...log,id:'1'}),updateRequestLog:()=>{},
        };`,
    }[args.path] }))
  } }],
})

const clip = (text, length = 300) => redact(text).slice(0, length)

async function ask(endpoint, proxyKey, model, stream) {
  const started = Date.now()
  const response = await fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + proxyKey },
    body: JSON.stringify({ model, stream, max_tokens: 128, messages: [{ role: 'user', content: 'Reply with only OK.' }] }),
    signal: AbortSignal.timeout(90_000),
  })
  const text = await response.text()
  const result = { stream, status: response.status, elapsedMs: Date.now() - started }
  if (response.status !== 200) {
    let message = text
    try { message = JSON.parse(text).error?.message || text } catch { /* not JSON: keep the text */ }
    const hint = !stream && /invalid OpenAI chat completion/i.test(message)
      ? 'The reply was not a chat completion even after the forwarder unwrapped Cline\'s {success,data} envelope; Cline may have changed its reply shape' : undefined
    return { ...result, passed: false, error: clip(message), ...(hint ? { hint } : {}) }
  }
  if (stream) {
    const packets = text.split('\n').filter(line => line.startsWith('data: {')).map(line => { try { return JSON.parse(line.slice(6)) } catch { return {} } })
    const answer = packets.map(packet => packet.choices?.[0]?.delta?.content || '').join('')
    const reasoning = packets.map(packet => packet.choices?.[0]?.delta?.reasoning_content || '').join('')
    const done = /data: \[DONE\]/.test(text)
    return { ...result, passed: done && answer.trim().length > 0, done, answer: clip(answer, 200), reasoningChars: reasoning.length,
      usage: packets.findLast(packet => packet.usage)?.usage, ...(done && answer.trim() ? {} : { error: 'Empty or unfinished stream: ' + clip(text) }) }
  }
  let body
  try { body = JSON.parse(text) } catch { return { ...result, passed: false, error: 'Not JSON: ' + clip(text) } }
  const answer = body.choices?.[0]?.message?.content || ''
  return { ...result, passed: answer.trim().length > 0, answer: clip(answer, 200), usage: body.usage,
    ...(answer.trim() ? {} : { error: 'Empty answer: ' + clip(text) }) }
}

;(async () => {
  await buildProxy()
  const api = require(bundle)
  const preset = api.apiPreset('cline')
  const region = preset.regions[0]
  const baseUrl = (baseUrlArg || region.baseUrl).replace(/\/+$/, '')
  const list = await api.listApiModels('cline', baseUrl, '', undefined, { staticModels: region.staticModels })
  const model = requestedModel || list.models[0]
  if (!model) throw new Error('No Cline free model to test')
  const now = Date.now()
  api.state.providers = [{
    id: 'api-cline', name: preset.name, type: 'custom', authType: 'token', apiEndpoint: baseUrl, chatPath: '/chat/completions',
    headers: api.withClientHeaders({}, preset.clientHeaders), enabled: true, createdAt: now, updatedAt: now,
    supportedModels: [...new Set([...list.models, model])], upstreamKind: 'api', apiPreset: 'cline', apiProtocol: 'openai', apiRegion: region.id,
    apiFreeModels: list.freeModels,
  }]
  api.state.accounts = [{ id: 'cline-live', providerId: 'api-cline', name: 'Cline live', status: 'active', credentials: { apiKey: KEY } }]
  const proxyKey = 'qa-' + crypto.randomBytes(24).toString('hex')
  api.state.config = { ...api.state.config, enableApiKey: true, apiKeys: [{ id: 'qa', key: proxyKey, enabled: true }],
    retryCount: 0, loadBalanceStrategy: 'fill-first', modelMappings: {},
    ollamaRouting: { forceModel: false, model: '', providerId: '', autoSelectUrl: false } }

  const server = http.createServer(new api.ProxyServer().app.callback())
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const endpoint = `http://127.0.0.1:${server.address().port}/v1/chat/completions`
  const results = []
  try {
    for (const stream of [false, true]) results.push(await ask(endpoint, proxyKey, model, stream))
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
  const report = {
    passed: results.every(result => result.passed), baseUrl, model, catalogue: list.staticList ? 'built-in fallback' : 'live feed',
    freeModels: list.models, results,
  }
  const file = path.join(output, 'report.json')
  fs.writeFileSync(file, redact(JSON.stringify(report, null, 2)))
  console.log(JSON.stringify({ ...report, evidence: file }))
  if (!report.passed) process.exitCode = 1
})().catch(error => { console.error(error && error.stack || error); process.exitCode = 1 })
