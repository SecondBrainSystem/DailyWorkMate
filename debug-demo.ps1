param(
  # dev: run from source with your real data; isolated: separate demo profile; check: automated terminal-brain checks.
  [ValidateSet('', 'dev', 'isolated', 'check')]
  [string]$Mode = '',
  # Isolated mode: copy your current configuration and accounts into the demo profile first.
  [switch]$CopyMyData,
  # Isolated mode: delete the demo profile and start empty.
  [switch]$Fresh,
  # Open DevTools at startup (F12 or Ctrl+Shift+I toggles them at any time).
  [switch]$DevTools,
  # Copy Chromium logs and every renderer console message (including React development warnings) into this window.
  [switch]$Logging
)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

Write-Host '=== DailyWorkMate Debug / Demo ===' -ForegroundColor Cyan

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js was not found. Install Node.js 20 or newer and run this script again.' }
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { throw 'npm was not found. Reinstall Node.js with npm enabled.' }
if (-not (Test-Path -LiteralPath 'node_modules')) {
  Write-Host 'Installing locked dependencies...' -ForegroundColor Yellow
  npm ci
  if ($LASTEXITCODE -ne 0) { throw "npm ci failed with exit code $LASTEXITCODE" }
}

if (-not $Mode) {
  Write-Host ''
  Write-Host '  1  Debug with my data   - run from source (hot reload; F12 opens DevTools), uses ~/.dailyworkmate'
  Write-Host '  2  Isolated demo        - separate profile in tmp\debug-demo, can run next to the installed app'
  Write-Host '  3  Isolated demo + copy - like 2, starting from a copy of my configuration and accounts'
  Write-Host '  4  Terminal brain check - automated tests, real PowerShell check and UI screenshots (no model needed)'
  Write-Host ''
  switch (Read-Host 'Choose 1-4') {
    '1' { $Mode = 'dev' }
    '2' { $Mode = 'isolated' }
    '3' { $Mode = 'isolated'; $CopyMyData = $true }
    '4' { $Mode = 'check' }
    default { throw 'No mode chosen.' }
  }
}

function Start-DevApp {
  $env:NODE_ENV = 'development'
  if ($Logging) { $env:ELECTRON_ENABLE_LOGGING = '1' } else { Remove-Item Env:ELECTRON_ENABLE_LOGGING -ErrorAction SilentlyContinue }
  if ($DevTools) { $env:DAILYWORKMATE_DEVTOOLS = '1' } else { Remove-Item Env:DAILYWORKMATE_DEVTOOLS -ErrorAction SilentlyContinue }
  Write-Host 'DevTools: press F12 or Ctrl+Shift+I in the app window.' -ForegroundColor DarkGray
  Write-Host 'Starting the development build (close its window or press Ctrl+C here to stop)...' -ForegroundColor Yellow
  node scripts/dev.js
  if ($LASTEXITCODE -ne 0) { throw "The development build exited with code $LASTEXITCODE" }
}

