import type { OllamaRoutingConfig } from '../../shared/types'
import { proxyConnection, type ProxyConnection } from '../companion/opencodeConfig.ts'

/**
 * An agent on the "global local model": Claude Code or Codex talks to the local API service under a model name of its
 * own, and the forced model of the global model routing answers (the same way any other client of the service is
 * routed). Claude Code keeps its default model; Codex is given the model below.
 */

/**
 * Codex's model name through the global routing. Its newer catalog models ("Responses lite") offer the model a single
 * JavaScript `exec` tool, which free models handle poorly; gpt-5.5 still gets the classic shell and apply_patch tools.
 */
export const GLOBAL_CODEX_MODEL = 'gpt-5.5'

export interface GlobalModelState {
  /** Whether the local API service is listening. */
  running: boolean
  config: ProxyConnection & { ollamaRouting?: Partial<OllamaRoutingConfig> }
}

/** The local API service for an agent on the global local model; throws when the service or the forced model is missing. */
export function globalModelConnection(state: GlobalModelState): { baseURL: string; apiKey: string; forced: string } {
  if (!state.running) throw new Error('全局本地模型需要本地 API 服务：请先启动服务。 / The global local model needs the local API service: start it first.')
  const routing = state.config.ollamaRouting
  const forced = routing?.forceModel && typeof routing.model === 'string' ? routing.model.trim() : ''
  if (!forced) throw new Error('全局本地模型需要在全局模型路由中开启强制模型。 / The global local model needs a forced model in the global model routing.')
  return { ...proxyConnection(state.config), forced }
}
