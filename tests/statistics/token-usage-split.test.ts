// WP14: extractUsage splits each provider's usage report into uncached input, output, cache
// read/write and reasoning. `input` excludes cached input (Anthropic's convention).
import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'

import { createUsageTracker, extractTokenCount, extractUsage, usageForLog } from '../../src/main/proxy/tokenUsage.ts'

const split = (input: number, output: number, cacheRead = 0, cacheWrite = 0, reasoning = 0, total = input + output + cacheRead + cacheWrite) =>
  ({ input, output, cacheRead, cacheWrite, reasoning, total })

test('OpenAI Chat: cached prompt tokens and reasoning tokens', () => {
  const body = { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
    prompt_tokens_details: { cached_tokens: 30 }, completion_tokens_details: { reasoning_tokens: 5 } } }
  assert.deepEqual(extractUsage(body), split(70, 20, 30, 0, 5, 120))
  assert.equal(extractTokenCount(body), 120)
})

test('OpenAI-compatible gateways: cache write inside prompt_tokens_details', () => {
  const body = { usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 20, cache_write_tokens: 50 } } }
  assert.deepEqual(extractUsage(body), split(30, 10, 20, 50))
})

test('DeepSeek: prompt_cache_hit_tokens / prompt_cache_miss_tokens', () => {
  assert.deepEqual(
    extractUsage({ usage: { prompt_tokens: 64, completion_tokens: 8, total_tokens: 72, prompt_cache_hit_tokens: 48, prompt_cache_miss_tokens: 16 } }),
    split(16, 8, 48, 0, 0, 72),
  )
  // Hit and miss only: the prompt is their sum.
  assert.deepEqual(extractUsage({ usage: { prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 5, completion_tokens: 2 } }), split(5, 2, 10))
})

test('Anthropic Messages: input_tokens already excludes the cache', () => {
  const body = { type: 'message', usage: { input_tokens: 12, output_tokens: 20, cache_read_input_tokens: 8, cache_creation_input_tokens: 4 } }
  assert.deepEqual(extractUsage(body), split(12, 20, 8, 4))
  assert.equal(extractTokenCount(body), 44)
})

test('Anthropic stream: message_start input and cache plus message_delta output', () => {
  const stream = [
    'event: message_start',
    'data: {"type":"message_start","message":{"usage":{"input_tokens":12,"output_tokens":1,"cache_read_input_tokens":8,"cache_creation_input_tokens":4}}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20}}',
    '',
  ].join('\n')
  assert.deepEqual(extractUsage(stream), split(12, 20, 8, 4))
  // The compatibility wrapper used to take the largest single event (13).
  assert.equal(extractTokenCount(stream), 44)
})

test('OpenAI Responses: input_tokens includes the cached part', () => {
  const event = { type: 'response.completed', response: { usage: { input_tokens: 50, output_tokens: 9, total_tokens: 59,
    input_tokens_details: { cached_tokens: 40 }, output_tokens_details: { reasoning_tokens: 3 } } } }
  assert.deepEqual(extractUsage(`event: response.completed\ndata: ${JSON.stringify(event)}\n\n`), split(10, 9, 40, 0, 3, 59))
})

test('Ollama: prompt_eval_count and eval_count, also as NDJSON', () => {
  assert.deepEqual(extractUsage({ model: 'llama', done: true, prompt_eval_count: 9, eval_count: 4, total_duration: 123456789 }), split(9, 4))
  const ndjson = '{"message":{"content":"a"},"done":false}\n{"message":{"content":""},"done":true,"prompt_eval_count":9,"eval_count":4}\n'
  assert.deepEqual(extractUsage(ndjson), split(9, 4))
})

test('Gemini usageMetadata: cached content and thoughts', () => {
  const body = { usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 10, cachedContentTokenCount: 15, thoughtsTokenCount: 6, totalTokenCount: 56 } }
  assert.deepEqual(extractUsage(body), split(25, 16, 15, 0, 6, 56))
})

test('OpenAI SSE with stream_options usage and a total-only report', () => {
  const sse = [
    'data: {"choices":[{"delta":{"content":"hello"}}]}',
    'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":6,"total_tokens":16,"prompt_tokens_details":{"cached_tokens":4}}}',
    'data: [DONE]',
  ].join('\n\n')
  assert.deepEqual(extractUsage(sse), split(6, 6, 4, 0, 0, 16))
  assert.deepEqual(extractUsage({ usage: { total_tokens: 24 } }), split(0, 0, 0, 0, 0, 24))
})

test('no usage gives zeros and no log entry; malformed text falls back to field values', () => {
  assert.deepEqual(extractUsage({ choices: [] }), split(0, 0))
  assert.deepEqual(extractUsage('not json'), split(0, 0))
  assert.deepEqual(extractUsage(null), split(0, 0))
  assert.equal(usageForLog(extractUsage({ choices: [] })), undefined)
  assert.deepEqual(usageForLog(split(1, 2)), split(1, 2))
  // A truncated body is not JSON: the regex fallback still reads the counters.
  assert.deepEqual(extractUsage('...[cut] "prompt_tokens": 7, "completion_tokens": 3, "total_tokens": 10 [cut'), split(7, 3))
})

