/**
 * Spoken send commands for the assistant composer.
 *
 * A voice transcript that starts or ends with a send word (发送, 发出, 运行, 执行, 提交, send, run,
 * execute, submit) is sent at once instead of waiting for the Send button.
 * - Only the command, possibly with fillers ("好的，发送", "OK, send it"): send what the composer holds.
 * - A send word set off by punctuation is a command, not content, and is dropped:
 *   "总结今天的待办，发送" sends "总结今天的待办".
 * - A send word after a question is dropped too, keeping the question mark: recognizers punctuate the whole utterance,
 *   so "当前都有哪些打开的终端，发送" arrives as "当前都有哪些打开的终端发送？" (SenseVoice) or "…终端发送" (X-ASR) and
 *   sends "当前都有哪些打开的终端？" / "…终端". The same after "然后/接着/之后" or "and then": "…待办，然后发送".
 * - Otherwise the transcript is kept as spoken: "运行测试", "发送到 T2", "Run the tests in T2".
 * An ending does not count after a negation, a modal, a question word or a subject ("不要发送", "程序正在运行",
 * "怎么运行？", "how do I run", "Will this run?"), so the text waits in the composer as before. A question mark alone
 * decides nothing, because the recognizer places it after the whole utterance, command included.
 * A transcript of punctuation only (a clipped or silent recording) is not speech: `text` is empty.
 */

export interface VoiceSend {
  /** Send now instead of waiting for the Send button. */
  send: boolean
  /** Text to add to the composer; empty when the transcript was only the command. */
  text: string
  /**
   * Where the send word was. Live recognition sends on an ending as soon as the pause after it is heard, but waits
   * for the end of the utterance on a leading word ("运行测试…" may go on after a pause).
   */
  at?: 'start' | 'end'
}

const ZH_END = /(?:请|帮我|麻烦)?(发送|发出去|发出|发过去|运行|执行|提交)(?:一下|吧)?$/u
const ZH_START = /^(?:请|帮我|麻烦)?(发送|发出去|发出|发过去|运行|执行|提交)(?:一下|吧)?/u
const EN_END = /(?<![\p{L}\p{N}'])(?:please\s+)?(send|run|execute|submit)(?:\s+(?:it|this|now|please))*$/iu
const EN_START = /^(?:please\s+)?(send|run|execute|submit)(?:\s+(?:it|this|now|please))*(?![\p{L}\p{N}'])/iu

/** Words that make a sentence-final send word part of a statement or question. */
const ZH_BLOCK = /(?:不|别|勿|没|甭|未|无需|不用|不要|不必|没有|先别|怎么|怎样|如何|为什么|为何|能否|是否|能不能|要不要|会不会|该不该|可不可以|可以|能|会|在|已经|已)$/u
const EN_BLOCK = /(?:^|\s)(?:don'?t|do not|does not|doesn'?t|didn'?t|not|never|no|to|can|could|cannot|can'?t|will|would|won'?t|should|shall|might|may|must|how|why|did|does|do|is|was|i|we|you|they|he|she|it|this|that|these|those)$/iu

const FILLER = /^(?:[\s\p{P}]|好的|好了|好吧|好|嗯|呃|那就|那|就|行|现在|马上|直接|我要|我想|要|可以|ok|okay|alright|yes|yeah|yep|just|now|then|so|and|please|let's|go ahead and)*$/iu
/** "…，然后发送" / "… and then send": the send word follows a finished request, so it is the command. */
const ZH_CONNECTIVE = /[\s,，、]*(?:然后|接着|之后)$/u
const EN_CONNECTIVE = /[\s,]*(?<![\p{L}\p{N}'])(?:and then|then|and)\s*$/iu
/** A question before the send word ("当前都有哪些打开的终端发送"): the send word is the command, not part of it. */
const ZH_QUESTION = /哪|什么|怎么|怎样|如何|为什么|为何|多少|是否|谁/u
const EN_QUESTION = /^(?:what|which|who|whom|whose|where|when|why|how|is|are|was|were|do|does|did|can|could|will|would|should)\b/iu
const SEND_WORD = /^(?:发送|发出去|发出|发过去|send)$/iu
const CHINESE = /\p{Script=Han}/u
const SEPARATOR = '[\\s,，、;；:：.。!！…—-]'
const SEPARATED_BEFORE = /[,，、;；:：.。!！…—-]\s*$/u
const SEPARATED_AFTER = /^\s*[,，、;；:：.。!！…—-]/u
const TRAILING_SEPARATORS = new RegExp(SEPARATOR + '+$', 'u')
const LEADING_SEPARATORS = new RegExp('^' + SEPARATOR + '+', 'u')

const keep = (raw: string): VoiceSend => ({ send: false, text: raw })

/** Reads a voice transcript as a possible send command. */
export function voiceSend(transcript: string): VoiceSend {
  const raw = transcript.trim()
  const body = raw.replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, '')
  if (!body) return { send: false, text: '' }
  const lead = raw.indexOf(body)
  return ending(raw, body, lead) ?? opening(raw, body, lead) ?? keep(raw)
}

function ending(raw: string, body: string, lead: number): VoiceSend | undefined {
  const chinese = ZH_END.exec(body)
  const match = chinese ?? EN_END.exec(body)
  if (!match) return undefined
  const before = body.slice(0, match.index)
  if (FILLER.test(before)) return { send: true, text: '', at: 'end' }
  if ((chinese ? ZH_BLOCK : EN_BLOCK).test(before.trimEnd())) return undefined
  if (!SEND_WORD.test(match[1])) return { send: true, text: raw, at: 'end' }
  const question = /[?？]/u.exec(raw.slice(lead + body.length))?.[0] ?? ''
  const connective = (chinese ? ZH_CONNECTIVE : EN_CONNECTIVE).exec(before)
  // Chinese has no spaces between words, so a space next to Chinese also sets the command off.
  const separated = SEPARATED_BEFORE.test(before) || (/\s$/.test(before) && CHINESE.test(match[1] + before.trimEnd().slice(-1)))
  const asked = (chinese ? ZH_QUESTION : EN_QUESTION).test(before)
  if (!separated && !question && !connective && !asked) return { send: true, text: raw, at: 'end' }
  const cut = connective ? match.index - connective[0].length : match.index
  return { send: true, text: raw.slice(0, lead + cut).replace(TRAILING_SEPARATORS, '') + question, at: 'end' }
}

function opening(raw: string, body: string, lead: number): VoiceSend | undefined {
  const match = ZH_START.exec(body) ?? EN_START.exec(body)
  if (!match) return undefined
  const after = body.slice(match[0].length)
  if (FILLER.test(after)) return { send: true, text: '', at: 'end' }
  const separated = SEPARATED_AFTER.test(after) || (/^\s/.test(after) && CHINESE.test(match[1] + after.trimStart().charAt(0)))
  if (!separated || !SEND_WORD.test(match[1])) return { send: true, text: raw, at: 'start' }
  return { send: true, text: raw.slice(lead + match[0].length).replace(LEADING_SEPARATORS, ''), at: 'start' }
}