switch ($Mode) {
  'dev' {
    # The application allows one instance per profile: a running copy would take over instead of the debug build.
    $running = Get-Process -Name 'DailyWorkMate' -ErrorAction SilentlyContinue
    if ($running) {
      Write-Host 'DailyWorkMate is running. It uses the same data and allows only one instance.' -ForegroundColor Yellow
      Write-Host 'Quit it from the tray first, or choose the isolated demo instead.' -ForegroundColor Yellow
      if ((Read-Host 'Continue anyway? (y/N)') -notmatch '^[yY]') { exit 0 }
    }
    Remove-Item Env:DAILYWORKMATE_DATA_DIR, Env:DAILYWORKMATE_COMPANION_HOME -ErrorAction SilentlyContinue
    Start-DevApp
  }
  'isolated' {
    $demo = Join-Path $PSScriptRoot 'tmp\debug-demo'
    $profileDir = Join-Path $demo 'profile'
    if ($Fresh -and (Test-Path -LiteralPath $demo)) {
      Write-Host "Removing the previous demo profile: $demo" -ForegroundColor Yellow
      Remove-Item -LiteralPath $demo -Recurse -Force
    }
    New-Item -ItemType Directory -Force -Path $profileDir | Out-Null
    if ($CopyMyData) {
      $source = Join-Path $HOME '.dailyworkmate'
      if (-not (Test-Path -LiteralPath $source)) { throw "No existing data at $source" }
      Write-Host "Copying configuration and accounts from $source (logs are skipped)..." -ForegroundColor Yellow
      Get-ChildItem -LiteralPath $source -File | Where-Object { $_.Extension -in '.json' } | Copy-Item -Destination $profileDir -Force
    }
    $env:DAILYWORKMATE_DATA_DIR = $profileDir
    $env:DAILYWORKMATE_COMPANION_HOME = Join-Path $demo 'companion'
    Write-Host "Demo profile: $profileDir" -ForegroundColor Green
    Write-Host 'If the installed app is running, its proxy port may be taken: change the port under API service in the demo.' -ForegroundColor DarkYellow
    Start-DevApp
  }
  'check' {
    $tests = @('tests/terminal/mirror.test.mjs', 'tests/terminal/host.test.mjs', 'tests/supervisor/supervisor.test.mjs', 'tests/renderer/terminal-brain.test.mjs')
    Write-Host 'Running terminal brain tests...' -ForegroundColor Yellow
    node --test @tests
    if ($LASTEXITCODE -ne 0) { throw "Tests failed with exit code $LASTEXITCODE" }

    Write-Host 'Checking the assistant in development mode (React warnings count as failures)...' -ForegroundColor Yellow
    node node_modules/electron/cli.js scripts/check-terminal-brain-dev.cjs
    if ($LASTEXITCODE -ne 0) { throw "Development-mode check failed with exit code $LASTEXITCODE" }

    Write-Host 'Building the application (the UI check uses the built renderer)...' -ForegroundColor Yellow
    npm run build
    if ($LASTEXITCODE -ne 0) { throw "Build failed with exit code $LASTEXITCODE" }

    Write-Host 'Checking a real PowerShell through the terminal supervisor...' -ForegroundColor Yellow
    $env:BRAIN_CHECK_HOST = 'out/main/terminalHost.js'
    node node_modules/electron/cli.js scripts/check-terminal-brain.cjs
    if ($LASTEXITCODE -ne 0) { throw "Terminal check failed with exit code $LASTEXITCODE" }

    if (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'companion/runtime/opencode-v2/node_modules/@opencode/cli/bin/opencode.exe')) {
      Write-Host 'Checking the terminal tools inside the real OpenCode program (MCP bridge)...' -ForegroundColor Yellow
      node scripts/check-terminal-brain-opencode.cjs
      if ($LASTEXITCODE -ne 0) { throw "OpenCode terminal tools check failed with exit code $LASTEXITCODE" }
    } else { Write-Host 'OpenCode runtime not installed (npm run companion:setup): skipping the OpenCode terminal tools check.' -ForegroundColor DarkYellow }

    Write-Host 'Checking the assistant UI (screenshots)...' -ForegroundColor Yellow
    $output = node node_modules/electron/cli.js scripts/check-terminal-brain-ui.cjs 2>&1 | Where-Object { $_ -notmatch 'ERROR:' }
    $code = $LASTEXITCODE
    $output | ForEach-Object { Write-Host $_ }
    if ($code -ne 0) { throw "UI check failed with exit code $code" }
    $shots = ($output | Select-String -Pattern '^Screenshots: (.+)$' | Select-Object -Last 1)
    if ($shots) {
      $folder = $shots.Matches[0].Groups[1].Value.Trim()
      Write-Host "Screenshots: $folder" -ForegroundColor Green
      Start-Process explorer.exe -ArgumentList "`"$folder`""
    }
    Write-Host ''
    Write-Host 'All terminal brain checks passed.' -ForegroundColor Green
  }
}
