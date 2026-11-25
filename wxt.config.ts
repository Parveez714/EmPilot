import { defineConfig } from "wxt";

export default defineConfig({
  modules: [],
  manifest: {
    name: "EmPilot",
    description: "RAG form assistance and human-approved desktop tasks.",
    permissions: [
      "activeTab",
      "tabs",
      "scripting",
      "storage",
      "sidePanel",
      "identity",
      "notifications"
    ],
    optional_host_permissions: [
      "http://localhost/*",
      "http://127.0.0.1/*",
      "https://*/*"
    ],
    action: {
      default_title: "Open EmPilot"
    },
    side_panel: {
      default_path: "sidepanel.html"
    },
    options_ui: {
      page: "options.html",
      open_in_tab: true
    },
    content_security_policy: {
      extension_pages: "script-src 'self'; object-src 'self'"
    }
  }
});
