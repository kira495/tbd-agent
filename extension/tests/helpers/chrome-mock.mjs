import { randomUUID, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const extensionRoot = fileURLToPath(new URL("../../", import.meta.url));

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function selected(storage, keys) {
  if (keys == null) return clone(storage);
  if (typeof keys === "string") return { [keys]: clone(storage[keys]) };
  if (Array.isArray(keys)) return Object.fromEntries(keys.map((key) => [key, clone(storage[key])]));
  return Object.fromEntries(Object.entries(keys).map(([key, fallback]) => [key, clone(storage[key] ?? fallback)]));
}

export async function loadWorker({
  initialSession = {},
  manifest = null,
  tabs = [
    { id: 11, url: "http://localhost:3000/" },
    { id: 22, url: "https://www.booking.com/hotel/example.html" },
  ],
  fetchImpl = async () => { throw new Error("Unexpected worker fetch"); },
  onTabMessage = async () => undefined,
  additionalCapabilityManifests = [],
} = {}) {
  const session = clone(initialSession);
  const trace = [];
  const runtimeListeners = [];
  const removedListeners = [];
  let nextTabId = Math.max(0, ...tabs.map((tab) => tab.id || 0)) + 1;
  const extensionManifest = manifest ?? JSON.parse(readFileSync(`${extensionRoot}/manifest.json`, "utf8"));

  const storageArea = {
    async get(keys) {
      trace.push({ kind: "storage.get", keys: clone(keys) });
      return selected(session, keys);
    },
    async set(items) {
      const copied = clone(items);
      Object.assign(session, copied);
      trace.push({ kind: "storage.set", items: copied });
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete session[key];
      trace.push({ kind: "storage.remove", keys: clone(keys) });
    },
    async clear() {
      for (const key of Object.keys(session)) delete session[key];
      trace.push({ kind: "storage.clear" });
    },
  };

  const chrome = {
    runtime: {
      id: "window-test-extension",
      lastError: null,
      getManifest: () => clone(extensionManifest),
      openOptionsPage: async () => { trace.push({ kind: "runtime.openOptionsPage" }); },
      onMessage: { addListener(listener) { runtimeListeners.push(listener); } },
    },
    storage: {
      session: storageArea,
      local: { get: async () => ({}), set: async () => undefined, remove: async () => undefined },
      sync: { get: async () => ({}), set: async () => undefined, remove: async () => undefined },
    },
    tabs: {
      async query() { return clone(tabs); },
      async create(input) {
        const tab = { id: nextTabId++, url: input.url };
        tabs.push(tab);
        trace.push({ kind: "tabs.create", input: clone(input), tab: clone(tab) });
        return clone(tab);
      },
      async update(tabId, input) {
        const tab = tabs.find((item) => item.id === tabId);
        if (tab && input.url) tab.url = input.url;
        trace.push({ kind: "tabs.update", tabId, input: clone(input) });
        return clone(tab);
      },
      async sendMessage(tabId, message) {
        const record = { kind: "tabs.sendMessage", tabId, message: clone(message) };
        trace.push(record);
        return onTabMessage(clone(record));
      },
      onRemoved: { addListener(listener) { removedListeners.push(listener); } },
    },
  };

  const sandbox = {
    AbortController,
    URL,
    TextDecoder,
    TextEncoder,
    clearTimeout,
    console,
    crypto: { subtle: webcrypto.subtle, randomUUID },
    fetch: fetchImpl,
    setTimeout,
    structuredClone,
    chrome,
    WindowAdditionalCapabilityManifests: clone(additionalCapabilityManifests),
  };
  const context = vm.createContext(sandbox);
  sandbox.self = context;
  sandbox.globalThis = context;
  sandbox.importScripts = (...paths) => {
    for (const path of paths) {
      const filename = `${extensionRoot}/${path}`;
      vm.runInContext(readFileSync(filename, "utf8"), context, { filename });
    }
  };
  vm.runInContext(readFileSync(`${extensionRoot}/background.js`, "utf8"), context, { filename: `${extensionRoot}/background.js` });

  async function flush(rounds = 6) {
    for (let index = 0; index < rounds; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  async function dispatch(message, sender = { id: chrome.runtime.id, url: "http://localhost:3000/", tab: { id: 11 } }) {
    const listener = runtimeListeners[0];
    if (!listener) throw new Error("The background worker did not register a message listener.");
    return new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (!settled) reject(new Error(`No worker response for ${message.type}`));
      }, 1500);
      const sendResponse = (response) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(clone(response));
      };
      try {
        const asyncResponse = listener(clone(message), clone(sender), sendResponse);
        if (asyncResponse !== true && !settled) {
          settled = true;
          clearTimeout(timeout);
          resolve(undefined);
        }
      } catch (error) {
        clearTimeout(timeout);
        reject(error);
      }
    });
  }

  async function triggerTabRemoved(tabId) {
    for (const listener of removedListeners) listener(tabId);
    await flush();
  }

  await flush();
  return {
    chrome,
    context,
    dispatch,
    flush,
    getSession: () => clone(session),
    trace,
    clearTrace: () => trace.splice(0, trace.length),
    triggerTabRemoved,
  };
}
