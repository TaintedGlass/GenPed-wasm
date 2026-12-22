@echo off
setlocal
title GenPed
cd /d "%~dp0.."

where node >nul 2>nul
if errorlevel 1 goto no_node

node "web\scripts\start.mjs"
set "status=%errorlevel%"
if not "%status%"=="0" pause
exit /b %status%

:no_node
echo.
echo   Node.js is required to run GenPed, and it is not installed.
echo.
echo   Opening https://nodejs.org/ now. Install the LTS version,
echo   then double-click this file again.
echo.
start "" "https://nodejs.org/"
pause
exit /b 1
