(function installProductBridge() {
  "use strict";

  const PAGE_SOURCE = "window-product";
  const EXTENSION_SOURCE = "window-extension";

  function emit(type, payload = {}) {
    window.postMessage({ source: EXTENSION_SOURCE, type, payload }, window.location.origin);
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const message = event.data;
    if (!message || message.source !== PAGE_SOURCE || typeof message.type !== "string") return;

    if (message.type === "WINDOW_EXTENSION_PING") {
      chrome.runtime.sendMessage({ type: "WINDOW_PING" }, (response) => {
        if (chrome.runtime.lastError) {
          emit("WINDOW_EXTENSION_ERROR", { message: chrome.runtime.lastError.message });
          return;
        }
        emit("WINDOW_EXTENSION_READY", response || {});
      });
      return;
    }

    if (message.type === "WINDOW_PROFILE_OPEN") {
      chrome.runtime.sendMessage({ type: "WINDOW_PROFILE_OPEN" }, (response) => {
        if (chrome.runtime.lastError || !response?.opened) {
          emit("WINDOW_EXTENSION_ERROR", { message: chrome.runtime.lastError?.message || response?.error || "The session profile broker could not be opened." });
        }
      });
      return;
    }

    if (["WINDOW_CHECKOUT_CHALLENGE_REQUEST", "WINDOW_CHECKOUT_AUTHORIZE", "WINDOW_PLACEHOLDER_DISCLOSURE_AUTHORIZE", "WINDOW_REAL_DISCLOSURE_AUTHORIZE", "WINDOW_RESERVATION_CHALLENGE_REQUEST", "WINDOW_RESERVATION_AUTHORIZE"].includes(message.type)) {
      chrome.runtime.sendMessage({ type: message.type, payload: message.payload }, (response) => {
        if (chrome.runtime.lastError || !response?.accepted) {
          emit("WINDOW_LIVE_ERROR", { runId: message.payload?.runId, message: chrome.runtime.lastError?.message || response?.error || "The exact live-boundary authorization was rejected." });
        }
      });
      return;
    }

    if (message.type === "WINDOW_LIVE_START") {
      chrome.runtime.sendMessage({ type: "WINDOW_LIVE_START", payload: message.payload }, (response) => {
        if (chrome.runtime.lastError || !response?.accepted) {
          emit("WINDOW_LIVE_ERROR", { runId: message.payload?.runId, message: chrome.runtime.lastError?.message || response?.error || "Live run was rejected." });
        }
      });
      return;
    }

    if (message.type === "WINDOW_LIVE_STOP") {
      chrome.runtime.sendMessage({ type: "WINDOW_LIVE_STOP", payload: message.payload });
      return;
    }

    if (message.type === "WINDOW_LIVE_ACK") {
      chrome.runtime.sendMessage({ type: "WINDOW_LIVE_ACK", payload: message.payload });
    }
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (!message || typeof message.type !== "string" || !message.type.startsWith("WINDOW_")) return;
    emit(message.type, message.payload || {});
  });

  emit("WINDOW_EXTENSION_READY", { version: chrome.runtime.getManifest().version });
})();
