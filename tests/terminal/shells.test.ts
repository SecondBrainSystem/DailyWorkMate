import test from 'node:test'
import assert from 'node:assert/strict'
import { discoverUnixShells, discoverWindowsShells, findPowerShell } from '../../src/main/terminal/shells.ts'

const legacy = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const env = { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', Path: 'C:\\tools;C:\\scoop\\shims', LOCALAPPDATA: 'C:\\Users\\qa\\AppData\\Local' }

test('PowerShell 7 is preferred, wherever it was installed', () => {
  const installed = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
  assert.deepEqual(findPowerShell(env, file => file === installed || file === legacy), { file: installed, modern: true })
  const scoop = 'C:\\scoop\\shims\\pwsh.exe'
  assert.deepEqual(findPowerShell(env, file => file === scoop || file === legacy), { file: scoop, modern: true })
  const store = 'C:\\Users\\qa\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe'
  assert.deepEqual(findPowerShell(env, file => file === store || file === legacy), { file: store, modern: true })
})

test('Windows PowerShell 5.1 is the fallback; nothing installed means unavailable', () => {
  assert.deepEqual(findPowerShell(env, file => file === legacy), { file: legacy, modern: false })
  assert.equal(findPowerShell(env, () => false), undefined)
})

test('Git Bash is found where its installer put it, not mistaken for another bash', () => {
  const installed = ['D:\\Tools\\Git\\git-cmd.exe', 'D:\\Tools\\Git\\bin\\bash.exe', legacy, 'C:\\msys64\\usr\\bin\\bash.exe', 'C:\\msys64\\bin\\bash.exe']
  const exists = (file: string) => installed.includes(file)
  assert.deepEqual(discoverWindowsShells({ ...env, Path: 'C:\\msys64\\usr\\bin;D:\\Tools\\Git\\cmd' }, exists).map(shell => [shell.label, shell.file]), [['Git Bash', 'D:\\Tools\\Git\\bin\\bash.exe']])
  assert.deepEqual(discoverWindowsShells(env, file => file === legacy), [], 'Windows PowerShell is listed separately only beside PowerShell 7')
  const both = [...installed, 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'C:\\tools\\nu.exe']
  assert.deepEqual(discoverWindowsShells(env, file => both.includes(file)).map(shell => shell.label), ['Windows PowerShell', 'Nushell'])
})

test('Unix shells: the login shell first, one entry per shell, missing files skipped', () => {
  const installed = ['/bin/bash', '/usr/bin/bash', '/bin/sh', '/opt/homebrew/bin/fish', '/bin/zsh', '/home/qa/.cargo/bin/nu']
  const shells = discoverUnixShells({ login: '/opt/homebrew/bin/fish', home: '/home/qa', list: '# shells\n/usr/bin/bash\n/bin/bash\n/bin/zsh\n/bin/ksh\n', exists: file => installed.includes(file) })
  assert.deepEqual(shells.map(shell => [shell.file, shell.label, shell.family]), [['/opt/homebrew/bin/fish', 'fish', 'fish'], ['/bin/zsh', 'zsh', 'zsh'], ['/usr/bin/bash', 'bash', 'bash'], ['/home/qa/.cargo/bin/nu', 'Nushell', 'nu'], ['/bin/sh', 'sh', 'plain']])
  assert.deepEqual(discoverUnixShells({ login: 'relative/sh', home: '/', list: '', exists: () => false }), [])
})
