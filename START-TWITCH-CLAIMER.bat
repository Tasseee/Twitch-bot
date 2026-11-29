@echo off
setlocal
cd /d "%~dp0"
title Twitch Claimer 1.10.1 - Two Accounts

rem Find Node.js, including the usual 64-bit installation directory.
where node >nul 2>nul
if errorlevel 1 if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
where node >nul 2>nul
if errorlevel 1 goto no_node
where npm >nul 2>nul
if errorlevel 1 goto no_npm
where npx >nul 2>nul
if errorlevel 1 goto no_npx

echo Starting Twitch Claimer 1.10.1 - Smart Automation...
echo The first start downloads Electron. Internet access is required.
echo.
call npx --yes electron@latest "%~dp0twitch-claimer-v2.js"
if errorlevel 1 (
  echo.
  echo Twitch Claimer could not be started. Check the messages above.
  pause
)
endlocal
exit /b 0

:no_node
echo Node.js is not installed or is not in PATH.
echo Install Node.js LTS from https://nodejs.org/ and enable Add to PATH.
start "" "https://nodejs.org/"
pause
exit /b 1

:no_npm
echo npm was not found. Please repair or reinstall Node.js LTS.
pause
exit /b 1

:no_npx
echo npx was not found. Please repair or reinstall Node.js LTS.
pause
exit /b 1
