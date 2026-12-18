import type { ToolProtocolAdapter } from './base.ts'
import type { ToolParseContext } from '../types.ts'
import {
  addParameter,
  buildToolCall,
  createParseResult,
  detectMarkers,
  escapeXmlAttribute,
  matchToolBlocks,
  parseParameterValue,
  renderToolList,
  toolNames,
} from './shared.ts'

const DAILYWORKMATE_START = '<|DAILYWORKMATE|tool_calls>'
const DAILYWORKMATE_END = '</|DAILYWORKMATE|tool_calls>'
const XML_START = '<tool_calls>'

const DAILYWORKMATE_TAGS = {
  // An unfinished block runs to the end of the text, so tags quoted in its arguments are not matched on their own.
  block: /<\|DAILYWORKMATE\|tool_calls>[\s\S]*?(?:<\/\|DAILYWORKMATE\|tool_calls>|$)/,
  invoke: /<\|DAILYWORKMATE\|invoke\s+name="([^"]+)"\s*>([\s\S]*?)<\/\|DAILYWORKMATE\|invoke>/g,
  parameter: /<\|DAILYWORKMATE\|parameter\s+name="([^"]+)"\s*>([\s\S]*?)<\/\|DAILYWORKMATE\|parameter>/g,
}
const XML_TAGS = {
  block: /<tool_calls>[\s\S]*?<\/tool_calls>/,
  invoke: /<invoke\s+name="([^"]+)"\s*>([\s\S]*?)<\/invoke>/g,
  parameter: /<parameter\s+name="([^"]+)"\s*>([\s\S]*?)<\/parameter>/g,
}

export const managedXmlProtocol: ToolProtocolAdapter = {
  id: 'managed_xml',

  renderPrompt(tools) {
    return `## Available Tools
You can invoke the following developer tools. Tool names are case-sensitive.
Use only the exact tool names listed below. Do not rename, camelCase, translate, shorten, or invent tool names.

${renderToolList(tools)}

When calling tools, respond with only this DailyWorkMate XML block:

<|DAILYWORKMATE|tool_calls><|DAILYWORKMATE|invoke name="exact_tool_name"><|DAILYWORKMATE|parameter name="argument"><![CDATA[value]]></|DAILYWORKMATE|parameter></|DAILYWORKMATE|invoke></|DAILYWORKMATE|tool_calls>

Tool results will be provided as DailyWorkMate XML result blocks:

<|DAILYWORKMATE|tool_result tool_call_id="call_id"><![CDATA[result]]></|DAILYWORKMATE|tool_result>`
  },

  detectStart(buffer) {
    return detectMarkers(buffer, [DAILYWORKMATE_START, XML_START])
  },

  parse(content: string, context: ToolParseContext) {
    const allowedNames = toolNames(context.tools)
    // One scan for both forms: tags quoted inside a call's arguments are never calls themselves.
    const rawMatches = matchToolBlocks(content, DAILYWORKMATE_TAGS.block, XML_TAGS.block)
      .filter(block => !block.startsWith(DAILYWORKMATE_START) || block.endsWith(DAILYWORKMATE_END))
    const invalidToolNames: string[] = []
    const toolCalls: ReturnType<typeof buildToolCall>[] = []

    for (const block of rawMatches) {
      const tags = block.startsWith(DAILYWORKMATE_START) ? DAILYWORKMATE_TAGS : XML_TAGS
      for (const [rawText, rawName, body] of block.matchAll(tags.invoke)) {
        const name = rawName.trim()
        if (!allowedNames.has(name)) {
          invalidToolNames.push(name)
          continue
        }

        const properties = context.tools.find(tool => tool.name === name)?.parameters?.properties as Record<string, unknown> | undefined
        const args: Record<string, unknown> = {}
        for (const [, rawParameter, value] of body.matchAll(tags.parameter)) {
          const parameter = rawParameter.trim()
          addParameter(args, parameter, parseParameterValue(value, properties?.[parameter]))
        }
        toolCalls.push(buildToolCall(`call_${toolCalls.length}`, toolCalls.length, name, JSON.stringify(args), rawText))
      }
    }

    if (toolCalls.length === 0) {
      return createParseResult({
        content,
        toolCalls,
        protocol: rawMatches.length > 0 ? 'managed_xml' : 'unknown',
        rawMatches,
        invalidToolNames,
      })
    }

    const cleanContent = rawMatches.reduce((acc, raw) => acc.replace(raw, ''), content).trim()
    return createParseResult({
      content: cleanContent,
      toolCalls,
      protocol: 'managed_xml',
      rawMatches,
      invalidToolNames,
    })
  },

  formatAssistantToolCalls(calls) {
    const invokes = calls.map((call) => {
      const args = safeParseObject(call.arguments)
      const params = Object.entries(args)
        .map(([name, value]) => {
          const text = typeof value === 'string' ? value : JSON.stringify(value)
          return `<|DAILYWORKMATE|parameter name="${escapeXmlAttribute(name)}"><![CDATA[${text}]]></|DAILYWORKMATE|parameter>`
        })
        .join('')
      return `<|DAILYWORKMATE|invoke name="${escapeXmlAttribute(call.name)}">${params}</|DAILYWORKMATE|invoke>`
    })
    return `${DAILYWORKMATE_START}${invokes.join('')}${DAILYWORKMATE_END}`
  },

  formatToolResult(result) {
    return `<|DAILYWORKMATE|tool_result tool_call_id="${escapeXmlAttribute(result.toolCallId)}"><![CDATA[${result.content}]]></|DAILYWORKMATE|tool_result>`
  },
}

function safeParseObject(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}
