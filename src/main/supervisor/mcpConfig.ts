import { BRAIN_TOOLS, type BrainToolName } from '../../shared/terminalBrain.ts'

/** OpenCode names MCP tools `<server>_<tool>` and checks the permission action of the same name (OpenCode 2.0.24). */
export const TERMINAL_MCP_SERVER = 'dailyworkmate'
export const TERMINAL_MCP_TOKEN_ENV = 'DAILYWORKMATE_TERMINAL_TOOLS_TOKEN'
export const TERMINAL_TOOL_NAMES = Object.keys(BRAIN_TOOLS) as BrainToolName[]
export const TERMINAL_MCP_TOOLS = TERMINAL_TOOL_NAMES.map(name => TERMINAL_MCP_SERVER + '_' + name)
/** Approval of an input can wait up to ten minutes; the call must outlive it. */
const EXECUTION_TIMEOUT = 15 * 60 * 1000

/** The `mcp.servers` entry for OpenCode V2 (schema `Mcp.RemoteConfig` of OpenCode 2.0.24). */
export function terminalMcpServerConfig(url: string) {
  return {
    type: 'remote' as const, url,
    // The token stays out of the written config: OpenCode substitutes it from the environment.
    headers: { Authorization: 'Bearer {env:' + TERMINAL_MCP_TOKEN_ENV + '}' },
    oauth: false as const,
    // Expose the tools directly (not through Code Mode), so the workspace guard and permissions see their names.
    codemode: false,
    timeout: { startup: 10000, catalog: 10000, execution: EXECUTION_TIMEOUT },
  }
}
