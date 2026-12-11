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

---

## 4. Enterprise Self-Hosting (Windows — No Chrome Web Store)

For company-managed Windows machines, EmPilot can be deployed silently via Windows Registry without requiring users to visit the Chrome Web Store.

### How it works
The FastAPI backend serves the extension file and an update manifest. A registry entry tells Chrome to install the extension automatically from that URL.

```
Backend server  ──► /ext/empilot.crx           (extension binary)
                ──► /ext/update_manifest.xml    (version/update info)

User's Chrome   ──► reads registry key ──► downloads & installs extension silently
```

### Extension Details
| Field | Value |
| :--- | :--- |
| Extension ID | `jfnmdcocfabfnhkfdgcpfnnfpcneepoe` |
| Key file | `extension.pem` (**never commit — keep secure**) |
| Served at | `GET /ext/empilot.crx` |
| Update manifest | `GET /ext/update_manifest.xml` |

### Build & Package

Run once after any code change. Replace the URL with your server's address:

```powershell
.\deploy\build-and-package.ps1 -ServerUrl "http://YOUR_SERVER_IP:8000"
```

This script:
1. Runs `npm run build` (WXT)
2. Packs `.crx` using Chrome and your `extension.pem`
3. Copies `empilot.crx` to `backend/app/static/`
4. Writes `backend/app/static/update_manifest.xml` with the correct URL and version
5. Writes `deploy/empilot-install.reg` with the correct registry value

### Deploy the Backend

```bash
cd backend
uvicorn app.main:app --host 0.0.0.0 --port 8000
```

Verify the files are reachable:
- `http://YOUR_SERVER_IP:8000/ext/empilot.crx`
- `http://YOUR_SERVER_IP:8000/ext/update_manifest.xml`

### Deploy to User Machines (IT step)

Give `deploy/empilot-install.reg` to IT. On each user's machine, run as **Administrator**:

```
Right-click empilot-install.reg → Merge → Yes
```

Or push silently via Group Policy:
1. Open **Group Policy Management** → create/edit a GPO
2. Navigate to `Computer Configuration → Preferences → Windows Settings → Registry`
3. Add key: `HKLM\SOFTWARE\Policies\Google\Chrome\ExtensionInstallForcelist`
4. Value name: `1`, Value data: `jfnmdcocfabfnhkfdgcpfnnfpcneepoe;http://YOUR_SERVER_IP:8000/ext/update_manifest.xml`

Chrome installs EmPilot silently on next launch. No user action required.

### Updating the Extension

1. Bump `version` in `package.json`
2. Re-run `.\deploy\build-and-package.ps1 -ServerUrl "http://YOUR_SERVER_IP:8000"`
3. Restart the backend
4. Chrome auto-updates within ~5 hours (or immediately on browser restart)

No registry changes needed for updates — Chrome polls the update manifest automatically.

### To Remove
Run `deploy/empilot-remove.reg` as Administrator, or remove the GPO entry.
