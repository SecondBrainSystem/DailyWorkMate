import type { AppConfig } from './types'
import { readRoutingGroups, type RoutingGroup } from './routingGroups.ts'
const keys = ['language', 'theme', 'uiTypography', 'proxyPort', 'proxyHost', 'additionalProxyListeners', 'loadBalanceStrategy', 'modelMappings', 'ollamaRouting', 'modelFeatureDefaults', 'autoStart', 'autoStartProxy', 'minimizeToTray', 'logLevel', 'logRetentionDays', 'requestLogConfig', 'requestTimeout', 'retryCount', 'oauthProxyMode', 'sessionConfig', 'contextManagement', 'toolCallingConfig'] as const

/** The backed-up configuration; routing groups live in the main-process config only. */
export type ConfigurationBackup = Partial<AppConfig> & { routingGroups?: RoutingGroup[] }

export function configurationBackup(value: AppConfig & { routingGroups?: unknown }): ConfigurationBackup {
  const base: ConfigurationBackup = Object.fromEntries(keys.filter(key => value[key] !== undefined).map(key => [key, value[key]]))
  if (value.routingGroups === undefined) return base
  // Only valid groups are written; an invalid stored group would fail the next import anyway.
  return { ...base, routingGroups: readRoutingGroups(value.routingGroups).groups }
}

/**
 * Read a backup file, with the routing groups that were skipped as invalid. A bad group never
 * fails the import; a backup made before routing groups existed simply has none.
 */
export function readConfigurationBackupWithReport(value: unknown): { config: ConfigurationBackup; invalidRoutingGroups: string[] } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid configuration file')
  const envelope = value as Record<string, unknown>
  let config = envelope.config
  if (!config && typeof envelope.settings === 'string') {
    const legacy = JSON.parse(envelope.settings)
    config = legacy?.state?.config
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('No application configuration in this file')
  const raw = config as AppConfig & { routingGroups?: unknown }
  const base = configurationBackup({ ...raw, routingGroups: undefined })
  if (raw.routingGroups === undefined) return { config: base, invalidRoutingGroups: [] }
  // A malformed field must not wipe the groups already configured: leave it out entirely.
  if (!Array.isArray(raw.routingGroups)) return { config: base, invalidRoutingGroups: ['routingGroups'] }
  const { groups, invalid } = readRoutingGroups(raw.routingGroups)
  return { config: { ...base, routingGroups: groups }, invalidRoutingGroups: invalid }
}

export function readConfigurationBackup(value: unknown): ConfigurationBackup {
  const { config, invalidRoutingGroups } = readConfigurationBackupWithReport(value)
  if (invalidRoutingGroups.length) console.warn('[ConfigBackup] Skipped invalid routing groups:', invalidRoutingGroups)
  return config
}
