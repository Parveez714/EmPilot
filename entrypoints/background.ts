import { defineBackground } from "wxt/utils/define-background";
import { type ExtensionSettings, type FillSuggestion, type FormField, type WorkerRequest, type WorkerResponse } from "../src/shared/types";
import { clearToken, readSettings, readToken, writeSettings, writeToken } from "../src/shared/storage";
import { fillFormField, scanFormFields, submitFormOnPage } from "../src/shared/page-bridge";

export default defineBackground(() => {
  // 1. Click on action opens side panel
  chrome.action.onClicked.addListener((tab) => {
    if (tab.id !== undefined) void chrome.sidePanel.open({ tabId: tab.id });
  });

  // 2. Notification click opens side panel and activates target tab
  chrome.notifications?.onClicked?.addListener((notificationId) => {
    if (notificationId.startsWith("autofill-tab-")) {
      const tabId = parseInt(notificationId.replace("autofill-tab-", ""), 10);
      if (!isNaN(tabId)) {
        chrome.tabs.update(tabId, { active: true }, (tab) => {
          if (tab && tab.windowId) {
            chrome.windows.update(tab.windowId, { focused: true });
          }
          if ("sidePanel" in chrome && "open" in chrome.sidePanel) {
            void chrome.sidePanel.open({ tabId }).catch(() => {});
          }
        });
      }
    }
  });

  // 3. Autonomous Background Form Detection & Auto-fill when visiting approved sites
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status === "complete" && tab.url) {
      void handleAutoFillForTab(tabId, tab.url);
    }
  });

  // 4. Runtime messaging router
  chrome.runtime.onMessage.addListener((request: WorkerRequest | { type: "AGENT_COMMAND"; payload: AgentCommandPayload }, _sender, sendResponse) => {
    if ((request as { type?: string }).type === "AGENT_COMMAND") {
      void handleAgentCommand((request as { payload: AgentCommandPayload }).payload)
        .then(sendResponse)
        .catch((error: unknown) => {
          sendResponse({ ok: false, error: error instanceof Error ? error.message : "Agent command failed." });
        });
      return true;
    }

    void handleRequest(request as WorkerRequest)
      .then(sendResponse)
      .catch((error: unknown) => {
        sendResponse({ ok: false, error: error instanceof Error ? error.message : "Unexpected extension error." });
      });
    return true;
  });
});

interface AgentCommandPayload {
  action: string;
  tabId?: number | null;
  url?: string;
  selector?: string;
  text?: string;
  submit?: boolean;
  ms?: number;
}

