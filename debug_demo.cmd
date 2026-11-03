@echo off
rem Debug or demo DailyWorkMate from source. Without arguments a menu opens.
rem   debug_demo.cmd -Mode dev                 run from source with your data (add -DevTools to open DevTools)
rem   debug_demo.cmd -Mode isolated [-Fresh]   separate demo profile in tmp\debug-demo
rem   debug_demo.cmd -Mode isolated -CopyMyData  demo profile starting from a copy of your configuration
rem   debug_demo.cmd -Mode check               automated terminal brain checks with screenshots
rem   add -Logging to copy renderer console output (React development warnings) into this window
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0debug-demo.ps1" %*
if errorlevel 1 (
  echo.
  echo Debug/demo run failed. Review the error above.
  pause
  exit /b 1
)
echo.
echo Press any key to close this window.
pause >nul
