(function installCapabilityRuntime(globalScope) {
  "use strict";

  function clean(value) {
    return String(value || "").trim();
  }

  function capabilityKey(provider, capability) {
    return `${clean(provider).toLowerCase()}/${clean(capability)}`;
  }

  function validateManifest(input) {
    const manifest = structuredClone(input || {});
    const errors = [];
    if (!/^[a-z0-9.-]+$/.test(clean(manifest.provider))) errors.push("provider must be a normalized hostname-like identifier");
    if (!/^[a-z0-9_.-]+\.v\d+$/.test(clean(manifest.capability))) errors.push("capability must be a versioned semantic identifier");
    if (!/^\d+\.\d+\.\d+$/.test(clean(manifest.adapterVersion))) errors.push("adapterVersion must be semantic versioning");
    if (!Array.isArray(manifest.allowedOrigins) || !manifest.allowedOrigins.length) errors.push("allowedOrigins are required");
    for (const value of manifest.allowedOrigins || []) {
      if (!/^https:\/\/(?:\*\.)?[a-z0-9.-]+$/.test(value) || value.includes("<all_urls>")) errors.push(`invalid allowed origin: ${value}`);
    }
    if (!Array.isArray(manifest.actions) || !manifest.actions.length) errors.push("typed actions are required");
    const actionIds = new Set();
    for (const action of manifest.actions || []) {
      if (!/^[a-z0-9_.-]+\.v\d+$/.test(clean(action.id))) errors.push(`invalid action id: ${action.id}`);
      if (actionIds.has(action.id)) errors.push(`duplicate action id: ${action.id}`);
      actionIds.add(action.id);
      if (!clean(action.effectClass) || !clean(action.boundary)) errors.push(`action ${action.id} requires effectClass and boundary`);
      if (typeof action.enabled !== "boolean" || typeof action.requiresConfirmation !== "boolean") errors.push(`action ${action.id} requires explicit enablement and confirmation flags`);
    }
    if (!Number.isInteger(manifest.limits?.maxSearchPages) || manifest.limits.maxSearchPages < 1 || manifest.limits.maxSearchPages > 10) errors.push("maxSearchPages must be between 1 and 10");
    if (errors.length) throw new Error(`Invalid capability manifest: ${errors.join("; ")}.`);
    manifest.key = capabilityKey(manifest.provider, manifest.capability);
    return Object.freeze(manifest);
  }

  function createRegistry(inputs) {
    const manifests = new Map();
    for (const input of inputs || []) {
      const manifest = validateManifest(input);
      if (manifests.has(manifest.key)) throw new Error(`Duplicate capability manifest: ${manifest.key}.`);
      manifests.set(manifest.key, manifest);
    }
    return Object.freeze({
      get(provider, capability) {
        return manifests.get(capabilityKey(provider, capability)) || null;
      },
      require(provider, capability) {
        const manifest = manifests.get(capabilityKey(provider, capability));
        if (!manifest) throw new Error(`No verified capability manifest for ${provider}/${capability}.`);
        return manifest;
      },
      describe() {
        return Array.from(manifests.values(), (manifest) => ({
          key: manifest.key,
          provider: manifest.provider,
          capability: manifest.capability,
          adapterVersion: manifest.adapterVersion,
          actions: manifest.actions.map(({ id, effectClass, boundary, enabled, requiresConfirmation }) => ({ id, effectClass, boundary, enabled, requiresConfirmation })),
        }));
      },
    });
  }

  function originAllowed(manifest, value) {
    try {
      const url = new URL(value);
      if (url.protocol !== "https:") return false;
      return manifest.allowedOrigins.some((pattern) => {
        const hostname = pattern.slice("https://".length);
        if (hostname.startsWith("*.")) {
          const suffix = hostname.slice(2);
          return url.hostname === suffix || url.hostname.endsWith(`.${suffix}`);
        }
        return url.hostname === hostname;
      });
    } catch {
      return false;
    }
  }

  function requireEnabledAction(manifest, actionId, options = {}) {
    const action = manifest.actions.find((item) => item.id === actionId);
    if (!action || !action.enabled) throw new Error(`Capability action is disabled: ${actionId}.`);
    if (action.requiresConfirmation && options.confirmed !== true) throw new Error(`Capability action requires exact confirmation: ${actionId}.`);
    return action;
  }

  globalScope.WindowCapabilityRuntime = Object.freeze({
    capabilityKey,
    createRegistry,
    originAllowed,
    requireEnabledAction,
    validateManifest,
  });
})(typeof self === "undefined" ? globalThis : self);