function waitForTabLoad(tabId: number, timeoutMs = 8000): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve();
    };
    const listener = (updatedId: number, info: { status?: string }) => {
      if (updatedId === tabId && info.status === "complete") {
        finish();
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function handleAgentCommand(cmd: AgentCommandPayload): Promise<Record<string, unknown>> {
  if (cmd.action === "ping") {
    return { ok: true };
  }

  if (cmd.action === "open_tab") {
    if (!cmd.url) throw new Error("Missing url for open_tab");
    const tab = await chrome.tabs.create({ url: cmd.url, active: true });
    if (tab.id !== undefined) {
      await waitForTabLoad(tab.id);
      const updated = await chrome.tabs.get(tab.id);
      return { ok: true, tabId: tab.id, url: updated.url || cmd.url, title: updated.title || "" };
    }
    return { ok: true, url: cmd.url };
  }

  const tabId = cmd.tabId ?? (await getActiveTab()).id;
  if (tabId === undefined) throw new Error("No target tabId available");

  if (cmd.action === "navigate") {
    if (!cmd.url) throw new Error("Missing url for navigate");
    await chrome.tabs.update(tabId, { url: cmd.url });
    await waitForTabLoad(tabId);
    const updated = await chrome.tabs.get(tabId);
    return { ok: true, tabId, url: updated.url || cmd.url, title: updated.title || "" };
  }

  if (cmd.action === "wait") {
    const ms = Math.min(Math.max(Number(cmd.ms) || 3000, 500), 15000);
    await new Promise((r) => setTimeout(r, ms));
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({
        url: window.location.href,
        title: document.title,
        text: (document.body?.innerText || "").slice(0, 10000)
      })
    });
    return { ok: true, tabId, ...(results[0]?.result ?? {}) };
  }

  if (cmd.action === "click") {
    if (!cmd.selector && !cmd.text) throw new Error("Missing selector or text for click");
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (selector: string | undefined, matchText: string | undefined) => {
        let el: HTMLElement | null = selector ? document.querySelector<HTMLElement>(selector) : null;
        if (!el && matchText) {
          const needle = matchText.trim().toLowerCase();
          const candidates = Array.from(
            document.querySelectorAll<HTMLElement>(
              'button, a, [role="button"], [role="link"], [role="menuitem"], [role="tab"], input[type="submit"], input[type="button"]'
            )
          ).filter((c) => c.offsetParent !== null || c.getClientRects().length > 0);
          el =
            candidates.find((c) => (c.innerText || c.getAttribute("aria-label") || c.title || "").trim().toLowerCase() === needle) ??
            candidates.find((c) => (c.innerText || c.getAttribute("aria-label") || c.title || "").trim().toLowerCase().includes(needle)) ??
            null;
        }
        if (!el) throw new Error(`Element not found: ${selector || matchText}`);
        el.scrollIntoView({ block: "center", behavior: "instant" });
        el.click();
      },
      args: [cmd.selector, cmd.text]
    });
    return { ok: true, tabId };
  }

  if (cmd.action === "type") {
    if (!cmd.selector) throw new Error("Missing selector for type");
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (selector: string, text: string, submit: boolean) => {
        const el = document.querySelector<HTMLElement>(selector);
        if (!el) throw new Error(`Element not found: ${selector}`);
        el.scrollIntoView({ block: "center", behavior: "instant" });
        el.focus();

        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          if (setter) {
            setter.call(el, text);
          } else {
            el.value = text;
          }
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        } else if (el.isContentEditable) {
          el.textContent = text;
          el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
        } else {
          throw new Error(`Element is not editable: ${selector}`);
        }

        if (submit) {
          const enterInit: KeyboardEventInit = {
            key: "Enter",
            code: "Enter",
            keyCode: 13,
            which: 13,
            bubbles: true,
            cancelable: true
          };
          el.dispatchEvent(new KeyboardEvent("keydown", enterInit));
          el.dispatchEvent(new KeyboardEvent("keypress", enterInit));
          el.dispatchEvent(new KeyboardEvent("keyup", enterInit));
        }
      },
      args: [cmd.selector, cmd.text ?? "", Boolean(cmd.submit)]
    });
    return { ok: true, tabId };
  }

  if (cmd.action === "get_dom") {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const isVisible = (el: HTMLElement): boolean => {
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) return false;
          const style = window.getComputedStyle(el);
          return style.visibility !== "hidden" && style.display !== "none";
        };

        const buildSelector = (el: HTMLElement): string => {
          if (el.id && document.querySelectorAll(`#${CSS.escape(el.id)}`).length === 1) {
            return `#${CSS.escape(el.id)}`;
          }
          const testId = el.getAttribute("data-testid");
          if (testId && document.querySelectorAll(`[data-testid="${CSS.escape(testId)}"]`).length === 1) {
            return `[data-testid="${CSS.escape(testId)}"]`;
          }
          const ariaLabel = el.getAttribute("aria-label");
          if (ariaLabel && document.querySelectorAll(`${el.tagName.toLowerCase()}[aria-label="${CSS.escape(ariaLabel)}"]`).length === 1) {
            return `${el.tagName.toLowerCase()}[aria-label="${CSS.escape(ariaLabel)}"]`;
          }
          const placeholder = el.getAttribute("placeholder");
          if (placeholder && document.querySelectorAll(`${el.tagName.toLowerCase()}[placeholder="${CSS.escape(placeholder)}"]`).length === 1) {
            return `${el.tagName.toLowerCase()}[placeholder="${CSS.escape(placeholder)}"]`;
          }
          const name = el.getAttribute("name");
          if (name && document.querySelectorAll(`${el.tagName.toLowerCase()}[name="${CSS.escape(name)}"]`).length === 1) {
            return `${el.tagName.toLowerCase()}[name="${CSS.escape(name)}"]`;
          }
          const parts: string[] = [];
          let cur: HTMLElement | null = el;
          while (cur && cur !== document.body && parts.length < 5) {
            const tag = cur.tagName.toLowerCase();
            if (cur.id && document.querySelectorAll(`#${CSS.escape(cur.id)}`).length === 1) {
              parts.unshift(`#${CSS.escape(cur.id)}`);
              break;
            }
            const parent: HTMLElement | null = cur.parentElement;
            if (!parent) {
              parts.unshift(tag);
              break;
            }
            const siblings = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName);
            const idx = siblings.indexOf(cur) + 1;
            parts.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${idx})` : tag);
            cur = parent;
          }
          return parts.join(" > ");
        };

        const interactive = Array.from(
          document.querySelectorAll<HTMLElement>(
            'a, button, input, textarea, select, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [contenteditable="true"]'
          )
        )
          .filter(isVisible)
          .slice(0, 60)
          .map((el) => {
            const label = (
              el.innerText ||
              el.getAttribute("aria-label") ||
              el.getAttribute("placeholder") ||
              el.getAttribute("title") ||
              ""
            )
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 80);
            const entry: Record<string, string> = {
              tag: el.tagName.toLowerCase(),
              selector: buildSelector(el)
            };
            if (label) entry.label = label;
            if (el instanceof HTMLInputElement) {
              entry.type = el.type || "text";
              if (el.value) entry.value = el.value.slice(0, 60);
            } else if (el instanceof HTMLTextAreaElement && el.value) {
              entry.value = el.value.slice(0, 60);
            }
            return entry;
          });

        return {
          url: window.location.href,
          title: document.title,
          text: (document.body?.innerText || "").slice(0, 10000),
          elements: interactive
        };
      }
    });
    return { ok: true, tabId, ...(results[0]?.result ?? {}) };
  }

  throw new Error(`Unknown action: ${cmd.action}`);
}

async function handleAutoFillForTab(tabId: number, tabUrl: string): Promise<void> {
  try {
    const parsed = new URL(tabUrl);
    const settings = await readSettings();
    if (!settings.allowedOrigins.includes(parsed.origin)) return;

    // Wait 1.5 seconds for dynamic form controls (like MS Forms / React) to finish rendering
    await new Promise((r) => setTimeout(r, 1500));

    // Inspect form controls
    const result = await chrome.scripting.executeScript({
      target: { tabId },
      func: scanFormFields
    });
    const fields = result[0]?.result as FormField[] | undefined;
    if (!fields || fields.length === 0) return;

    // Request RAG suggestions from backend
    const accessToken = await getValidToken();
    const response = await fetch(`${settings.apiUrl.replace(/\/+$/, "")}/fill-suggestions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {})
      },
      body: JSON.stringify({
        fields,
        user_email: settings.userEmail || "parveezbackup@gmail.com"
      })
    });
    if (!response.ok) return;

    const payload: unknown = await response.json();
    if (
      typeof payload !== "object" ||
      payload === null ||
      !("suggestions" in payload) ||
      !Array.isArray(payload.suggestions) ||
      !payload.suggestions.every(isFillSuggestion)
    ) return;

    const suggestions = payload.suggestions;

    // Automatically fill the fields on the webpage
    const fillable = suggestions
      .filter((s) => s.proposed_value && s.proposed_value.trim().length > 0 && s.confidence >= 0.5)
      .map((s) => ({ fieldId: s.field_id, value: s.proposed_value }));

    let filledCount = 0;
    if (fillable.length > 0) {
      const fillRes = await chrome.scripting.executeScript({
        target: { tabId },
        func: executeFillOnPage,
        args: [fillable]
      });
      filledCount = (fillRes[0]?.result as number) || fillable.length;
    }

    // Store latest inspection result in session storage for the SidePanel to display
    await chrome.storage.session.set({
      latestRAGResult: {
        tabId,
        url: tabUrl,
        timestamp: Date.now(),
        fields,
        suggestions
      }
    });

    // Notify any open side panel
    void chrome.runtime.sendMessage({
      type: "AUTONOMOUS_FILL_COMPLETE",
      tabId,
      fields,
      suggestions
    }).catch(() => {});

    // Send Web Notification to user
    try {
      chrome.notifications.create(`autofill-tab-${tabId}`, {
        type: "basic",
        iconUrl: chrome.runtime.getURL("wxt.svg"),
        title: "⚡ Form Auto-Filled!",
        message: `${filledCount} of ${fields.length} fields filled. Click here to review in Side Panel before submission.`,
        priority: 2
      });
    } catch {
      // Ignore notification failures if notifications unsupported
    }
  } catch {
    // Ignore errors for non-matching background tabs
  }
}

