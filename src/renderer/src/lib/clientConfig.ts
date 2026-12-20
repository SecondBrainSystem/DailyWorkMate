/** Formats of the "copy client configuration" action on the API key page. */
export type ClientConfigFormat = 'openai-env' | 'anthropic-env' | 'curl'
export const CLIENT_CONFIG_FORMATS: readonly ClientConfigFormat[] = ['openai-env', 'anthropic-env', 'curl']

export interface ClientConfigInput {
  /** OpenAI-compatible base URL including /v1, e.g. http://127.0.0.1:11434/v1. */
  baseUrl: string
  apiKey: string
  model: string
}

/** The server root without the /v1 suffix: Anthropic clients add /v1/messages themselves. */
export function serverOrigin(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')
}

/** A value inside single quotes in a POSIX shell. */
const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`

/**
 * Ready-to-paste client settings. The env formats are .env lines (also valid `export` input);
 * Anthropic clients (Claude Code, the Anthropic SDK) send ANTHROPIC_AUTH_TOKEN as a Bearer token,
 * which the proxy accepts like an OpenAI key.
 */
export function clientConfigText(format: ClientConfigFormat, { baseUrl, apiKey, model }: ClientConfigInput): string {
  const base = baseUrl.replace(/\/+$/, '')
  if (format === 'openai-env') return [`OPENAI_BASE_URL=${base}`, `OPENAI_API_KEY=${apiKey}`, `OPENAI_MODEL=${model}`].join('\n')
  if (format === 'anthropic-env') return [`ANTHROPIC_BASE_URL=${serverOrigin(base)}`, `ANTHROPIC_AUTH_TOKEN=${apiKey}`, `ANTHROPIC_MODEL=${model}`].join('\n')
  const body = JSON.stringify({ model, messages: [{ role: 'user', content: 'Hello' }] })
  return [
    `curl ${shellQuote(`${base}/chat/completions`)} \\`,
    `  -H ${shellQuote(`Authorization: Bearer ${apiKey}`)} \\`,
    `  -H 'Content-Type: application/json' \\`,
    `  -d ${shellQuote(body)}`,
  ].join('\n')
}
