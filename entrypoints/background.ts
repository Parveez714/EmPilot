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
  value?: string;
  expectedChecked?: boolean;
  verifyPagination?: boolean;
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

async function inspectTabPageState(tabId: number): Promise<{ url: string; title: string; is404: boolean }> {
  const tab = await chrome.tabs.get(tabId);
  const fallback = { url: tab.url || "", title: tab.title || "", is404: false };
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const title = document.title || "";
        const snippet = (document.body?.innerText || "").slice(0, 500);
        const is404 =
          /\b404\b/i.test(title) ||
          /^(?:error\s*)?404\b/im.test(snippet) ||
          /\b(?:page\s+not\s+found|404\s+not\s+found|cannot\s+be\s+found)\b/i.test(snippet);
        return { url: window.location.href, title, is404 };
      }
    });
    const res = results[0]?.result as { url?: string; title?: string; is404?: boolean } | undefined;
    return {
      url: res?.url || fallback.url,
      title: res?.title || fallback.title,
      is404: Boolean(res?.is404)
    };
  } catch {
    return fallback;
  }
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
      const pageState = await inspectTabPageState(tab.id);
      if (pageState.is404) {
        return {
          ok: false,
          tabId: tab.id,
          url: pageState.url,
          title: pageState.title,
          is404: true,
          code: "HTTP_404",
          needsReobserve: true,
          error: `Navigation to ${pageState.url} returned a 404 / Not Found page. Do not guess URLs; inspect actual href links instead.`
        };
      }
      return { ok: true, tabId: tab.id, url: pageState.url, title: pageState.title };
    }
    return { ok: true, url: cmd.url };
  }

  const tabId = cmd.tabId ?? (await getActiveTab()).id;
  if (tabId === undefined) throw new Error("No target tabId available");

  if (cmd.action === "navigate") {
    if (!cmd.url) throw new Error("Missing url for navigate");
    await chrome.tabs.update(tabId, { url: cmd.url });
    await waitForTabLoad(tabId);
    const pageState = await inspectTabPageState(tabId);
    if (pageState.is404) {
      return {
        ok: false,
        tabId,
        url: pageState.url,
        title: pageState.title,
        is404: true,
        code: "HTTP_404",
        needsReobserve: true,
        error: `Navigation to ${pageState.url} returned a 404 / Not Found page. Do not guess URLs; inspect actual href links instead.`
      };
    }
    return { ok: true, tabId, url: pageState.url, title: pageState.title };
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

    const runClickAttempt = async () => {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: (selector: string | null, matchText: string | null, expectedChecked: boolean | null) => {
          const getPaginationSignature = (): string => {
            const bodyText = document.body?.innerText || "";
            const showingMatch = bodyText.match(/\bShowing\s+\d+\s*[-–]\s*\d+\s+of\s+\d+\b/i);
            const pageMatch = bodyText.match(/\bPage\s+\d+(?:\s+of\s+\d+)?\b/i);
            const active = document.querySelector<HTMLElement>(
              '[aria-current="page"], .pagination .active, [class*="pagination"] [aria-selected="true"], [class*="pager"] .active'
            );
            const firstRow = document.querySelector<HTMLElement>('tbody tr, [role="row"]:not([aria-rowindex="1"])');
            const firstRowSnippet = (firstRow?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 60);
            const activeText = showingMatch?.[0] || pageMatch?.[0] || active?.innerText?.trim() || "";
            return `${window.location.href}|${activeText}|${firstRowSnippet}`;
          };

          let el: HTMLElement | null = selector ? document.querySelector<HTMLElement>(selector) : null;
          if (!el && matchText) {
            const needle = matchText.trim().toLowerCase();
            const candidates = Array.from(
              document.querySelectorAll<HTMLElement>(
                'button, a, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="checkbox"], input[type="submit"], input[type="button"], input[type="checkbox"], input[type="radio"], label'
              )
            ).filter((c) => c.offsetParent !== null || c.getClientRects().length > 0);
            el =
              candidates.find((c) => (c.innerText || c.getAttribute("aria-label") || c.title || "").trim().toLowerCase() === needle) ??
              candidates.find((c) => (c.innerText || c.getAttribute("aria-label") || c.title || "").trim().toLowerCase().includes(needle)) ??
              null;
          }
          if (!el) {
            return {
              ok: false,
              code: "ELEMENT_MISSING",
              error: `Element not found: ${selector || matchText || "unknown"}`
            };
          }

          const tag = el.tagName.toLowerCase();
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
          const rowEl = el.closest<HTMLElement>('tr, [role="row"]');
          const rowText = rowEl ? (rowEl.innerText || "").replace(/\s+/g, " ").trim().slice(0, 140) : "";
          const isCheckbox =
            (el instanceof HTMLInputElement && el.type === "checkbox") ||
            el.getAttribute("role") === "checkbox";
          const checkedBefore =
            el instanceof HTMLInputElement
              ? el.checked
              : el.getAttribute("aria-checked") === "true";
          const href = el instanceof HTMLAnchorElement ? el.href : el.getAttribute("href");
          const paginationBefore = getPaginationSignature();

          // Idempotent checkbox handling: if already in expectedChecked state, do not toggle it off
          if (isCheckbox && expectedChecked !== null && checkedBefore === expectedChecked) {
            return {
              ok: true,
              clicked: false,
              alreadyInExpectedState: true,
              tag,
              label: label || null,
              rowText: rowText || null,
              href: href ? String(href) : null,
              isCheckbox,
              checkedBefore: Boolean(checkedBefore),
              checkedAfter: Boolean(checkedBefore),
              paginationBefore
            };
          }

          el.scrollIntoView({ block: "center", behavior: "instant" });
          el.click();

          const checkedAfter =
            el instanceof HTMLInputElement
              ? el.checked
              : el.getAttribute("aria-checked") === "true";

          return {
            ok: true,
            clicked: true,
            tag,
            label: label || null,
            rowText: rowText || null,
            href: href ? String(href) : null,
            isCheckbox,
            checkedBefore: isCheckbox ? Boolean(checkedBefore) : null,
            checkedAfter: isCheckbox ? Boolean(checkedAfter) : null,
            paginationBefore
          };
        },
        args: [
          cmd.selector ?? null,
          cmd.text ?? null,
          typeof cmd.expectedChecked === "boolean" ? cmd.expectedChecked : null
        ]
      });
      return (results[0]?.result ?? { ok: false, code: "CLICK_FAILED", error: "Empty script result" }) as Record<string, unknown>;
    };

    let clickRes: Record<string, unknown>;
    try {
      clickRes = await runClickAttempt();
    } catch (err) {
      clickRes = {
        ok: false,
        code: "CLICK_FAILED",
        error: err instanceof Error ? err.message : "Click script execution failed"
      };
    }

    // Retry once after brief settle if click failed or element was missing
    if (!clickRes.ok) {
      await new Promise((r) => setTimeout(r, 350));
      try {
        clickRes = await runClickAttempt();
      } catch (err) {
        clickRes = {
          ok: false,
          code: "CLICK_FAILED",
          error: err instanceof Error ? err.message : "Click retry failed"
        };
      }
    }

    if (!clickRes.ok) {
      return {
        ok: false,
        tabId,
        code: clickRes.code || "CLICK_FAILED",
        needsReobserve: true,
        error: String(clickRes.error || "Click failed")
      };
    }

    // Verify checkbox state changed (or matches expectedChecked)
    if (clickRes.isCheckbox) {
      const checkedBefore = Boolean(clickRes.checkedBefore);
      const checkedAfter = Boolean(clickRes.checkedAfter);
      const expected = typeof cmd.expectedChecked === "boolean" ? cmd.expectedChecked : null;
      if ((expected !== null && checkedAfter !== expected) || (expected === null && checkedBefore === checkedAfter)) {
        return {
          ok: false,
          tabId,
          code: "VERIFICATION_FAILED",
          needsReobserve: true,
          checkedBefore,
          checkedAfter,
          error: `Checkbox verification failed (before=${checkedBefore}, after=${checkedAfter}).`
        };
      }
    }

    // Verify pagination changed when requested or when clicking a pagination control
    const clickedLabel = String(clickRes.label ?? cmd.text ?? "").trim().toLowerCase();
    const looksLikePagination =
      Boolean(cmd.verifyPagination) ||
      /^(?:next|prev|previous|›|»|‹|«|>|<|page\s*\d+)$/i.test(clickedLabel) ||
      /\b(?:next\s*page|previous\s*page)\b/i.test(clickedLabel);

    let paginationAfter: string | null = null;
    if (looksLikePagination) {
      await new Promise((r) => setTimeout(r, 400));
      try {
        const afterRes = await chrome.scripting.executeScript({
          target: { tabId },
          func: () => {
            const bodyText = document.body?.innerText || "";
            const showingMatch = bodyText.match(/\bShowing\s+\d+\s*[-–]\s*\d+\s+of\s+\d+\b/i);
            const pageMatch = bodyText.match(/\bPage\s+\d+(?:\s+of\s+\d+)?\b/i);
            const active = document.querySelector<HTMLElement>(
              '[aria-current="page"], .pagination .active, [class*="pagination"] [aria-selected="true"], [class*="pager"] .active'
            );
            const firstRow = document.querySelector<HTMLElement>('tbody tr, [role="row"]:not([aria-rowindex="1"])');
            const firstRowSnippet = (firstRow?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 60);
            const activeText = showingMatch?.[0] || pageMatch?.[0] || active?.innerText?.trim() || "";
            return `${window.location.href}|${activeText}|${firstRowSnippet}`;
          }
        });
        paginationAfter = String(afterRes[0]?.result ?? "");
        if (paginationAfter === String(clickRes.paginationBefore ?? "")) {
          return {
            ok: false,
            tabId,
            code: "VERIFICATION_FAILED",
            needsReobserve: true,
            paginationBefore: clickRes.paginationBefore ?? null,
            paginationAfter,
            error: "Pagination verification failed: page range/rows did not change after clicking pagination."
          };
        }
      } catch {
        // Ignore if page navigated cross-origin during pagination
      }
    }

    const pageState = await inspectTabPageState(tabId);
    if (pageState.is404) {
      return {
        ok: false,
        tabId,
        url: pageState.url,
        title: pageState.title,
        is404: true,
        code: "HTTP_404",
        needsReobserve: true,
        error: `Click navigated to a 404 / Not Found page (${pageState.url}).`
      };
    }

    return {
      ok: true,
      tabId,
      url: pageState.url,
      title: pageState.title,
      clicked: Boolean(clickRes.clicked),
      ...(clickRes.alreadyInExpectedState ? { alreadyInExpectedState: true } : {}),
      tag: clickRes.tag ?? null,
      label: clickRes.label ?? null,
      rowText: clickRes.rowText ?? null,
      href: clickRes.href ?? null,
      checked: clickRes.checkedAfter ?? null,
      paginationBefore: clickRes.paginationBefore ?? null,
      paginationAfter
    };
  }

  if (cmd.action === "type") {
    if (!cmd.selector) throw new Error("Missing selector for type");
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (selector: string, text: string, submit: boolean) => {
        const el = document.querySelector<HTMLElement>(selector);
        if (!el) {
          return { ok: false, code: "ELEMENT_MISSING", error: `Element not found: ${selector}` };
        }
        el.scrollIntoView({ block: "center", behavior: "instant" });
        el.focus();

        let actualValue = "";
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
          actualValue = el.value;
        } else if (el.isContentEditable) {
          el.textContent = text;
          el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
          actualValue = el.textContent || "";
        } else {
          return { ok: false, code: "NOT_EDITABLE", error: `Element is not editable: ${selector}` };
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

        return {
          ok: true,
          typed: true,
          verified: submit ? true : actualValue === text,
          value: actualValue.slice(0, 100)
        };
      },
      args: [cmd.selector, cmd.text ?? "", Boolean(cmd.submit)]
    });
    const res = (results[0]?.result ?? { ok: false, error: "Empty script result" }) as Record<string, unknown>;
    if (!res.ok) {
      return { ok: false, tabId, needsReobserve: true, ...res };
    }
    return { ok: true, tabId, ...res };
  }

  if (cmd.action === "select") {
    if (!cmd.selector) throw new Error("Missing selector for select");
    const targetVal = cmd.value ?? cmd.text ?? "";
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (selector: string, desired: string) => {
        const el = document.querySelector<HTMLSelectElement>(selector);
        if (!el || !(el instanceof HTMLSelectElement)) {
          return { ok: false, code: "ELEMENT_MISSING", error: `Select element not found: ${selector}` };
        }
        const needle = desired.trim().toLowerCase();
        const match =
          Array.from(el.options).find((o) => o.value.trim().toLowerCase() === needle) ??
          Array.from(el.options).find((o) => (o.label || o.textContent || "").trim().toLowerCase() === needle) ??
          Array.from(el.options).find((o) => (o.label || o.textContent || "").trim().toLowerCase().includes(needle));
        if (!match) {
          return { ok: false, code: "OPTION_MISSING", error: `Option not found: ${desired}` };
        }
        el.value = match.value;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true, selected: true, value: el.value, verified: el.value === match.value };
      },
      args: [cmd.selector, targetVal]
    });
    const res = (results[0]?.result ?? { ok: false, error: "Empty script result" }) as Record<string, unknown>;
    if (!res.ok) {
      return { ok: false, tabId, needsReobserve: true, ...res };
    }
    return { ok: true, tabId, ...res };
  }

  if (cmd.action === "screenshot") {
    const tab = await chrome.tabs.get(tabId);
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
      format: "jpeg",
      quality: 70,
    });
    return { ok: true, tabId, url: tab.url ?? "", dataUrl };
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
          while (cur && cur !== document.body && parts.length < 10) {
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
            const candidate = parts.join(" > ");
            if (parts.length >= 3 && document.querySelectorAll(candidate).length === 1) {
              return candidate;
            }
            cur = parent;
          }
          return parts.join(" > ");
        };

        const interactive = Array.from(
          document.querySelectorAll<HTMLElement>(
            'a, button, input, textarea, select, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="checkbox"], [contenteditable="true"]'
          )
        )
          .filter(isVisible)
          .slice(0, 120)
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
            const entry: Record<string, unknown> = {
              tag: el.tagName.toLowerCase(),
              selector: buildSelector(el)
            };
            if (label) entry.label = label;
            const role = el.getAttribute("role");
            if (role) entry.role = role;
            const row = el.closest<HTMLElement>('tr, [role="row"]');
            if (row) {
              const rowText = (row.innerText || "").replace(/\s+/g, " ").trim().slice(0, 140);
              if (rowText) entry.rowText = rowText;
              if (row.closest("thead") || el.closest('[role="columnheader"]')) {
                entry.isHeaderCheckbox = true;
                if (!entry.label) entry.label = "Select All (Header)";
              }
            } else if (
              (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) ||
              role === "checkbox"
            ) {
              // Fallback for div-based grids: walk up to find a compact row container
              let parent = el.parentElement;
              for (let depth = 0; depth < 4 && parent && parent !== document.body; depth++) {
                const txt = (parent.innerText || "").replace(/\s+/g, " ").trim();
                if (txt.length >= 8 && txt.length <= 200) {
                  entry.rowText = txt.slice(0, 140);
                  break;
                }
                parent = parent.parentElement;
              }
            }

            // Include actual href for links so the agent never guesses URLs
            if (el instanceof HTMLAnchorElement && el.href) {
              entry.href = el.href;
            } else {
              const rawHref = el.getAttribute("href");
              if (rawHref) entry.href = rawHref;
            }

            if (el instanceof HTMLInputElement) {
              entry.type = el.type || "text";
              if (el.type === "checkbox" || el.type === "radio") {
                entry.checked = el.checked;
              } else if (el.value) {
                entry.value = el.value.slice(0, 60);
              }
            } else if (el instanceof HTMLTextAreaElement && el.value) {
              entry.value = el.value.slice(0, 60);
            } else if (el instanceof HTMLSelectElement) {
              entry.value = el.value;
              entry.options = Array.from(el.options)
                .slice(0, 20)
                .map((o) => ({ value: o.value, label: (o.label || o.textContent || o.value).trim() }));
            } else if (role === "checkbox") {
              entry.checked = el.getAttribute("aria-checked") === "true";
            }

            if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") {
              entry.disabled = true;
            }

            return entry;
          });

        const title = document.title || "";
        const text = (document.body?.innerText || "").slice(0, 10000);
        const is404 =
          /\b404\b/i.test(title) ||
          /^(?:error\s*)?404\b/im.test(text.slice(0, 500)) ||
          /\b(?:page\s+not\s+found|404\s+not\s+found|cannot\s+be\s+found)\b/i.test(text.slice(0, 500));

        const activePageEl = document.querySelector<HTMLElement>(
          '[aria-current="page"], .pagination .active, [class*="pagination"] [aria-selected="true"], [class*="pager"] .active'
        );
        const showingMatch = text.match(/\bShowing\s+\d+\s*[-–]\s*\d+\s+of\s+\d+\b/i);
        const pageMatch = text.match(/\bPage\s+\d+(?:\s+of\s+\d+)?\b/i);
        const pagination = showingMatch?.[0] || pageMatch?.[0] || activePageEl?.innerText?.trim() || null;

        const checkedRows = interactive
          .filter((entry) => entry.checked === true && !entry.isHeaderCheckbox)
          .map((entry) => String(entry.rowText || entry.label || entry.selector));

        return {
          url: window.location.href,
          title,
          is404,
          pagination,
          checkedCount: checkedRows.length,
          checkedRows,
          text,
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
