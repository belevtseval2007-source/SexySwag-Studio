@echo off
rem Sexyswag Studio - development mode (Vite dev server + Electron with hot reload).
rem Uses Node.js 22+ (from PATH or the bundled portable build), then starts npm.
setlocal

rem Discover Node.js: use one in PATH if present, otherwise the bundled portable build.
set "NODE_BIN="
where node >nul 2>nul && set "NODE_BIN=node"

if not defined NODE_BIN (
  set "NODE_DIR=%USERPROFILE%\nodejs\node-v22.14.0-win-x64"
  if exist "%NODE_DIR%\node.exe" (
    set "PATH=%NODE_DIR%;%PATH%"
    set "NODE_BIN=node"
  ) else (
    echo Node.js 22+ not found in PATH or "%NODE_DIR%"
    echo Install Node.js from https://nodejs.org and re-run this file.
    pause
    exit /b 1
  )
)

set "ELECTRON_RUN_AS_NODE="
cd /d "%~dp0"
call npm run dev
if errorlevel 1 pause