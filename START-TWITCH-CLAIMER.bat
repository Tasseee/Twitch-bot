@echo off
setlocal
cd /d "%~dp0"
title Twitch Claimer 1.10.3 - Two Accounts

where node >nul 2>nul
if errorlevel 1 if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
where node >nul 2>nul
if errorlevel 1 goto no_node
where npm >nul 2>nul
if errorlevel 1 goto no_npm

rem Electron 42+ downloads electron.exe on first CLI launch, not during npm install.
rem Install/repair the pinned npm package if it is missing or has a different version.
node -e "const p=require('./node_modules/electron/package.json');process.exit(p.version==='45.5.0'?0:1)" >nul 2>nul
if errorlevel 1 (
  echo Installing the pinned Electron npm package 45.5.0...
  call npm install --include=dev --no-audit --no-fund
  if errorlevel 1 goto install_failed
)

node -e "const p=require('./node_modules/electron/package.json');process.exit(p.version==='45.5.0'?0:1)" >nul 2>nul
if errorlevel 1 goto install_failed

echo Starting Twitch Claimer 1.10.3...
echo Electron downloads its runtime automatically on the first launch.
call npm start
set "APP_EXIT_CODE=%ERRORLEVEL%"
if not "%APP_EXIT_CODE%"=="0" (
  echo.
  echo Twitch Claimer exited with code %APP_EXIT_CODE%. Check the messages above.
  pause
)
endlocal & exit /b %APP_EXIT_CODE%

:no_node
echo Node.js is not installed or is not in PATH.
echo Install the current Node.js LTS from https://nodejs.org/ and enable Add to PATH.
start "" "https://nodejs.org/"
pause
endlocal
exit /b 1

:no_npm
echo npm was not found. Please repair or reinstall Node.js LTS.
pause
endlocal
exit /b 1

:install_failed
echo The pinned Electron npm package 45.5.0 could not be installed or verified.
echo Check the npm output and your internet connection, then start again.
pause
endlocal
exit /b 1
