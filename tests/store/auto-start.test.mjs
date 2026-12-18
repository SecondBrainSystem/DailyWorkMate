import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadMain, useEnvironment, withProcess } from '../startup/load-main.mjs'

const settings = []
const app = { isPackaged: true, setLoginItemSettings: value => { settings.push(value) } }
const { applyAutoStart } = await loadMain('src/main/store/autoStart.ts', { electron: { app } })
const none = { DAILYWORKMATE_DATA_DIR: undefined, PORTABLE_EXECUTABLE_FILE: undefined, APPIMAGE: undefined, APPDIR: undefined }

test('Windows registers the file the user starts, not the temporary copy of a portable build', async t => {
  useEnvironment(t, none)
  settings.length = 0
  await withProcess({ platform: 'win32', execPath: 'C:\\Temp\\2abc\\DailyWorkMate.exe' }, () => {
    applyAutoStart(true)
    useEnvironment(t, { PORTABLE_EXECUTABLE_FILE: 'E:\\Apps\\DailyWorkMate-portable.exe' })
    applyAutoStart(true)
  })
  assert.deepEqual(settings, [{ openAtLogin: true, path: 'C:\\Temp\\2abc\\DailyWorkMate.exe' }, { openAtLogin: true, path: 'E:\\Apps\\DailyWorkMate-portable.exe' }])
})

test('Linux starts the AppImage itself, but not an unrelated AppImage whose terminal started the application', async t => {
  const config = mkdtempSync(path.join(os.tmpdir(), 'dailyworkmate-autostart-'))
  t.after(() => rmSync(config, { recursive: true, force: true }))
  useEnvironment(t, { ...none, XDG_CONFIG_HOME: config, APPIMAGE: '/home/me/My Apps/DailyWorkMate.AppImage', APPDIR: '/tmp/.mount_Daily1' })
  const entry = path.join(config, 'autostart', 'dailyworkmate.desktop')
  const command = () => readFileSync(entry, 'utf8').match(/^Exec=(.*)$/m)[1]
  await withProcess({ platform: 'linux', execPath: '/tmp/.mount_Daily1/dailyworkmate' }, () => applyAutoStart(true))
  assert.equal(command(), '"/home/me/My Apps/DailyWorkMate.AppImage"')
  await withProcess({ platform: 'linux', execPath: '/opt/DailyWorkMate/dailyworkmate' }, () => applyAutoStart(true))
  assert.equal(command(), '"/opt/DailyWorkMate/dailyworkmate"')
  await withProcess({ platform: 'linux' }, () => applyAutoStart(false))
  assert.equal(existsSync(entry), false)
})

test('source runs and demo profiles leave the installed application\'s login entry alone', async t => {
  const config = mkdtempSync(path.join(os.tmpdir(), 'dailyworkmate-autostart-'))
  t.after(() => { app.isPackaged = true; rmSync(config, { recursive: true, force: true }) })
  useEnvironment(t, { ...none, XDG_CONFIG_HOME: config })
  const entry = path.join(config, 'autostart', 'dailyworkmate.desktop')
  await withProcess({ platform: 'linux' }, () => applyAutoStart(true))
  writeFileSync(entry, 'installed')
  settings.length = 0
  const unchanged = async () => {
    for (const platform of ['linux', 'win32', 'darwin']) for (const enabled of [true, false]) await withProcess({ platform }, () => applyAutoStart(enabled))
    assert.equal(readFileSync(entry, 'utf8'), 'installed')
    assert.deepEqual(settings, [])
  }
  useEnvironment(t, { DAILYWORKMATE_DATA_DIR: path.join(config, 'demo') })
  await unchanged()
  useEnvironment(t, { DAILYWORKMATE_DATA_DIR: undefined })
  app.isPackaged = false
  await unchanged()
})
