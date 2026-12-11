import { defineConfig } from "wxt";

export default defineConfig({
  modules: [],
  manifest: {
    key: "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxVopt5exDGVxRQoidI5LljCbh8znhCuGYpzD9XT7FhMDGxjwpCb2a+ZxJF9B9cUtIYMoeBeH7Qz6M+ySKX0Py7dCrSSsTaS9HMKcrcTYKcED414l9q+yvR/FLV4iN+4xk804a/s54Z+pZ2i4A/9QtK5AIVbzbLoTdKMzlbpiwVvepRt2bdidJbNaHdHsvVVZnbIjnTxd0b/k7YXvG9bXo389egyJNcruue8yiqkzzhC8qaawGFa09GbEQ4oFZUS+vAKUicOahNcqHNiT3A0Lpc3CRURn7WUBdB0HKnnBYIGO8AropRGk4inNW//RyjQA2S4i8REC87EMjl+YdzroEwIDAQAB",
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
