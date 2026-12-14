@echo off
setlocal
cd /d "%~dp0" || exit /b 1
title SpinA - First setup
echo SpinA - Windows x64
echo.
if not exist "data\distillation\spina.sqlite" (
  echo No working library. Download SpinA.zip from the release page:
  echo https://github.com/YitiAnz127/SpinA/releases/tag/spina-project-20261214
  echo Or follow data\README.md for the full dataset.
  goto :failed
)
where.exe node.exe >nul 2>&1 || goto :node
where.exe npm.cmd >nul 2>&1 || goto :node
node.exe -e "const [m,n]=process.versions.node.split('.').map(Number);process.exit(process.arch==='x64' && (m>22 || m===22 && n>=19) ? 0 : 1)" || goto :node
if not exist "node_modules\" (
  echo Installing project dependencies. Internet access is required.
  call npm.cmd ci --ignore-scripts --no-fund
  if errorlevel 1 goto :failed
)
if exist "data\project-manifest.json" if not exist "node.exe" (
  call npm.cmd run setup:desktop -- --verify-data "data\project-manifest.json"
  if errorlevel 1 goto :failed
  goto :ready
)
call npm.cmd run setup:desktop
if errorlevel 1 goto :failed
:ready
echo.
echo Setup complete. Open SpinA.exe in this folder.
if /i not "%~1"=="--no-pause" pause
exit /b 0
:node
echo Please install Node.js 24 x64 with npm, then reopen this file.
echo https://nodejs.org/en/download
:failed
echo.
echo Setup incomplete. See README.md for prerequisites and troubleshooting.
if /i not "%~1"=="--no-pause" pause
exit /b 1
