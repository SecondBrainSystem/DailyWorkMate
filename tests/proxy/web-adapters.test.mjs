// Built-in web providers: the prompt they send and the replies they read. axios and Electron's net are
// replaced when bundling, so nothing here can open a connection.
import test, { before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdir, rm } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import zstd from 'zstd-codec'

const output = path.resolve('tmp/qa/web-adapters-test.mjs')
const adapters = { deepseek: 'DeepSeekAdapter', glm: 'GLMAdapter', kimi: 'KimiAdapter', minimax: 'MiniMaxAdapter', mimo: 'MimoAdapter', qwen: 'QwenAdapter', 'qwen-ai': 'QwenAiAdapter', zai: 'ZaiAdapter', perplexity: 'PerplexityAdapter' }
const stubs = {
  electron: `export const app = { isPackaged: false }; export const net = { request: options => globalThis.webUpstream.net(options) }; export const shell = {}; export class BrowserWindow {}`,
  store: `import { DEFAULT_CONFIG } from './src/main/store/types.ts'; export const storeManager = { getConfig: () => ({ ...DEFAULT_CONFIG, retryCount: 0 }), getSessionConfig: () => DEFAULT_CONFIG.sessionConfig, addLog: () => {} }`,
  axios: `const axios = config => Promise.resolve(globalThis.webUpstream.http(config))
    axios.request = axios; axios.create = () => axios; axios.isAxiosError = axios.isCancel = () => false; axios.defaults = {}
    for (const method of ['get', 'delete']) axios[method] = (url, config) => axios({ ...config, method, url })
    for (const method of ['post', 'put', 'patch']) axios[method] = (url, data, config) => axios({ ...config, method, url, data })
    export default axios`,
}

let api, calls, reply
before(async () => {
  await mkdir(path.dirname(output), { recursive: true })
  await build({
    stdin: { contents: [
      ...Object.entries(adapters).map(([file, name]) => `export { ${name} } from './src/main/proxy/adapters/${file}.ts'`),
      ...['GLM', 'Mimo', 'Qwen', 'QwenAi', 'Zai', 'MiniMax'].map(name => `export { ${name}StreamHandler } from './src/main/proxy/adapters/${{ GLM: 'glm', Mimo: 'mimo', Qwen: 'qwen', QwenAi: 'qwen-ai', Zai: 'zai', MiniMax: 'minimax' }[name]}.ts'`),
      ...['DeepSeek', 'Perplexity'].map(name => `export { ${name}StreamHandler } from './src/main/proxy/adapters/${name.toLowerCase()}-stream.ts'`),
      `export { RequestForwarder } from './src/main/proxy/forwarder.ts'`,
      `export { claudeRequestToOpenAI } from './src/main/proxy/ollamaProtocol.ts'`,
      `export { relayResponseStream } from './src/main/proxy/responseStream.ts'`,
      `export { createOpenAISseToClaudeStream } from './src/main/proxy/ollamaProtocol.ts'`,
    ].join('\n'), resolveDir: process.cwd() },
    outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external',
    plugins: [{ name: 'offline', setup(builder) {
      builder.onResolve({ filter: /(?:^electron$|^axios$|\/store\/store(?:\.ts)?$)/ }, args => ({ path: args.path in stubs ? args.path : 'store', namespace: 'qa' }))
      builder.onLoad({ filter: /.*/, namespace: 'qa' }, args => ({ contents: stubs[args.path], resolveDir: process.cwd() }))
    } }],
  })
  api = await import(pathToFileURL(output))
})
after(() => rm(output, { force: true }))

const OK = { success: true, status: 0, code: 0, result: { access_token: 'a', refresh_token: 'r' }, data: { id: 'chat1', token: 'tok' }, id: 'chat1', token: 'tok', chat: { id: 'chat1', history: { currentId: 'm1', messages: {} } } }
beforeEach(() => {
  calls = []
  reply = () => ({ status: 200, body: Readable.from([]) })
  globalThis.webUpstream = {
    // Streamed calls are the chat request; every other call (login, new chat, delete) succeeds.
    http: config => {
      calls.push(config)
      if (config.responseType !== 'stream') return { status: 200, headers: {}, config, data: OK }
      const { status, headers = {}, body } = reply()
      return { status, headers, config, data: body }
    },
    net: () => {
      const request = new EventEmitter()
      return Object.assign(request, { setHeader() {}, abort() {}, end() {}, write(data) {
        calls.push({ responseType: 'stream', data })
        queueMicrotask(() => request.emit('response', Object.assign(new EventEmitter(), { statusCode: 200 })))
      } })
    },
  }
})

