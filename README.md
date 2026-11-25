# EmPilot

EmPilot is a Chrome/Edge Manifest V3 extension with a WXT + React side panel, a local FastAPI suggestion service, and two automation modes: tasks in the user's open Chrome session and Windows system-app tasks.

## Local development

1. Install Node.js 22+ and Python 3.11+.
2. Install extension dependencies and build:

   ```powershell
   npm install
   npm run build
   ```

3. Start the local API from the `backend` directory:

   ```powershell
   python -m venv .venv
   .\.venv\Scripts\Activate.ps1
   pip install -r requirements.txt
   uvicorn app.main:app --reload --host 127.0.0.1 --port 8000
   ```

4. Open `chrome://extensions` or `edge://extensions`, enable Developer mode, and load `.output/chrome-mv3` as an unpacked extension.
5. Open extension Options. Add the exact HTTPS origin of a test form site (localhost HTTP is allowed for development), save, and approve the API host permission when prompted. Open a form tab, click the extension toolbar button, then scan.

## Automation modes

Start the backend and open `http://127.0.0.1:8000/agent` (or the configured local server port). Choose **Browser task** for a URL or website task, or **System apps** to control the active desktop.

### Browser task

Choose **Existing Chrome** to attach to the currently open Chrome session, use its existing sign-in and browser data, and work in its current tab. If you have not enabled remote debugging for Chrome, this option reports a setup error instead of attaching; enable it at `chrome://inspect/#remote-debugging` and accept Chrome's permission prompt, then retry. Choosing **New Chromium** opens a clean, separate browser session that does not share your existing sign-in.

- Enter a start URL and a natural-language task, such as “Find the objectives on this page and enter the requested values.” EmPilot does not use system-wide mouse or keyboard input, so you can use other applications while it runs. The selected browser's active tab may navigate or change.
- A **Stop browser task** button appears in the dashboard and in the page being controlled. The in-page control opens a small local confirmation page in a new tab; the original Chrome session remains open.

- A verified profile is optional and is not selected automatically. If selected, its data and the task/page context are sent to the configured AI provider after you check consent.
- The browser task is instructed not to perform final Submit, Send, Delete, Purchase, Sign, or other irreversible confirmation actions. It can save ordinary in-progress changes when requested.

### System apps (Windows)

Use this mode for spreadsheets or applications already open on the desktop. Switch to the target app during the five-second countdown. The agent uses system-wide mouse and keyboard input, so do not interact with the computer while it is working. The dashboard shows a live preview of the foreground window and cursor, with **Pause/Resume**, **Stop**, and global **Esc-to-cancel** controls.

- The system-app agent uses Gemini to interpret active-screen screenshots and optionally a verified RAG profile plus up to four user-selected `.txt`, `.md`, `.csv`, `.tsv`, or `.json` files (25 KB each; 50,000 characters of combined reference context).
- Actions are limited to visible clicks, text entry, scrolling, and a small key allowlist; it cannot run terminal commands. The task is capped at 100 actions. If the same action repeats against an unchanged screen, EmPilot stops and reports that it is stuck.
- Task instructions, selected profile data, selected file text, and active-screen screenshots are sent to Gemini after explicit consent. This requires an interactive Windows session and the backend must remain bound to localhost.

`npm run dev` starts WXT's development workflow. Use `npm run zip` to package a production build.

## Local answer-key demo

The backend is intentionally not presented as a production RAG/LLM service. Until an approved retrieval provider is configured, it performs exact label matches against `backend/app/knowledge.json`; unmatched fields receive an empty value, zero confidence, and no citation. Add only verified, access-controlled facts in this format:

```json
[
  {
    "id": "profile-document-1",
    "title": "Verified profile",
    "content": "Evidence excerpt supporting the answer.",
    "answers": {
      "Full legal name": "A verified value"
    }
  }
]
```

The demo answer file is local application data and must not be committed with real personal data. Use a secured document store, per-user retrieval authorization, and a grounded LLM mapping provider before production use.

## Authentication and security boundaries

- Entra sign-in is optional. Register the extension's `chrome.identity.getRedirectURL("entra")` value as a **Single-page application (SPA)** redirect URI and configure the tenant, public client ID, and API scope in Options. The extension uses authorization code + PKCE and keeps only the short-lived access token in `chrome.storage.session`.
- This starter backend does **not** validate JWTs. `AUTH_REQUIRED=true` deliberately fails closed with HTTP 503 rather than pretending to validate a token. Do not expose it to a network or use it with real user data until real issuer, audience, signature, and tenant/authorization checks are implemented.
- The local API allows CORS from any origin by default for local development. Set `CORS_ORIGINS` to explicit extension origins before deployment.
- Configure HTTPS for non-local backend URLs. The extension requests optional host permission only for the configured API origin. Approved form sites are not permanent host permissions; inspection uses `activeTab` + `scripting` after the user opens the extension on that tab.
- Collected field data is limited to label, type, required state, and select/radio options. Password, hidden, file, and submit controls are excluded. Avoid including sensitive values in document citations or backend logs.
- Configure and deploy a production backend with JWT validation, rate limits, PII-safe audit events, retrieval ACLs, data retention controls, and operational monitoring. Confirm target-site terms and internal policy before deployment.

## Tests

```powershell
npm test
npm run typecheck
pytest backend/tests
```

## Current limitations

- The local service is a contract/demo implementation, not Azure AI Search, vector retrieval, or an LLM. It does not create audit events.
- Entra auth in the extension is a client flow; production authorization and token verification must be implemented at the backend before use.
- Form controls inside cross-origin frames and shadow roots are not scanned.
- System-app automation is Windows-only, uses Gemini for screen interpretation, supports only the documented action set and selected text-file formats, and is not unrestricted operating-system access. Browser tasks use either the attached Chrome session or a separate Chromium session, depending on the selected mode. Screenshots/page context may be sent to the configured AI provider as described above.


    # 1. Activate the virtual environment                                                                                         
    Set-ExecutionPolicy -Scope Process -ExecutionPolicy RemoteSigned                                                              
    .\.venv\Scripts\Activate.ps1                                                                                                  
                                                                                                                                  
    # 2. (Optional, if not installed yet) Install backend dependencies                                                            
    pip install -r backend\requirements.txt                                                                                       
                                                                                                                                  
    # 3. Start the FastAPI server                                                                                                 
    uvicorn backend.app.main:app --reload --host 127.0.0.1 --port 8000 