import { defineContentScript } from "wxt/utils/define-content-script";

export default defineContentScript({
  matches: [
    "https://test-browser.onrender.com/*",
    "http://localhost/*",
    "http://127.0.0.1/*"
  ],
  main(ctx) {
    ctx.addEventListener(window, "message", (event: MessageEvent) => {
      if (event.source !== window || event.data?.source !== "AGENTS_UI") {
        return;
      }

      const { requestId, payload } = event.data as {
        requestId: string;
        payload: Record<string, unknown>;
      };

      if (!chrome.runtime?.id) {
        window.postMessage(
          {
            source: "AGENTS_EXTENSION",
            requestId,
            response: { ok: false, error: "Extension context invalidated. Please refresh this tab." }
          },
          "*"
        );
        return;
      }

      try {
        chrome.runtime.sendMessage({ type: "AGENT_COMMAND", payload }, (response) => {
          const lastError = chrome.runtime.lastError;
          window.postMessage(
            {
              source: "AGENTS_EXTENSION",
              requestId,
              response: lastError
                ? { ok: false, error: lastError.message }
                : response
            },
            "*"
          );
        });
      } catch (err) {
        window.postMessage(
          {
            source: "AGENTS_EXTENSION",
            requestId,
            response: {
              ok: false,
              error: err instanceof Error ? err.message : "Failed to message extension background."
            }
          },
          "*"
        );
      }
    });
  }
});