async function handleRequest(request: WorkerRequest): Promise<WorkerResponse> {
  switch (request.type) {
    case "GET_SETTINGS":
      return { ok: true, settings: await readSettings() };
    case "SAVE_SETTINGS":
      await saveSettings(request.settings);
      return { ok: true, message: "Settings saved." };
    case "SIGN_IN":
      await signIn();
      return { ok: true, message: "Signed in. The access token is held for this browser session only." };
    case "SIGN_OUT":
      await clearToken();
      return { ok: true, message: "Signed out." };
    case "SCAN_ACTIVE_TAB":
      return scanActiveTab();
    case "FILL_FIELD":
      return fillActiveField(request.fieldId, request.value);
    case "FILL_ALL_FIELDS":
      return fillAllActiveFields(request.items);
    case "SUBMIT_ACTIVE_FORM":
      return submitActiveForm();
    case "NAVIGATE_AND_AUTOFILL":
      return navigateAndAutofill(request.url);
  }
}

async function navigateAndAutofill(url: string): Promise<WorkerResponse> {
  const parsed = new URL(url);
  const settings = await readSettings();

  // If origin not yet approved, automatically add it
  if (!settings.allowedOrigins.includes(parsed.origin)) {
    settings.allowedOrigins.push(parsed.origin);
    await writeSettings(settings);
  }

  // Open the tab
  const tab = await chrome.tabs.create({ url, active: true });
  return { ok: true, message: `Opened ${parsed.hostname}. Auto-filling will execute upon page load.` };
}

