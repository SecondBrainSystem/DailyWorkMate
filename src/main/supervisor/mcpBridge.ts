import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { safeEqual } from '../lib/safeEqual'
import { BRAIN_TOOLS, type BrainToolName } from '../../shared/terminalBrain'

export { TERMINAL_MCP_SERVER, TERMINAL_MCP_TOKEN_ENV, TERMINAL_MCP_TOOLS, terminalMcpServerConfig } from './mcpConfig'

export interface TerminalToolCaller {
  call: (grantId: string, name: BrainToolName, args: unknown, toolCallId: string) => Promise<unknown>
  cancel: (toolCallId: string) => Promise<void>
}

/**
 * The terminal tools as a local MCP server, for chat turns that run inside the OpenCode program (OpenCode free models
 * answer only that program). Every call goes through the same supervisor as the chat's own tool loop, under the grant
 * of the chat turn that is running; between turns, calls are refused. Listens on 127.0.0.1 with a per-run token.
 */
export class TerminalMcpBridge {
  readonly token = randomBytes(32).toString('hex')
  private http: HttpServer | undefined
  private port = 0
  private activeGrant = ''
  constructor(private readonly tools: TerminalToolCaller) {}

  async start(): Promise<void> {
    if (this.http) return
    const http = createServer((request, response) => { void this.handle(request, response) })
    await new Promise<void>((resolve, reject) => { http.once('error', reject); http.listen(0, '127.0.0.1', () => { http.off('error', reject); resolve() }) })
    const address = http.address()
    if (!address || typeof address === 'string') { http.close(); throw new Error('Unable to start the terminal tools service') }
    this.http = http
    this.port = address.port
  }
  /** Undefined until started. */
  url(): string | undefined { return this.port ? 'http://127.0.0.1:' + this.port + '/mcp' : undefined }
  /** The chat turn that may use the tools now. */
  activate(grantId: string) { this.activeGrant = grantId }
  deactivate(grantId?: string) { if (grantId === undefined || this.activeGrant === grantId) this.activeGrant = '' }
  async close() {
    const http = this.http
    this.http = undefined; this.port = 0; this.activeGrant = ''
    if (!http) return
    const closed = new Promise<void>(resolve => http.close(() => resolve()))
    // Clients may hold keep-alive or stream connections; quitting must not wait for them.
    http.closeAllConnections()
    await closed
  }

  private reject(response: ServerResponse, status: number, message: string) {
    response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message }, id: null }))
  }
  private async handle(request: IncomingMessage, response: ServerResponse) {
    try {
      // Only local callers holding the token; a browser page (Origin) or another host name never gets through.
      if (request.headers.host !== '127.0.0.1:' + this.port || request.headers.origin) { this.reject(response, 403, 'Forbidden'); return }
      if (!safeEqual(request.headers.authorization || '', 'Bearer ' + this.token)) { this.reject(response, 401, 'Unauthorized'); return }
      if ((request.url || '').split('?')[0] !== '/mcp') { this.reject(response, 404, 'Not found'); return }
      // No server-initiated messages: the optional GET event stream is declined, as the MCP spec allows.
      if (request.method === 'GET') { response.writeHead(405, { Allow: 'POST, DELETE' }).end(); return }
      // Stateless: a fresh server and transport per request, as the SDK recommends without sessions.
      const server = this.server()
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
      response.on('close', () => { void transport.close(); void server.close() })
      await server.connect(transport)
      await transport.handleRequest(request, response)
    } catch (error) {
      console.error('[Terminal tools] MCP request failed:', error instanceof Error ? error.message : String(error))
      if (!response.headersSent) this.reject(response, 500, 'Internal error')
    }
  }
  private server() {
    const server = new Server({ name: 'dailyworkmate-terminals', version: '1.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: (Object.entries(BRAIN_TOOLS) as Array<[BrainToolName, typeof BRAIN_TOOLS[BrainToolName]]>).map(([name, tool]) => ({
        name, description: tool.description, inputSchema: tool.parameters as { type: 'object'; properties?: Record<string, object> },
      })),
    }))
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const name = request.params.name as BrainToolName
      if (!Object.hasOwn(BRAIN_TOOLS, name)) return { isError: true, content: [{ type: 'text' as const, text: 'Unknown terminal tool: ' + name }] }
      const grantId = this.activeGrant
      if (!grantId) return { isError: true, content: [{ type: 'text' as const, text: 'Terminal access is not turned on for this chat turn. Ask the user to turn on terminal access in the assistant chat.' }] }
      const toolCallId = 'mcp-' + randomUUID()
      const cancel = () => { void this.tools.cancel(toolCallId).catch(error => console.error('[Terminal tools] Cancel failed:', error)) }
      extra.signal.addEventListener('abort', cancel, { once: true })
      try {
        const result = await this.tools.call(grantId, name, request.params.arguments ?? {}, toolCallId)
        return { content: [{ type: 'text' as const, text: typeof result === 'string' ? result : JSON.stringify(result) }] }
      } catch (error) {
        return { isError: true, content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }] }
      } finally { extra.signal.removeEventListener('abort', cancel) }
    })
    return server
  }
}
