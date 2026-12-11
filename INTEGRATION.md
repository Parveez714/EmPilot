# EmPilot (RAG-Form) Developer Integration Guide

This guide explains how **EmPilot (RAG-Form)** is structured and how to integrate its browser-level form-filling and automation capabilities into an existing system.

---

## 1. Architecture Overview

EmPilot consists of two main components:

1. **FastAPI Backend & Agent Dashboard (`backend/app/`)**
   - **`main.py`**: FastAPI application exposing RAG fill endpoints, browser-task lifecycle endpoints, and the `/agent` web dashboard.
   - **`browser_tasks.py` & `agent_runner.py`**: `BrowserTaskManager` orchestrates autonomous browser tasks using `browser-use` and Gemini.
   - **`knowledge.json`**: Local fallback knowledge/profile store used when no external RAG API is configured.
   - **`agent_dashboard.html`**: Standalone web UI served at `/agent` for launching and monitoring browser tasks.

2. **Browser Extension (`entrypoints/` & `src/shared/`)**
   - Built with **WXT** (`wxt.config.ts`) and TypeScript.
   - **`src/shared/page-bridge.ts`**: Reads form questions/fields from the active web page DOM and applies suggested values.
   - **`entrypoints/sidepanel/` & `entrypoints/options/`**: Extension UI for reviewing suggestions and configuring settings.
   - **`entrypoints/background.ts`**: Background service worker coordinating extension state and backend calls.

---

## 2. Prerequisites & Configuration

### Backend Environment Variables (`backend/.env`)
Configure these in `backend/.env` (or your host environment):

| Variable | Description | Default |
| :--- | :--- | :--- |
| `GEMINI_MODEL` | Gemini model used for browser/fill tasks | `gemini-3.5-flash-lite` |
| `RAG_API_URL` | External RAG endpoint URL (if integrating with your own RAG service) | `""` (uses local `knowledge.json`) |
| `RAG_API_KEY` | Bearer/API key for `RAG_API_URL` | `""` |
| `KNOWLEDGE_FILE` | Path to local JSON knowledge file | `backend/app/knowledge.json` |
| `CORS_ORIGINS` | Comma-separated allowed origins for CORS | `*` |
| `AUTH_REQUIRED` | Enable token/issuer/audience validation (`true`/`false`) | `false` |
| `AUTH_ISSUER` | Expected JWT/auth issuer when `AUTH_REQUIRED=true` | `""` |
| `AUTH_AUDIENCE` | Expected JWT/auth audience when `AUTH_REQUIRED=true` | `""` |

### Running Locally
- **Backend**:
  ```bash
  cd backend
  .venv\Scripts\uvicorn.exe app.main:app --host 127.0.0.1 --port 8000
  ```
- **Dashboard**: Open `http://127.0.0.1:8000/agent`
- **Health Check**: `GET http://127.0.0.1:8000/health`

---

## 3. Integration Options

### Option A: Connect Your Existing RAG Service
To use your own RAG/knowledge backend instead of `backend/app/knowledge.json`:
1. Set `RAG_API_URL` and `RAG_API_KEY` in `backend/.env`.
2. Ensure your RAG endpoint accepts the fill request payload and returns suggestions matching `FillResponse` (`{"suggestions": [...]}`).

### Option B: Call the Form-Fill API Directly
Your existing frontend or service can call the backend's RAG fill endpoints:
- **`GET /api/agent/profiles`** — List available verified RAG profiles.
- **`POST /api/agent/fill`** — Request form-field suggestions using a profile/context.
- **`POST /fill-suggestions`** — Returns `FillResponse` with suggested values for detected form fields.

### Option C: Trigger Autonomous Browser Tasks Programmatically
To launch and control browser automation from your own application:
1. **Start a task**:
   - `POST /api/agent/browser-task` (returns `202 Accepted` with `task_id`)
   - Supports `chrome_open` (uses existing Chrome session/sign-in) or `chromium` (launches a clean Chromium session).
2. **Poll task status**:
   - `GET /api/agent/browser-tasks/{task_id}`
3. **Cancel a running task**:
   - `POST /api/agent/browser-tasks/{task_id}/cancel`
   - Or open `GET /api/agent/browser-tasks/{task_id}/stop`

### Option D: Open in a Dedicated Tab / Popup (No `<iframe>` Needed)
If your existing UI doesn't have space for an embedded `<iframe>`, open the `/agent` dashboard (or noVNC cloud browser on port `6080`) in a dedicated tab or popup window:
```html
<button onclick="window.open('https://your-host/agent', 'empilot', 'width=1280,height=800')">
  Open EmPilot
</button>
```
When hosted on a remote Linux/Docker server, `/agent` automatically displays the interactive noVNC cloud browser.
