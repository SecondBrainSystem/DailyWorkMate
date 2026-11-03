import test, { after, before, beforeEach, describe } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { mkdir, rm } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { type Transform } from 'node:stream'
import { build } from 'esbuild'
import {
  createThinkTagStreamSplitter,
  splitLeadingThinkTag,
  splitThinkTagsInCompletion,
} from '../../src/main/proxy/protocol/thinkTags.ts'
import { createValidatedOpenAIStream } from '../../src/main/proxy/ollamaProtocol.ts'
import { postprocessChatResponse } from '../../src/main/proxy/requestPipeline.ts'
import { MISSING_TOOL_RESULT, placedCallId } from '../../src/main/proxy/protocol/chatRepair.ts'

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const nested of Object.values(value)) deepFreeze(nested)
    Object.freeze(value)
  }
  return value
}

const chunk = (delta: Record<string, unknown>, finish: string | null = null, index = 0) =>
  ({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index, delta, finish_reason: finish }] })

/** Feeds SSE text through the transform in small byte chunks (splitting UTF-8 and SSE frames). */
async function run(transform: Transform, input: string, chunkSize = 5): Promise<string> {
  const bytes = Buffer.from(input, 'utf8')
  const output: string[] = []
  transform.on('data', data => output.push(data.toString()))
  const done = new Promise<void>((resolve, reject) => {
    transform.on('end', resolve)
    transform.on('error', reject)
  })
  for (let at = 0; at < bytes.length; at += chunkSize) transform.write(bytes.subarray(at, at + chunkSize))
  transform.end()
  await done
  return output.join('')
}

