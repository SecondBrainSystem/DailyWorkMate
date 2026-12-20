import type { NormalizedToolDefinition, NormalizedToolResult, ToolParseResult, ToolProtocolId } from '../types.ts'
import type { ToolProtocolDetection } from './base.ts'
import type { ToolCall } from '../../types.ts'

export function detectMarkers(buffer: string, markers: string[]): ToolProtocolDetection {
  let earliest = -1
  for (const marker of markers) {
    const index = buffer.indexOf(marker)
    if (index !== -1 && (earliest === -1 || index < earliest)) {
      earliest = index
    }
  }

  if (earliest !== -1) {
    return { matched: true, partial: false, markerStart: earliest }
  }

  // Only an end shorter than the longest marker can be the beginning of one.
  const longest = Math.max(0, ...markers.map((marker) => marker.length))
  for (let index = Math.max(0, buffer.length - longest + 1); index < buffer.length; index += 1) {
    const suffix = buffer.slice(index)
    if (markers.some((marker) => marker.startsWith(suffix))) {
      return { matched: false, partial: true, markerStart: index }
    }
  }

  return { matched: false, partial: false }
}

/**
 * Tool blocks in a reply, in order. A fenced code block that starts first is an example and is skipped
 * with everything in it; a fence inside a tool block belongs to the arguments (e.g. a Markdown file).
 */
export function matchToolBlocks(content: string, ...patterns: RegExp[]): string[] {
  const pattern = new RegExp(['```[\\s\\S]*?```', ...patterns.map(item => item.source)].join('|'), 'g')
  return Array.from(content.matchAll(pattern), match => match[0]).filter(block => !block.startsWith('```'))
}

export function toolNames(tools: NormalizedToolDefinition[]): Set<string> {
  return new Set(tools.map((tool) => tool.name))
}

export function createParseResult(input: {
  content: string
  toolCalls: ToolCall[]
  protocol: ToolProtocolId | 'unknown'
  rawMatches: string[]
  invalidToolNames?: string[]
  malformedReason?: string
}): ToolParseResult {
  return {
    content: input.content,
    toolCalls: input.toolCalls,
    protocol: input.protocol,
    rawMatches: input.rawMatches,
    malformedReason: input.malformedReason,
    invalidToolNames: input.invalidToolNames ?? [],
  }
}

export function buildToolCall(
  id: string,
  index: number,
  name: string,
  args: string,
  rawText?: string,
): ToolCall {
  return {
    id,
    index,
    type: 'function',
    function: {
      name,
      arguments: normalizeArguments(args),
    },
    ...(rawText ? { rawText } : {}),
  } as ToolCall
}

export function normalizeArguments(args: unknown): string {
  if (typeof args === 'string') {
    const trimmed = args.trim()
    if (!trimmed) return '{}'
    try {
      return JSON.stringify(JSON.parse(trimmed))
    } catch {
      return trimmed
    }
  }

  return JSON.stringify(args ?? {})
}

/** The JSON types a parameter's schema allows, or undefined when it does not say. */
function schemaTypes(schema: any): string[] | undefined {
  if (!schema || typeof schema !== 'object') return undefined
  if (schema.type !== undefined) return [schema.type].flat()
  if (Array.isArray(schema.enum)) return schema.enum.map((value: unknown) => value === null ? 'null' : typeof value)
  const options = schema.anyOf ?? schema.oneOf
  if (!Array.isArray(options)) return undefined
  const types = options.map(schemaTypes)
  return types.some(type => type === undefined) ? undefined : types.flat() as string[]
}

/**
 * Value of an XML parameter. CDATA is literal text, so its spaces and entities are kept; other text is
 * trimmed and decoded. Text that looks like JSON (a package.json, "1.10") stays text for a string parameter.
 */
export function parseParameterValue(value: string, schema: unknown): unknown {
  const cdata = value.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/)
  const raw = cdata ? cdata[1] : value.trim()
  const text = cdata ? raw : decodeXml(raw)
  const types = schemaTypes(schema)
  if (types?.includes('string') && types.every(type => type === 'string' || type === 'null')) {
    return types.includes('null') && text.trim() === 'null' ? null : text
  }
  try {
    return JSON.parse(raw)
  } catch {
    return text
  }
}

export function decodeXml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

export function escapeXmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function addParameter(target: Record<string, unknown>, name: string, value: unknown): void {
  const existing = target[name]
  if (existing === undefined) {
    target[name] = value
  } else if (Array.isArray(existing)) {
    target[name] = [...existing, value]
  } else {
    target[name] = [existing, value]
  }
}

export function renderToolList(tools: NormalizedToolDefinition[]): string {
  return tools
    .map((tool) => {
      const parameters = JSON.stringify(tool.parameters ?? {})
      return `Tool \`${tool.name}\`: ${tool.description || 'No description'}. Arguments JSON schema: ${parameters}`
    })
    .join('\n')
}

export function genericToolResultBlock(result: NormalizedToolResult): string {
  return `[TOOL_RESULT for ${result.toolCallId}] ${result.content}`
}
