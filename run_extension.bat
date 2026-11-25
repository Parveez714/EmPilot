@echo off
set "EXT_DIR=%~dp0.output\chrome-mv3"
if not exist "%EXT_DIR%" set "EXT_DIR=%~dp0.output\chrome-mv3-dev"
echo Launching Chrome with EmPilot loaded from %EXT_DIR%...
start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" --load-extension="%EXT_DIR%" "http://127.0.0.1:8000/test-form"