const token = `e30.${Buffer.from(JSON.stringify({ id: 'u', exp: 9e9 })).toString('base64url')}.x`
const account = { id: 'a', providerId: 'x', credentials: { token, realUserID: '1', refresh_token: 'r', ticket: 't', service_token: 's', user_id: 'u', ph_token: 'p', cookies: 'a=b' } }
const provider = id => ({ id, name: id, type: 'builtin', apiEndpoint: 'https://web.invalid', headers: {} })
const sentText = () => {
  const { data } = calls.findLast(call => call.responseType === 'stream')
  return data instanceof Uint8Array ? Buffer.from(data).toString() : typeof data === 'string' ? data : JSON.stringify(data)
}
/** The prompt text each adapter builds; three adapters need a login or an HTTP/2 session first, so their prompt step is called directly. */
const prompts = {
  DeepSeekAdapter: messages => new api.DeepSeekAdapter(provider('deepseek'), account).messagesToPrompt(messages),
  GLMAdapter: messages => JSON.stringify(new api.GLMAdapter(provider('glm'), account).messagesToPrompt(messages, [], '', false)),
  MiniMaxAdapter: messages => JSON.stringify(new api.MiniMaxAdapter(provider('minimax'), account).messagesPrepare(messages)),
  ...Object.fromEntries(['KimiAdapter', 'MimoAdapter', 'QwenAdapter', 'QwenAiAdapter', 'ZaiAdapter', 'PerplexityAdapter'].map(name => [name, async messages => {
    await new api[name](provider('x'), account).chatCompletion({ model: 'glm-5', messages, stream: true })
    return sentText()
  }])),
}
const text = value => ({ type: 'text', text: value })

test('every web adapter sends all text of a message given as content parts', async () => {
  const { messages } = api.claudeRequestToOpenAI({ model: 'm', max_tokens: 10, system: 'SYSTEM TEXT', messages: [{ role: 'user', content: [text('CONTEXT BLOCK'), text('THE QUESTION')] }] })
  const parts = [{ role: 'system', content: [text('TOOL PROMPT')] }, { role: 'system', content: [text('SYSTEM TEXT')] }, ...messages.slice(1)]
  for (const [name, prompt] of Object.entries(prompts)) {
    for (const history of [messages, parts]) {
      const sent = await prompt(history)
      for (const part of ['SYSTEM TEXT', 'CONTEXT BLOCK', 'THE QUESTION', ...(history === parts ? ['TOOL PROMPT'] : [])]) assert.ok(sent.includes(part), `${name} lost ${part}: ${sent}`)
    }
  }
})

test('text beside a tool call and tool results given as content parts stay in the history', async () => {
  const messages = [
    { role: 'user', content: 'FIRST QUESTION' },
    { role: 'assistant', content: [text('I WILL CHECK')], tool_calls: [{ id: 't1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }] },
    { role: 'tool', tool_call_id: 't1', content: [text('RESULT TEXT')] },
    { role: 'user', content: 'SECOND QUESTION' },
  ]
  for (const name of ['DeepSeekAdapter', 'GLMAdapter', 'KimiAdapter', 'MiniMaxAdapter', 'MimoAdapter', 'QwenAdapter']) {
    const sent = await prompts[name](messages)
    for (const part of ['I WILL CHECK', 'read_file', 'RESULT TEXT', 'SECOND QUESTION']) assert.ok(sent.includes(part), `${name} lost ${part}: ${sent}`)
    assert.ok(sent.indexOf('I WILL CHECK') < sent.indexOf('read_file'), name)
    assert.ok(!sent.includes('[object Object]'), name)
  }
})

const event = (data, type = 'message', newline = '\n') => `event:${type}${newline}data:${JSON.stringify(data)}${newline}${newline}`
const qwenEvent = (content, status = 'processing') => event({ communication: { sessionid: 's1' }, data: { messages: [{ mime_type: 'multi_load/iframe', content, status }] } })
/** Bytes split inside every multi-byte character. */
const splitBytes = value => Array.from(Buffer.from(value), byte => Buffer.from([byte]))
const collect = async stream => { let result = ''; for await (const chunk of stream) result += chunk; return result }
const contentOf = sse => sse.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)).choices?.[0]?.delta?.content ?? '').join('')