test('ignores negative, fractional and non-numeric counters safely', () => {
  assert.deepEqual(extractUsage({ usage: { input_tokens: -5, output_tokens: 2.9, cache_read_input_tokens: '7' } }), split(0, 2))
})

test('the usage tracker merges events split across chunks and survives a cut stream', async () => {
  const tracker = createUsageTracker()
  const chunks: string[] = []
  tracker.stream.on('data', chunk => chunks.push(chunk.toString()))
  const text = 'data: {"type":"message_start","message":{"usage":{"input_tokens":3,"cache_read_input_tokens":2}}}\n\ndata: {"type":"message_delta","usage":{"output_tokens":5}}\n\n'
  await new Promise<void>((resolve, reject) => {
    tracker.stream.once('end', resolve)
    tracker.stream.once('error', reject)
    Readable.from([Buffer.from(text.slice(0, 37)), Buffer.from(text.slice(37, 80)), Buffer.from(text.slice(80))]).pipe(tracker.stream)
  })
  assert.equal(chunks.join(''), text, 'bytes pass through unchanged')
  assert.deepEqual(tracker.usage(), split(3, 5, 2))

  // A stream that stops before its end still reports what it saw, including an unterminated last line.
  const cut = createUsageTracker()
  cut.stream.write('data: {"usage":{"prompt_tokens":4,"completion_tokens":1}}\n')
  cut.stream.write('data: {"usage":{"prompt_tokens":4,"completion_tokens":3}}')
  assert.deepEqual(cut.usage(), split(4, 3))
  cut.stream.destroy()
})

/** Run text through a usage tracker in the given chunk sizes and return the reported usage. */
async function track(text: string, chunkSize = 7): Promise<ReturnType<typeof extractUsage>> {
  const tracker = createUsageTracker()
  const chunks: Buffer[] = []
  for (let index = 0; index < text.length; index += chunkSize) chunks.push(Buffer.from(text.slice(index, index + chunkSize)))
  tracker.stream.resume()
  await new Promise<void>((resolve, reject) => {
    tracker.stream.once('end', resolve)
    tracker.stream.once('error', reject)
    Readable.from(chunks).pipe(tracker.stream)
  })
  return tracker.usage()
}

test('SSE events whose JSON spans several data: lines are joined before parsing', async () => {
  const event = [
    'event: message_start',
    'data: {"type":"message_start",',
    'data:  "message":{"usage":{"input_tokens":12,"cache_read_input_tokens":8}}}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta",',
    'data: "usage":{"output_tokens":20}}',
    '',
    '',
  ].join('\r\n')
  assert.deepEqual(await track(event), split(12, 20, 8))
  assert.deepEqual(extractUsage(event), split(12, 20, 8))
  // One JSON document per data line without blank lines between them still parses line by line.
  assert.deepEqual(await track('data: {"usage":{"prompt_tokens":3}}\ndata: {"usage":{"prompt_tokens":3,"completion_tokens":2}}\n'), split(3, 2))
})

test('formatted JSON and JSON array streams fall back to the regex at the end', async () => {
  const pretty = JSON.stringify([
    { candidates: [{ content: { parts: [{ text: 'a' }] } }] },
    { candidates: [], usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 10, totalTokenCount: 50 } },
  ], null, 2)
  assert.deepEqual(await track(pretty, 13), split(40, 10))
  const formatted = JSON.stringify({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 } }, null, 2)
  assert.deepEqual(await track(formatted), split(9, 4))
})

test('a line longer than 1 MB keeps the usage at its end', async () => {
  const long = 'x'.repeat(1024 * 1024 + 5000)
  const line = `data: {"choices":[{"delta":{"content":"${long}"}}],"usage":{"prompt_tokens":11,"completion_tokens":7,"total_tokens":18}}\n\ndata: [DONE]\n\n`
  assert.deepEqual(await track(line, 64 * 1024), split(11, 7))
  assert.deepEqual(extractUsage(line), split(11, 7))
  // An oversized multi-line event, and a normal event after it, are both read.
  const event = `data: {"choices":[{"delta":{"content":"\ndata: ${long}"}}],\ndata: "usage":{"prompt_tokens":5,"completion_tokens":1}}\n\ndata: {"usage":{"prompt_tokens":5,"completion_tokens":6}}\n\n`
  assert.deepEqual(await track(event, 100 * 1024), split(5, 6))
  // A normal line that follows an oversized one still parses fully, including nested details.
  const after = `${long}\ndata: {"usage":{"prompt_tokens":10,"completion_tokens":2,"prompt_tokens_details":{"cached_tokens":4}}}\n\n`
  assert.deepEqual(await track(after, 300 * 1024), split(6, 2, 4))
})