async function submitActiveForm(): Promise<WorkerResponse> {
  const tab = await getActiveTab();
  await ensureApprovedTab(tab);
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id! },
    func: submitFormOnPage
  });
  if (results[0]?.result !== true) {
    throw new Error("Could not find a submit button on this page to trigger.");
  }
  return { ok: true, submitted: true, message: "Form submitted successfully." };
}

async function saveSettings(settings: ExtensionSettings): Promise<void> {
  const api = new URL(settings.apiUrl);
  if (api.protocol !== "https:" && !isLocalhost(api.hostname)) {
    throw new Error("Use HTTPS for non-local API endpoints.");
  }
  if (api.username || api.password || api.search || api.hash) {
    throw new Error("The API URL must contain only an origin and optional path.");
  }
  for (const origin of settings.allowedOrigins) {
    const parsed = new URL(origin);
    if (parsed.origin !== origin || (parsed.protocol !== "https:" && !isLocalhost(parsed.hostname))) {
      throw new Error(`Approved site must be an HTTPS origin: ${origin}`);
    }
  }
  await writeSettings(settings);
}

async function scanActiveTab(): Promise<WorkerResponse> {
  const tab = await getActiveTab();
  await ensureApprovedTab(tab);
  const result = await chrome.scripting.executeScript({
    target: { tabId: tab.id! },
    func: scanFormFields
  });
  const fields = result[0]?.result;
  if (!fields) throw new Error("Could not inspect this page. Reload it and try again.");
  const settings = await readSettings();
  const accessToken = await getValidToken();
  const response = await fetch(`${settings.apiUrl.replace(/\/+$/, "")}/fill-suggestions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {})
    },
    body: JSON.stringify({
      fields,
      user_email: settings.userEmail || "parveezbackup@gmail.com"
    })
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Suggestion service returned ${response.status}: ${detail.slice(0, 300)}`);
  }
  const payload: unknown = await response.json();
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("suggestions" in payload) ||
    !Array.isArray(payload.suggestions) ||
    !payload.suggestions.every(isFillSuggestion)
  ) {
    throw new Error("Suggestion service returned an invalid response.");
  }
  return { ok: true, fields, suggestions: payload.suggestions };
}