test('a character split across network chunks is decoded whole', async () => {
  const said = '你好世界🙂'
  const deepseek = `data: ${JSON.stringify({ v: { response: { fragments: [{ type: 'RESPONSE', content: said }] } } })}\n\ndata: [DONE]\n\n`
  const streamed = {
    DeepSeek: () => [new api.DeepSeekStreamHandler('deepseek-chat', 's1'), deepseek],
    Mimo: () => [new api.MimoStreamHandler('mimo', 'c1', 'separate'), event({ content: said })],
    Qwen: () => [new api.QwenStreamHandler('qwen'), qwenEvent(said, 'complete')],
  }
  for (const [name, create] of Object.entries(streamed)) {
    const [handler, body] = create()
    assert.equal(contentOf(await collect(await handler.handleStream(Readable.from(splitBytes(body))))), said, name)
  }
  const complete = {
    DeepSeek: streamed.DeepSeek,
    Qwen: streamed.Qwen,
    GLM: () => [new api.GLMStreamHandler('glm'), event({ conversation_id: 'c', status: 'init', parts: [{ logic_id: '1', content: [{ type: 'text', text: said }] }] }) + event({ status: 'finish' })],
    QwenAi: () => [new api.QwenAiStreamHandler('qwen'), event({ choices: [{ delta: { phase: 'answer', content: said, status: 'finished' } }] })],
    Zai: () => [new api.ZaiStreamHandler('glm'), event({ type: 'chat:completion', data: { phase: 'answer', delta_content: said } }) + event({ type: 'chat:completion', data: { phase: 'done', done: true } })],
    MiniMax: () => [new api.MiniMaxStreamHandler('minimax'), event({ type: 2, data: { messageResult: { content: said, isEnd: 1 } } }, 'message_result') + event({ type: 2, data: { messageResult: { isEnd: 0 } } }, 'message_result')],
  }
  for (const [name, create] of Object.entries(complete)) {
    const [handler, body] = create()
    const result = await handler.handleNonStream(Readable.from(splitBytes(body)))
    assert.equal(result.choices[0].message.content, said, name)
  }
  const mimo = new api.MimoStreamHandler('mimo', 'c1', 'separate')
  assert.ok((await mimo.handleNonStream(Readable.from(splitBytes(event({ content: said }))))).includes(said))
})

test('Qwen events separated by CRLF are read, also when a chunk ends between CR and LF', async () => {
  const crlf = [qwenEvent('Hello'), qwenEvent('Hello there', 'complete')].join('').replaceAll('\n', '\r\n')
  for (const chunks of [[Buffer.from(crlf)], splitBytes(crlf)]) {
    assert.equal(contentOf(await collect(new api.QwenStreamHandler('qwen').handleStream(Readable.from(chunks)))), 'Hello there')
    assert.equal((await new api.QwenStreamHandler('qwen').handleNonStream(Readable.from(chunks))).choices[0].message.content, 'Hello there')
  }
})

test('Qwen replies are decoded whatever their content encoding', async () => {
  const body = Buffer.from(qwenEvent('你好', 'complete'))
  const zstdBody = await new Promise(resolve => zstd.ZstdCodec.run(codec => resolve(Buffer.from(new codec.Simple().compress(body)))))
  for (const [encoding, bytes] of [['gzip', gzipSync(body)], ['deflate', deflateSync(body)], ['br', brotliCompressSync(body)], ['zstd', zstdBody]]) {
    const response = { headers: { 'content-encoding': encoding } }
    const source = () => Readable.from([bytes.subarray(0, 9), bytes.subarray(9)])
    assert.equal(contentOf(await collect(new api.QwenStreamHandler('qwen').handleStream(source(), response))), '你好', encoding)
    assert.equal((await new api.QwenStreamHandler('qwen').handleNonStream(source(), response)).choices[0].message.content, '你好', encoding)
  }
})

/** Forward a request and cut the upstream connection after its first bytes. */
async function forwardCut(id, first, { stream, headers = {}, error = new Error('read ECONNRESET') }) {
  const body = new PassThrough()
  reply = () => ({ status: 200, headers, body })
  body.write(first)
  const pending = new api.RequestForwarder().forwardChatCompletion({ model: 'm', stream, messages: [{ role: 'user', content: 'Hi' }] }, account, provider(id), 'm', { requestId: 'r' })
  while (!calls.some(call => call.responseType === 'stream')) await nextTurn()
  for (let turn = 0; turn < 5; turn += 1) await nextTurn()
  body.destroy(error)
  return pending
}