const sse = (events: unknown[]) => events.map(event => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('')
const parseSse = (text: string) => text.split('\n\n').filter(Boolean).map(frame => {
  const data = frame.replace(/^data: /, '')
  return data === '[DONE]' ? data : JSON.parse(data)
})

/** Joins what a client would read from the converted stream. */
function collect(events: any[]): { content: string; reasoning: string; finish: string[]; done: number } {
  let content = ''
  let reasoning = ''
  const finish: string[] = []
  let done = 0
  for (const event of events) {
    if (event === '[DONE]') { done++; continue }
    for (const choice of event.choices || []) {
      if (typeof choice.delta?.content === 'string') content += choice.delta.content
      if (typeof choice.delta?.reasoning_content === 'string') reasoning += choice.delta.reasoning_content
      if (choice.finish_reason) finish.push(choice.finish_reason)
    }
  }
  return { content, reasoning, finish, done }
}

async function validated(events: unknown[], chunkSize = 5) {
  const output = parseSse(await run(createValidatedOpenAIStream(), sse(events), chunkSize))
  return { events: output, ...collect(output) }
}

describe('splitting a whole answer', () => {
  test('a leading <think> or <thought> block, after optional white space, becomes reasoning', () => {
    assert.deepEqual(splitLeadingThinkTag('<think>plan it</think>\n\nThe answer'), { reasoning: 'plan it', content: 'The answer' })
    assert.deepEqual(splitLeadingThinkTag(' \r\n\t<thought>hmm</thought>\r\nok'), { reasoning: 'hmm', content: 'ok' })
    assert.deepEqual(splitLeadingThinkTag('<think></think>answer'), { reasoning: '', content: 'answer' })
  })

  test('only the leading block is split, a later tag is the model\'s words, no tag gives null', () => {
    assert.deepEqual(splitLeadingThinkTag('<think>a</think>b <think>c</think>'), { reasoning: 'a', content: 'b <think>c</think>' })
    assert.equal(splitLeadingThinkTag('Use <think> tags'), null)
    assert.equal(splitLeadingThinkTag('<thinking>no</thinking>'), null)
    assert.equal(splitLeadingThinkTag('<th'), null)
    assert.equal(splitLeadingThinkTag(''), null)
  })

  test('a block with no closing tag is reasoning to the end', () => {
    assert.deepEqual(splitLeadingThinkTag('<think>cut off by max_tok'), { reasoning: 'cut off by max_tok', content: '' })
    assert.deepEqual(splitLeadingThinkTag('<think>cut at </thi'), { reasoning: 'cut at </thi', content: '' })
  })

  test('postprocessChatResponse splits message.content without changing the body it was given', () => {
    const body = deepFreeze({ id: 'x', object: 'chat.completion', choices: [
      { index: 0, message: { role: 'assistant', content: '<think>r</think>\n\nanswer', tool_calls: [{ id: 't' }] }, finish_reason: 'tool_calls' },
    ], usage: { total_tokens: 3 } })
    const result = postprocessChatResponse(body) as any
    assert.notEqual(result, body)
    assert.deepEqual(result, { ...body, choices: [{ ...body.choices[0], message: { role: 'assistant', content: 'answer', reasoning_content: 'r', tool_calls: [{ id: 't' }] } }] })
    assert.equal(body.choices[0].message.content, '<think>r</think>\n\nanswer')
  })

  test('a whole answer that already carries reasoning, or has no leading tag, is returned as the same object', () => {
    const reasoned = deepFreeze({ choices: [{ message: { content: '<think>x</think>y', reasoning_content: 'real' } }] })
    assert.equal(splitThinkTagsInCompletion(reasoned), reasoned)
    const reasonedOther = deepFreeze({ choices: [{ message: { content: '<think>x</think>y', reasoning: 'real' } }] })
    assert.equal(splitThinkTagsInCompletion(reasonedOther), reasonedOther)
    const plain = deepFreeze({ choices: [{ message: { content: 'hello' } }] })
    assert.equal(postprocessChatResponse(plain), plain)
    for (const other of [null, 'text', [], { data: [] }, { choices: [null, { message: { content: null } }] }]) {
      assert.equal(postprocessChatResponse(other), other)
    }
  })
})

describe('splitting a stream', () => {
  const answers = [
    '<think>Let me think</think>\n\nThe answer is 4.',
    '\r\n <thought>思考🙂</thought>答案',
    '<think>no close yet </th',
    '<the end of <think> it',
    'plain text',
    '  ',
    '<think>a</think>b<think>c</think>',
  ]
  test('every way of cutting the text into chunks gives the same split as the whole answer', () => {
    for (const answer of answers) {
      const whole = splitLeadingThinkTag(answer) ?? { reasoning: '', content: answer }
      for (let first = 0; first <= answer.length; first++) {
        for (let second = first; second <= answer.length; second++) {
          const splitter = createThinkTagStreamSplitter()
          const pieces = [answer.slice(0, first), answer.slice(first, second), answer.slice(second)]
          const events = [...pieces.map(piece => splitter.chunk(chunk({ content: piece }))), splitter.chunk(chunk({}, 'stop'))]
          const got = collect(events)
          assert.deepEqual({ reasoning: got.reasoning, content: got.content }, whole, `${JSON.stringify(answer)} cut at ${first}/${second}`)
        }
      }
    }
  })

  test('a chunk the splitter does not change is returned as the same object, and none is changed in place', () => {
    const splitter = createThinkTagStreamSplitter()
    const role = deepFreeze(chunk({ role: 'assistant', content: '' }))
    assert.equal(splitter.chunk(role), role)
    const held = deepFreeze(chunk({ content: '<thi' }))
    const out = splitter.chunk(held) as any
    assert.notEqual(out, held)
    assert.deepEqual(out.choices[0].delta, {})
    assert.equal(held.choices[0].delta.content, '<thi')
    const text = deepFreeze(chunk({ content: 'nk>x</think>y' }))
    assert.deepEqual((splitter.chunk(text) as any).choices[0].delta, { content: 'y', reasoning_content: 'x' })
    const later = deepFreeze(chunk({ content: ' <think>z' }))
    assert.equal(splitter.chunk(later), later)
  })

  test('the validated OpenAI stream splits a <think> tag cut across chunks and SSE byte boundaries', async () => {
    for (const size of [1, 3, 5, 64]) {
      const result = await validated([
        chunk({ role: 'assistant', content: '' }),
        chunk({ content: '\n<th' }),
        chunk({ content: 'ink>Let me' }),
        chunk({ content: ' think</th' }),
        chunk({ content: 'ink>\n\nThe answer' }),
        chunk({ content: ' is 4.' }),
        chunk({}, 'stop'),
        '[DONE]',
      ], size)
      assert.equal(result.reasoning, 'Let me think')
      assert.equal(result.content, 'The answer is 4.')
      assert.deepEqual(result.finish, ['stop'])
      assert.equal(result.done, 1)
    }
  })

  test('without a closing tag the rest of the stream is reasoning, a partial close tag included', async () => {
    const result = await validated([chunk({ content: '<think>partial reasoning' }), chunk({ content: ' cut</thi' }), chunk({}, 'length'), '[DONE]'])
    assert.equal(result.reasoning, 'partial reasoning cut</thi')
    assert.equal(result.content, '')
    assert.deepEqual(result.finish, ['length'])
  })

  test('once the upstream sends real reasoning, nothing is split and the stream passes unchanged', async () => {
    const events = [
      chunk({ role: 'assistant', content: '', reasoning_content: 'real thinking' }),
      chunk({ content: '<think>quoted</think> tags' }),
      chunk({}, 'stop'),
    ]
    const result = await validated([...events, '[DONE]'])
    assert.deepEqual(result.events, [...events, '[DONE]'])
    // `reasoning` (OpenRouter, Ollama) counts as real reasoning too.
    const other = await validated([chunk({ reasoning: 'r' }), chunk({ content: '<think>x</think>' }), chunk({}, 'stop'), '[DONE]'])
    assert.equal(other.content, '<think>x</think>')
    assert.equal(other.reasoning, '')
    // Text held while a tag might be forming is released as answer text when real reasoning arrives.
    const held = await validated([chunk({ content: '<th' }), chunk({ reasoning_content: 'r', content: 'ink>' }), chunk({}, 'stop'), '[DONE]'])
    assert.equal(held.content, '<think>')
    assert.equal(held.reasoning, 'r')
  })

  test('a stream without a leading tag passes unchanged, and only the leading block is split', async () => {
    const events = [chunk({ role: 'assistant', content: '' }), chunk({ content: 'Answer <think>x</think>' }), chunk({}, 'stop', 0), '[DONE]']
    assert.deepEqual((await validated(events)).events, events)
    const twice = await validated([chunk({ content: '<think>a</think>b' }), chunk({ content: '<think>c</think>' }), chunk({}, 'stop'), '[DONE]'])
    assert.equal(twice.reasoning, 'a')
    assert.equal(twice.content, 'b<think>c</think>')
  })

  test('held text is released before a tool call, at the finish chunk, before [DONE] and before an error', async () => {
    const tool = { index: 0, id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } }
    const beforeTool = await validated([chunk({ content: '<thi' }), chunk({ tool_calls: [tool] }), chunk({}, 'tool_calls'), '[DONE]'])
    assert.deepEqual(beforeTool.events[1].choices[0].delta, { content: '<thi', tool_calls: [tool] })
    assert.equal(beforeTool.content, '<thi')

    const atFinish = await validated([chunk({ content: '  <tho' }), chunk({}, 'stop'), '[DONE]'])
    assert.deepEqual(atFinish.events[1].choices[0], { index: 0, delta: { content: '  <tho' }, finish_reason: 'stop' })

    const atDone = await validated([chunk({ content: '<think>abc</thi' }), '[DONE]'])
    assert.equal(atDone.reasoning, 'abc</thi')
    assert.deepEqual(atDone.events.at(-2), { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { reasoning_content: '</thi' }, finish_reason: null }] })
    assert.equal(atDone.events.at(-1), '[DONE]')

    const atError = await validated([chunk({ content: '<t' }), { error: { message: 'upstream broke / 上游中断' } }])
    assert.deepEqual(atError.events.slice(1), [
      { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { content: '<t' }, finish_reason: null }] },
      { error: { message: 'upstream broke / 上游中断' } },
      '[DONE]',
    ])
  })

  test('each choice has its own splitter', async () => {
    const result = await validated([
      { choices: [{ index: 0, delta: { content: '<think>a' } }, { index: 1, delta: { content: 'plain' } }] },
      { choices: [{ index: 0, delta: { content: '</think>b' }, finish_reason: 'stop' }, { index: 1, delta: { content: ' text' }, finish_reason: 'stop' }] },
      '[DONE]',
    ])
    const byChoice = (index: number) => collect(result.events.map((event: any) => event === '[DONE]' ? event : { ...event, choices: event.choices.filter((c: any) => c.index === index) }))
    assert.deepEqual([byChoice(0).reasoning, byChoice(0).content], ['a', 'b'])
    assert.deepEqual([byChoice(1).reasoning, byChoice(1).content], ['', 'plain text'])
  })

  test('the stream still fails when it ends without a finish event', async () => {
    await assert.rejects(validated([chunk({ content: '<think>x' })]), /ended before its finish event/)
  })
})

