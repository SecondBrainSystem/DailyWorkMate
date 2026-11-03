import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

/**
 * Where configuration, accounts and logs live: `~/.dailyworkmate`, or `DAILYWORKMATE_DATA_DIR` for an isolated
 * profile (debug_demo.cmd uses it to run a demo next to the installed application).
 */
export function dataDirectory(): string {
  const override = process.env.DAILYWORKMATE_DATA_DIR?.trim()
  return override && isAbsolute(override) ? resolve(override) : join(homedir(), '.dailyworkmate')
}

/** An isolated profile was requested. */
export const isolatedProfile = () => dataDirectory() !== join(homedir(), '.dailyworkmate')
