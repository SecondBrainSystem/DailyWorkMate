import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { AgentTool } from './workspaceTools.ts'

export const AGENT_MCP_SERVER = 'dailyworkmate'
export const AGENT_TOKEN_ENV = 'DAILYWORKMATE_AGENT_TOKEN'
export interface ToolAccess { url: string; token: string; release: () => void }

/** Tools for Claude Code and Codex as a local MCP server. Every agent turn has its own token and sees only its own tools. */
export class AgentToolServer {
  private http: HttpServer | undefined
  private starting: Promise<HttpServer> | undefined
  private readonly turns = new Map<string, { tools: readonly AgentTool[]; abort: AbortController }>()

  async open(tools: readonly AgentTool[]): Promise<ToolAccess> {
    const http = await this.listen(), token = randomBytes(32).toString('hex'), abort = new AbortController()
    this.turns.set(token, { tools, abort })
    return { url: 'http://127.0.0.1:' + (http.address() as AddressInfo).port + '/mcp', token, release: () => { this.turns.delete(token); abort.abort() } }
  }
  private listen(): Promise<HttpServer> {
    if (this.http) return Promise.resolve(this.http)
    return this.starting ||= new Promise<HttpServer>((resolve, reject) => {
      const http = createServer((request, response) => { void this.handle(request, response) })
      // Commands may run for minutes before the answer starts.
      http.requestTimeout = 0; http.headersTimeout = 60000
      http.once('error', reject)
      http.listen(0, '127.0.0.1', () => { http.off('error', reject); http.on('error', error => console.error('[Agents] Tool server:', error.message)); this.http = http; resolve(http) })
    }).finally(() => { this.starting = undefined })
  }
  async close() {
    for (const turn of this.turns.values()) turn.abort.abort()
    this.turns.clear()
    const http = this.http
    this.http = undefined
    if (!http) return
    const closed = new Promise<void>(resolve => http.close(() => resolve()))
    http.closeAllConnections()
    await closed
  }

  private refuse(response: ServerResponse, status: number, message: string) {
    response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message }, id: null }))
  }
  private async handle(request: IncomingMessage, response: ServerResponse) {
    try {
      const port = (request.socket.localPort)
      if (request.headers.host !== '127.0.0.1:' + port || request.headers.origin) { this.refuse(response, 403, 'Forbidden'); return }
      // A random 256-bit key looked up in a map: nothing about it can be learned from the answer's timing.
      const turn = this.turns.get((request.headers.authorization || '').replace(/^Bearer /, ''))
      if (!turn) { this.refuse(response, 401, 'Unauthorized'); return }
      if ((request.url || '').split('?')[0] !== '/mcp') { this.refuse(response, 404, 'Not found'); return }
      if (request.method === 'GET') { response.writeHead(405, { Allow: 'POST, DELETE' }).end(); return }
      const server = this.server(turn.tools, turn.abort.signal), transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
      response.on('close', () => { void transport.close(); void server.close() })
      await server.connect(transport)
      await transport.handleRequest(request, response)
    } catch (error) {
      console.error('[Agents] Tool request failed:', error instanceof Error ? error.message : String(error))
      if (!response.headersSent) this.refuse(response, 500, 'Internal error')
    }
  }
  private server(tools: readonly AgentTool[], ended: AbortSignal) {
    const server = new Server({ name: 'dailyworkmate-agents', version: '1.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.parameters as { type: 'object' } })) }))
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const tool = tools.find(item => item.name === request.params.name)
      if (!tool) return { isError: true, content: [{ type: 'text' as const, text: 'Unknown tool: ' + request.params.name }] }
      try { return { content: [{ type: 'text' as const, text: await tool.run(request.params.arguments ?? {}, AbortSignal.any([extra.signal, ended])) }] } }
      catch (error) { return { isError: true, content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }] } }
    })
    return server
  }
}