// WP13 through the real public routes (middleware → route → dispatch → forwarder → mock API upstream).
// Only Electron, storage and management are isolated, as in reliability-failover.test.mjs.
describe('through the proxy routes', () => {
  const output = path.resolve('tmp/qa/wp13-pipeline-route.mjs')
  const KEY = 'qa-wp13-key'
  let api: any
  let proxy: http.Server
  let upstream: http.Server
  let base = ''
  let received: any[] = []
  let answer: (body: any) => { json?: unknown; events?: unknown[] } = () => ({})

  before(async () => {
    await mkdir(path.dirname(output), { recursive: true })
    await build({
      stdin: { contents: `export { ProxyServer } from './src/main/proxy/server.ts';
        export { state } from './src/main/store/store';
        export { loadBalancer } from './src/main/proxy/loadbalancer.ts';`, resolveDir: process.cwd() },
      outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external',
      plugins: [{ name: 'isolate-wp13-proxy', setup(builder) {
        builder.onResolve({ filter: /(?:^electron$|\/store\/store(?:\.ts)?$|^\.\/routes\/management$)/ }, args => ({
          path: args.path === 'electron' ? 'electron' : args.path.endsWith('/management') ? 'management' : 'store', namespace: 'qa',
        }))
        builder.onLoad({ filter: /.*/, namespace: 'qa' }, args => ({ resolveDir: process.cwd(), contents: ({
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
        } as Record<string, string>)[args.path] }))
      } }],
    })
    api = await import(pathToFileURL(output).href)

    upstream = http.createServer(async (req, res) => {
      let raw = ''
      for await (const data of req) raw += data
      const body = JSON.parse(raw)
      received = [...received, body]
      const reply = answer(body)
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end(sse(reply.events || []))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(reply.json))
    })
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as any).port}/v1`
    api.state.providers = [{ id: 'P', name: 'Provider P', type: 'custom', upstreamKind: 'api', enabled: true,
      apiEndpoint: upstreamUrl, chatPath: '/chat/completions', headers: {}, supportedModels: ['model'] }]
    api.state.accounts = [{ id: 'P', providerId: 'P', name: 'P', status: 'active', credentials: { apiKey: 'P' } }]

    proxy = http.createServer(new api.ProxyServer().app.callback())
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(proxy.address() as any).port}/v1`
  })

  beforeEach(() => {
    received = []
    answer = () => ({})
    api.state.config = { ...api.state.config, enableApiKey: true, apiKeys: [{ id: 'qa', key: KEY, enabled: true }],
      retryCount: 0, retryDelay: 0, loadBalanceStrategy: 'fill-first', modelMappings: {},
      ollamaRouting: { forceModel: false, model: '', providerId: '', autoSelectUrl: false } }
    api.loadBalancer.clearAccountFailure('P')
  })

  after(async () => {
    for (const server of [proxy, upstream]) if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
    await rm(output, { force: true })
  })

  const post = (route: string, body: unknown) => fetch(`${base}${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` }, body: JSON.stringify(body),
  })

  test('/v1/chat/completions sends the upstream a repaired tool history, the same on every request', async () => {
    answer = () => ({ json: { id: 'r', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] } })
    const messages = [
      { role: 'user', content: 'list files' },
      { role: 'assistant', content: null, tool_calls: [
        { id: 'call_a', type: 'function', function: { name: 'ls', arguments: '{}' } },
        { id: 'call_b', type: 'function', function: { name: 'cat', arguments: '{"f":"a"}' } },
      ] },
      { role: 'tool', tool_call_id: 'call_b', content: 'B' },
      { role: 'tool', tool_call_id: 'call_ghost', content: 'G' },
      { role: 'tool', tool_call_id: 'call_b', content: 'B again' },
      { role: 'user', content: 'go on' },
    ]
    for (let round = 0; round < 2; round++) {
      const response = await post('/chat/completions', { model: 'model', messages })
      assert.equal(response.status, 200)
      await response.json()
    }
    assert.deepEqual(received[0].messages.slice(2), [
      { role: 'tool', tool_call_id: 'call_a', content: MISSING_TOOL_RESULT },
      { role: 'tool', tool_call_id: 'call_b', content: 'B' },
      { role: 'user', content: '[tool result call_ghost] G' },
      { role: 'user', content: 'go on' },
    ])
    assert.equal(JSON.stringify(received[1].messages), JSON.stringify(received[0].messages), 'the same history is sent byte for byte')
  })

  test('/v1/chat/completions forwards a history with missing ids, giving the upstream the same call_ ids every time', async () => {
    answer = () => ({ json: { id: 'r', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] } })
    const messages = [
      { role: 'user', content: 'list files' },
      { role: 'assistant', content: null, tool_calls: [
        { type: 'function', function: { name: 'ls', arguments: '{}' } },
        { id: '', type: 'function', function: { name: 'cat', arguments: '{"f":"a"}' } },
      ] },
      { role: 'tool', content: 'a.txt' },
      { role: 'tool', tool_call_id: '', content: 'contents' },
      { role: 'user', content: 'go on' },
    ]
    for (let round = 0; round < 2; round++) {
      const response = await post('/chat/completions', { model: 'model', messages })
      assert.equal(response.status, 200)
      await response.json()
    }
    const first = placedCallId(1, 0, 'ls', '{}')
    const second = placedCallId(1, 1, 'cat', '{"f":"a"}')
    assert.deepEqual(received[0].messages.slice(1, 4).map((m: any) => [m.role, m.tool_call_id ?? null, m.tool_calls?.map((c: any) => c.id) ?? null]), [
      ['assistant', null, [first, second]],
      ['tool', first, null],
      ['tool', second, null],
    ])
    assert.equal(JSON.stringify(received[1].messages), JSON.stringify(received[0].messages), 'the same history is sent byte for byte')
    // An id of the wrong type is still rejected.
    const wrong = await post('/chat/completions', { model: 'model', messages: [{ role: 'user', content: 'x' }, { role: 'tool', tool_call_id: 7, content: 'r' }] })
    assert.equal(wrong.status, 400)
    await wrong.json()
  })

  test('/v1/messages forwards tool_use and tool_result without ids, giving the upstream the same call_ ids every time', async () => {
    answer = () => ({ json: { id: 'r', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] } })
    const body = { model: 'model', max_tokens: 100, messages: [
      { role: 'user', content: 'run it' },
      { role: 'assistant', content: [{ type: 'text', text: 'running' }, { type: 'tool_use', name: 'bash', input: { cmd: 'ls' } }] },
      { role: 'user', content: [{ type: 'tool_result', content: 'a.txt' }, { type: 'text', text: 'thanks' }] },
    ] }
    for (let round = 0; round < 2; round++) {
      const response = await post('/messages', body)
      assert.equal(response.status, 200)
      await response.json()
    }
    const callId = placedCallId(1, 0, 'bash', '{"cmd":"ls"}')
    assert.deepEqual(received[0].messages.slice(1), [
      { role: 'assistant', content: [{ type: 'text', text: 'running' }], tool_calls: [{ type: 'function', function: { name: 'bash', arguments: '{"cmd":"ls"}' }, id: callId }] },
      { role: 'tool', content: 'a.txt', tool_call_id: callId },
      { role: 'user', content: [{ type: 'text', text: 'thanks' }] },
    ])
    assert.equal(JSON.stringify(received[1].messages), JSON.stringify(received[0].messages), 'the same history is sent byte for byte')
  })

  test('/v1/messages: an interrupted Claude tool turn reaches the upstream with an error result', async () => {
    answer = () => ({ json: { id: 'r', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] } })
    const response = await post('/messages', { model: 'model', max_tokens: 100, messages: [
      { role: 'user', content: 'run it' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'bash', input: { cmd: 'ls' } }] },
      { role: 'user', content: 'never mind' },
    ] })
    assert.equal(response.status, 200)
    await response.json()
    assert.deepEqual(received[0].messages.slice(-2), [
      { role: 'tool', tool_call_id: 'toolu_1', content: MISSING_TOOL_RESULT },
      { role: 'user', content: 'never mind' },
    ])
  })

  test('a leading <think> block reaches the client as reasoning, streamed and whole, on chat and messages routes', async () => {
    const events = [
      chunk({ role: 'assistant', content: '' }), chunk({ content: '<thi' }), chunk({ content: 'nk>plan' }),
      chunk({ content: '</think>\n\nHi' }), chunk({ content: ' there' }), chunk({}, 'stop'), '[DONE]',
    ]
    answer = body => body.stream ? { events } : { json: { id: 'r', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: '<think>plan</think>\n\nHi there' }, finish_reason: 'stop' }] } }
    const user = [{ role: 'user', content: 'hi' }]

    const whole = await (await post('/chat/completions', { model: 'model', messages: user })).json() as any
    assert.equal(whole.choices[0].message.content, 'Hi there')
    assert.equal(whole.choices[0].message.reasoning_content, 'plan')

    const streamed = collect(parseSse(await (await post('/chat/completions', { model: 'model', stream: true, messages: user })).text()))
    assert.deepEqual([streamed.reasoning, streamed.content], ['plan', 'Hi there'])

    const claudeWhole = await (await post('/messages', { model: 'model', max_tokens: 100, messages: user })).json() as any
    assert.deepEqual(claudeWhole.content, [{ type: 'thinking', thinking: 'plan' }, { type: 'text', text: 'Hi there' }])

    const claudeStream = await (await post('/messages', { model: 'model', max_tokens: 100, stream: true, messages: user })).text()
    const deltas = claudeStream.split('\n\n').filter(frame => frame.includes('content_block_delta'))
      .map(frame => JSON.parse(frame.slice(frame.indexOf('data: ') + 6)).delta)
    assert.equal(deltas.filter(d => d.type === 'thinking_delta').map(d => d.thinking).join(''), 'plan')
    assert.equal(deltas.filter(d => d.type === 'text_delta').map(d => d.text).join(''), 'Hi there')
  })
})