async function fillActiveField(fieldId: string, value: string): Promise<WorkerResponse> {
  const tab = await getActiveTab();
  await ensureApprovedTab(tab);
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id! },
    func: fillFormField,
    args: [fieldId, value]
  });
  if (results[0]?.result !== true) {
    throw new Error("The field could not be filled. It may have changed since the scan.");
  }
  return { ok: true, message: "Field filled. The form was not submitted." };
}

function executeFillOnPage(fieldsToFill: Array<{ fieldId: string; value: string }>): number {
  let count = 0;

  function dispatchFieldEvents(element: HTMLElement): void {
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function highlight(element: HTMLElement): void {
    element.dataset.embassyFilled = "true";
    element.style.outline = "2px solid #167a58";
    element.style.outlineOffset = "2px";
  }

  for (const item of fieldsToFill) {
    if (!item.value) continue;

    const members = Array.from(
      document.querySelectorAll<HTMLElement>("[data-embassy-field-id]")
    ).filter((el) => el.getAttribute("data-embassy-field-id") === item.fieldId);

    if (members.length === 0) continue;
    const first = members[0];

    if (first instanceof HTMLInputElement && first.type === "radio") {
      const selected = members.find((member) => (member as HTMLInputElement).value === item.value);
      if (selected instanceof HTMLInputElement) {
        selected.checked = true;
        dispatchFieldEvents(selected);
        highlight(selected);
        count++;
      }
    } else if (first instanceof HTMLInputElement && first.type === "checkbox") {
      const norm = item.value.trim().toLowerCase();
      if (!["yes", "no", "true", "false", "1", "0"].includes(norm)) continue;
      first.checked = ["yes", "true", "1"].includes(norm);
      dispatchFieldEvents(first);
      highlight(first);
      count++;
    } else if (first instanceof HTMLSelectElement) {
      first.value = item.value;
      dispatchFieldEvents(first);
      highlight(first);
      count++;
    } else if (first instanceof HTMLInputElement || first instanceof HTMLTextAreaElement) {
      const proto = Object.getPrototypeOf(first);
      const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
      if (descriptor && descriptor.set) {
        descriptor.set.call(first, item.value);
      } else {
        first.value = item.value;
      }
      dispatchFieldEvents(first);
      highlight(first);
      count++;
    }
  }
  return count;
}

async function fillAllActiveFields(items: Array<{ fieldId: string; value: string }>): Promise<WorkerResponse> {
  const tab = await getActiveTab();
  await ensureApprovedTab(tab);
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id! },
    func: executeFillOnPage,
    args: [items]
  });

  const filledCount = Number(results[0]?.result ?? 0);
  return { ok: true, filledCount, message: `Filled ${filledCount} fields in the active form.` };
}

