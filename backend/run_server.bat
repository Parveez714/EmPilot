@echo off
cd /d "%~dp0"
title EmPilot Server (Port 8005)
echo ========================================================
echo Starting EmPilot server on port 8005...
echo ========================================================
echo.
echo Dashboard URL: http://127.0.0.1:8005/agent
echo.
call .venv\Scripts\activate.bat
python -m uvicorn app.main:app --host 127.0.0.1 --port 8005
pause
