@echo off
setlocal
cd /d "%~dp0"
title Twitch Claimer 1.10.2 - Two Accounts

where node >nul 2>nul
if errorlevel 1 if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
where node >nul 2>nul
if errorlevel 1 goto no_node
where npm >nul 2>nul
if errorlevel 1 goto no_npm

if not exist "%~dp0node_modules\electron\dist\electron.exe" (
  echo Installing the pinned Electron runtime 45.5.0...
  echo An internet connection is required for the first installation.
  call npm install --no-audit --no-fund
  if errorlevel 1 goto install_failed
)

if not exist "%~dp0node_modules\electron\dist\electron.exe" goto install_failed

echo Starting Twitch Claimer 1.10.2...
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
echo Electron 45.5.0 could not be installed.
echo Check your internet connection and try again.
pause
endlocal
exit /b 1
