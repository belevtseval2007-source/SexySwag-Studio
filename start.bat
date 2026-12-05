@echo off
rem Sexyswag Studio - run the built app.
rem Node.js was installed as a portable build, so PATH is set here for this window only.
setlocal
set "NODE_DIR=%USERPROFILE%\nodejs\node-v22.14.0-win-x64"
if not exist "%NODE_DIR%\node.exe" (
  echo Node.js not found in "%NODE_DIR%"
  echo Re-run the installation step or fix NODE_DIR in this file.
  pause
  exit /b 1
)
set "PATH=%NODE_DIR%;%PATH%"
set "ELECTRON_RUN_AS_NODE="
cd /d "%~dp0"
call npm start
if errorlevel 1 pause
