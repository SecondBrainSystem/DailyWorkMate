import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, rmdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/** Copy once, atomically, and never remove or overwrite the previous application's data. */
export function migrateDirectory(source: string, target: string): boolean {
  // Electron creates an empty profile folder as soon as its path is read, so only content counts as existing data.
  const created = existsSync(target)
  if ((created && readdirSync(target).length > 0) || !existsSync(source)) return false
  mkdirSync(dirname(target), { recursive: true })
  const staging = mkdtempSync(join(dirname(target), '.dailyworkmate-migration-'))
  try {
    // Singleton* (macOS, Linux) are links to the previous application's process, not data.
    cpSync(source, staging, { recursive: true, errorOnExist: true, force: false, filter: file => !/^Singleton(?:Lock|Socket|Cookie)$/.test(basename(file)) })
    if (created) rmdirSync(target)
    renameSync(staging, target)
  } catch (error) {
    // The previous application may still hold its files; leave no partial copy behind for each attempt.
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
  return true
}

export function migrateApplicationData(home: string, appData: string, userData: string): void {
  migrateDirectory(join(home, '.chat2api'), join(home, '.dailyworkmate'))
  migrateDirectory(join(appData, 'chat2api'), userData)
}

export function legacyEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).flatMap(([key, value]) => {
    if (!key.startsWith('CHAT2API_')) return [[key, value]]
    const next = key.replace(/^CHAT2API_/, 'DAILYWORKMATE_')
    return [[key, value], ...(env[next] === undefined ? [[next, value]] : [])]
  }))
}