test('a web reply cut off upstream ends with an error, not as a complete answer', async () => {
  const gzipHeaders = { 'content-encoding': 'gzip' }
  for (const [name, id, first, options] of [
    ['MiMo', 'mimo', event({ content: 'Half an ans' }), {}],
    ['Qwen', 'qwen', qwenEvent('Half an ans'), {}],
    ['Qwen closed without an error', 'qwen', qwenEvent('Half an ans'), { error: undefined }],
    ['Qwen gzip', 'qwen', gzipSync(qwenEvent('Half an ans')).subarray(0, -8), { headers: gzipHeaders }],
  ]) {
    const result = await forwardCut(id, first, { stream: true, ...options })
    assert.equal(result.success, true, name)
    let failure
    const sse = await collect(api.relayResponseStream(result.stream, [api.createOpenAISseToClaudeStream('m')], 'claude', error => { failure = error }))
    assert.ok(failure, `${name}: logged as an error`)
    assert.match(sse, /event: error/, name)
    assert.ok(!sse.includes('message_stop'), name)
  }
  for (const [id, first] of [
    ['qwen', qwenEvent('Half an ans')],
    ['glm', event({ conversation_id: 'c', status: 'init', parts: [{ logic_id: '1', content: [{ type: 'text', text: 'Half an ans' }] }] })],
  ]) {
    for (const error of [new Error('read ECONNRESET'), undefined]) {
      const result = await forwardCut(id, first, { stream: false, error })
      assert.equal(result.success, false, id)
    }
  }
})

test('a GLM reply stopped by moderation is returned with the reason and without null reasoning', async () => {
  const body = event({ conversation_id: 'c', status: 'init', parts: [{ logic_id: '1', content: [{ type: 'text', text: 'Some text' }] }] }) + event({ status: 'intervene', last_error: { intervene_text: 'Stopped' } })
  const { choices: [{ message }] } = await new api.GLMStreamHandler('glm').handleNonStream(Readable.from([Buffer.from(body)]))
  assert.equal(message.content, 'Some text\n\nStopped')
  assert.equal('reasoning_content' in message, false)
})

test('a Z.ai reply that takes longer than a minute is not cut short', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const body = new PassThrough()
  const pending = new api.ZaiStreamHandler('glm').handleNonStream(body).then(result => result.choices[0].message.content)
  for (const part of ['One, ', 'two, ', 'three']) {
    body.write(event({ type: 'chat:completion', data: { phase: 'answer', delta_content: part } }))
    await nextTurn()
    t.mock.timers.tick(40_000)
    await nextTurn()
  }
  body.end(event({ type: 'chat:completion', data: { phase: 'done', done: true } }))
  assert.equal(await pending, 'One, two, three')
})

test('the error text of a web provider reaches the client', async () => {
  const forward = id => new api.RequestForwarder().forwardChatCompletion({ model: 'm', stream: true, messages: [{ role: 'user', content: 'Hi' }] }, account, provider(id), 'm', { requestId: 'r' })
  const quota = JSON.stringify({ code: 429, msg: '额度已用完 / Quota used up' })
  for (const id of ['glm', 'kimi', 'mimo', 'qwen', 'qwen-ai', 'zai']) {
    const body = Readable.from(splitBytes(quota))
    reply = () => ({ status: 429, headers: { 'retry-after': '3' }, body })
    const result = await forward(id)
    assert.deepEqual([result.success, result.status, result.error, result.retryAfterMs], [false, 429, '额度已用完 / Quota used up', 3000], id)
    assert.equal(body.destroyed, true, `${id}: the body was read to its end`)
  }
  reply = () => ({ status: 429, headers: { 'content-encoding': 'gzip' }, body: Readable.from([gzipSync(quota)]) })
  assert.equal((await forward('qwen')).error, '额度已用完 / Quota used up')
  for (const body of [Readable.from([]), new Readable({ read() { this.destroy(new Error('reset')) } })]) {
    reply = () => ({ status: 503, body })
    const result = await forward('kimi')
    assert.deepEqual([result.status, result.error], [503, 'HTTP 503'])
  }
  // MiniMax refuses in its JSON reply to the send call, before a reply stream exists.
  globalThis.webUpstream.http = config => String(config.url).includes('/send_msg')
    ? { status: 429, headers: { 'retry-after': '3' }, config, data: JSON.parse(quota) }
    : { status: 200, headers: {}, config, data: { statusInfo: { code: 0 }, data: { deviceIDStr: 'd' } } }
  const refused = await forward('minimax')
  assert.deepEqual([refused.success, refused.status, refused.error, refused.retryAfterMs], [false, 429, '额度已用完 / Quota used up', 3000], 'minimax')
})

test('creating a DeepSeek adapter does not print the account token', t => {
  const printed = []
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, level, (...args) => { printed.push(args.map(String).join(' ')) })
  new api.DeepSeekAdapter(provider('deepseek'), { ...account, credentials: { token: 'plain-secret-token' } })
  assert.ok(!printed.join('\n').includes('plain-secret-token'))
})