async function getActiveTab(): Promise<chrome.tabs.Tab> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id || !tab.url) throw new Error("No active webpage is available.");
  return tab;
}

async function ensureApprovedTab(tab: chrome.tabs.Tab): Promise<void> {
  const url = new URL(tab.url!);
  const settings = await readSettings();
  if (!settings.allowedOrigins.includes(url.origin)) {
    throw new Error(`This site is not approved. Add ${url.origin} in extension options first.`);
  }
}

async function getValidToken(): Promise<string | undefined> {
  const token = await readToken();
  if (!token) return undefined;
  if (token.expiresAt <= Date.now() + 60_000) {
    await clearToken();
    throw new Error("Your sign-in expired. Sign in again from extension options.");
  }
  return token.accessToken;
}

async function signIn(): Promise<void> {
  const settings = await readSettings();
  if (!settings.tenantId || !settings.clientId || !settings.scopes.trim()) {
    throw new Error("Configure the Entra tenant, client ID, and API scope in extension options first.");
  }
  const authority = `https://login.microsoftonline.com/${encodeURIComponent(settings.tenantId)}/oauth2/v2.0`;
  const redirectUri = chrome.identity.getRedirectURL("entra");
  const state = randomBase64Url(32);
  const verifier = randomBase64Url(64);
  const challenge = await sha256Base64Url(verifier);
  const authorize = new URL(`${authority}/authorize`);
  authorize.search = new URLSearchParams({
    client_id: settings.clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    response_mode: "query",
    scope: settings.scopes.trim(),
    state,
    code_challenge: challenge,
    code_challenge_method: "S256"
  }).toString();
  const redirected = await chrome.identity.launchWebAuthFlow({
    url: authorize.toString(),
    interactive: true
  });
  if (!redirected) throw new Error("Entra sign-in did not return a response.");
  const callback = new URL(redirected);
  if (callback.searchParams.get("state") !== state) throw new Error("Sign-in state validation failed.");
  const code = callback.searchParams.get("code");
  const oauthError = callback.searchParams.get("error_description") ?? callback.searchParams.get("error");
  if (!code) throw new Error(oauthError || "Entra sign-in did not return an authorization code.");
  const tokenResponse = await fetch(`${authority}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: settings.clientId,
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      scope: settings.scopes.trim()
    })
  });
  if (!tokenResponse.ok) {
    throw new Error(`Entra token exchange failed (${tokenResponse.status}): ${(await tokenResponse.text()).slice(0, 300)}`);
  }
  const tokenPayload = await tokenResponse.json() as { access_token?: string; expires_in?: number };
  if (!tokenPayload.access_token || !tokenPayload.expires_in) {
    throw new Error("Entra returned an incomplete token response.");
  }
  await writeToken(tokenPayload.access_token, tokenPayload.expires_in);
}

function randomBase64Url(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Base64Url(value: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return btoa(String.fromCharCode(...new Uint8Array(hash)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function isLocalhost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1";
}

function isFillSuggestion(value: unknown): value is FillSuggestion {
  if (typeof value !== "object" || value === null) return false;
  const suggestion = value as Record<string, unknown>;
  const source = suggestion.source;
  const validSource = source === null || (
    typeof source === "object" &&
    source !== null &&
    "document_id" in source &&
    typeof source.document_id === "string" &&
    "title" in source &&
    typeof source.title === "string" &&
    "excerpt" in source &&
    typeof source.excerpt === "string"
  );
  return typeof suggestion.field_id === "string" &&
    typeof suggestion.proposed_value === "string" &&
    typeof suggestion.confidence === "number" &&
    Number.isFinite(suggestion.confidence) &&
    suggestion.confidence >= 0 &&
    suggestion.confidence <= 1 &&
    typeof suggestion.needs_review === "boolean" &&
    (typeof suggestion.reason === "string" || suggestion.reason === null) &&
    validSource;
}
