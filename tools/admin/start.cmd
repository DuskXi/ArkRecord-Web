@echo off
rem Start the ArkRecord admin app. Installs Electron on the first run. See README.md.
setlocal
cd /d "%~dp0"
if exist "%LOCALAPPDATA%\nvm\v22.21.1\node.exe" set "PATH=%LOCALAPPDATA%\nvm\v22.21.1;%PATH%"
if not exist node_modules\electron\dist\electron.exe (
  call npm ci --no-audit --no-fund || exit /b 1
  node node_modules\electron\install.js || exit /b 1
)
start "" node_modules\electron\dist\electron.exe .
