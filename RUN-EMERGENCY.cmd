@echo off
REM run-emergency — Windows double-click entry point.
REM
REM Thin wrapper that calls scripts/run-all.ps1 with an execution-policy bypass
REM and pauses on exit so the output is readable from Explorer. See the header
REM of scripts/run-all.ps1 for what the launcher does and does not cover.

setlocal
cd /d "%~dp0"
powershell -ExecutionPolicy Bypass -File ".\scripts\run-all.ps1"
if errorlevel 1 (
  echo.
  echo Emergency run failed. Check terminal output above.
  pause
  exit /b 1
)
echo.
echo Emergency run completed.
pause
