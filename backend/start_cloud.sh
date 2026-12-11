#!/usr/bin/env bash
set -euo pipefail

# Start virtual display
Xvfb :99 -screen 0 1280x800x24 &

# Start VNC server (use -passwd or -passwdfile in production)
x11vnc -display :99 -forever -shared -rfbport 5900 -nopw &

# Start noVNC WebSocket proxy on port 6080
websockify --web=/usr/share/novnc/ 6080 localhost:5900 &

# Start FastAPI backend
exec uvicorn app.main:app --host 0.0.0.0 --port 8000
