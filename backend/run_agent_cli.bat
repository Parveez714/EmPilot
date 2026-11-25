@echo off
cd /d "%~dp0"
title EmPilot Browser Agent CLI
echo ========================================================
echo Running EmPilot Browser Agent via CLI...
echo ========================================================
echo.
call .venv\Scripts\activate.bat
python app/agent_runner.py --url http://127.0.0.1:8005/test-form --profile profile-parveez-002 --mode chromium
pause
