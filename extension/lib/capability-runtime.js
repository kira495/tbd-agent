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
    const replayAttestationKeys = new Set();
    for (const attestation of manifest.replayAttestations || []) {
      const key = `${attestation?.fromAdapterVersion}:${attestation?.failingSnapshotDigest}:${attestation?.reportDigest}`;
      if (!/^\d+\.\d+\.\d+$/.test(clean(attestation?.fromAdapterVersion))
        || clean(attestation?.adapterVersion) !== clean(manifest.adapterVersion)
        || clean(attestation?.fromAdapterVersion) === clean(attestation?.adapterVersion)
        || clean(attestation?.promotionLevel) !== clean(manifest.promotionLevel)
        || !/^sha256:[a-f0-9]{64}$/.test(clean(attestation?.failingSnapshotDigest))
        || !/^sha256:[a-f0-9]{64}$/.test(clean(attestation?.reportDigest))) {
        errors.push("replay attestations must bind a prior version, current version, retained level, failure digest, and report digest");
      }
      if (replayAttestationKeys.has(key)) errors.push("replay attestations must be unique");
      replayAttestationKeys.add(key);
    }
    if (!Array.isArray(manifest.allowedOrigins) || !manifest.allowedOrigins.length) errors.push("allowedOrigins are required");
    for (const value of manifest.allowedOrigins || []) {
      if (!/^https:\/\/(?:\*\.)?[a-z0-9.-]+$/.test(value) || value.includes("<all_urls>")) errors.push(`invalid allowed origin: ${value}`);
    }
    if (!clean(manifest.purposes?.profile) || !clean(manifest.purposes?.guestDetails)) errors.push("profile and guest-details purposes are required");
    if (!/^https:\/\/[a-z0-9.-]+$/.test(clean(manifest.disclosure?.origin))) errors.push("disclosure origin must be an exact HTTPS origin");
    if (clean(manifest.disclosure?.purpose) !== clean(manifest.purposes?.guestDetails)) errors.push("disclosure purpose must match the guest-details purpose");
    if (!Array.isArray(manifest.disclosure?.fields) || !manifest.disclosure.fields.length || manifest.disclosure.fields.some((field) => !/^[a-zA-Z][a-zA-Z0-9]*$/.test(field))) errors.push("disclosure fields are required");
    if (new Set(manifest.disclosure?.fields || []).size !== (manifest.disclosure?.fields || []).length) errors.push("disclosure fields must be unique");
    if (!Array.isArray(manifest.actions) || !manifest.actions.length) errors.push("typed actions are required");
    if (!Array.isArray(manifest.stepGraph) || !manifest.stepGraph.length) errors.push("stepGraph is required");
    const stepStages = new Set();
    for (const step of manifest.stepGraph || []) {
      if (!clean(step.stage) || !clean(step.command) || !clean(step.expectedState) || !clean(step.onUnrecognized) || !clean(step.boundary)) errors.push("each stepGraph node requires stage, command, expectedState, onUnrecognized, and boundary");
      if (step.successStage && !clean(step.liveBoundary)) errors.push(`terminal step ${step.stage} requires a liveBoundary`);
      if (step.liveBoundary && manifest.receipt?.liveBoundaries && !manifest.receipt.liveBoundaries.includes(step.liveBoundary)) errors.push(`step ${step.stage} uses undeclared receipt boundary ${step.liveBoundary}`);
      if (stepStages.has(step.stage)) errors.push(`duplicate stepGraph stage: ${step.stage}`);
      stepStages.add(step.stage);
    }
    for (const recognizer of manifest.stateRecognizers || []) {
      if (!clean(recognizer.state) || !Array.isArray(recognizer.predicates) || !recognizer.predicates.length) errors.push(`state recognizer ${recognizer.state} requires non-empty predicates`);
      for (const predicate of recognizer.predicates || []) {
        if (!["selector_exists", "url_path", "title_matches", "text_matches", "field_present"].includes(predicate.kind)) errors.push(`state recognizer ${recognizer.state} has an invalid predicate`);
      }
    }
    if ((manifest.actionBindings || []).length || (manifest.crossChecks || []).length) {
      const checks = new Map((manifest.crossChecks || []).map((check) => [check.id, check]));
      const bindings = new Map((manifest.actionBindings || []).map((binding) => [binding.actionId, binding]));
      for (const action of manifest.actions || []) {
        const consequential = !["observation", "reconciliation_observation", "servicing_observation"].includes(action.effectClass);
        if (!action.enabled || !consequential) continue;
        const binding = bindings.get(action.id);
        if (!binding) {
          errors.push(`enabled consequential action ${action.id} requires an action binding`);
          continue;
        }
        const boundChecks = (binding.crossChecks || []).map((id) => checks.get(id)).filter(Boolean);
        if (!boundChecks.some((check) => (check.authorityRole || check.kind) === "money") || !boundChecks.some((check) => (check.authorityRole || check.kind) === "identity")) errors.push(`action binding ${action.id} requires money and identity cross-checks`);
      }
      const authorityFacts = new Set((manifest.crossChecks || []).map((check) => check.fact));
      for (const rule of manifest.extraction || []) {
        if (rule.authoritySource === "llm_fallback" && authorityFacts.has(rule.field)) errors.push(`grant material ${rule.field} cannot source from llm_fallback`);
      }
    }
    const actionIds = new Set();
    for (const action of manifest.actions || []) {
      if (!/^[a-z0-9_.\/-]+\.v\d+$/.test(clean(action.id))) errors.push(`invalid action id: ${action.id}`);
      if (actionIds.has(action.id)) errors.push(`duplicate action id: ${action.id}`);
      actionIds.add(action.id);
      if (!clean(action.effectClass) || !clean(action.boundary)) errors.push(`action ${action.id} requires effectClass and boundary`);
      if (typeof action.enabled !== "boolean" || typeof action.requiresConfirmation !== "boolean") errors.push(`action ${action.id} requires explicit enablement and confirmation flags`);
    }
    if (!Number.isInteger(manifest.limits?.maxSearchPages) || manifest.limits.maxSearchPages < 1 || manifest.limits.maxSearchPages > 10) errors.push("maxSearchPages must be between 1 and 10");
    if (!Array.isArray(manifest.limits?.currencies) || !manifest.limits.currencies.length || manifest.limits.currencies.some((currency) => !/^[A-Z]{3}$/.test(currency))) errors.push("limits.currencies must contain ISO-style currency codes");
    if (new Set(manifest.limits?.currencies || []).size !== (manifest.limits?.currencies || []).length) errors.push("limits.currencies must be unique");
    if (manifest.packPath) {
      if (!clean(manifest.vertical) || !clean(manifest.promotionLevel)) errors.push("pack manifests require a vertical and promotionLevel");
      if (!Array.isArray(manifest.urlTemplates) || !manifest.urlTemplates.length) errors.push("pack manifests require URL templates");
      if (!Array.isArray(manifest.stateRecognizers) || !manifest.stateRecognizers.length) errors.push("pack manifests require state recognizers");
      if (!Array.isArray(manifest.actionBindings) || !manifest.actionBindings.length) errors.push("pack manifests require action bindings");
      if (!Array.isArray(manifest.crossChecks) || !manifest.crossChecks.length) errors.push("pack manifests require cross-checks");
      if (!Array.isArray(manifest.receipt?.liveBoundaries) || !manifest.receipt.liveBoundaries.length) errors.push("pack manifests require receipt boundaries");
      if (!Array.isArray(manifest.blockedPagePatterns)) errors.push("pack manifests require blocked-page patterns");
      if (!Array.isArray(manifest.guards) || !Array.isArray(manifest.brokers)) errors.push("pack manifests require guards and brokers");
    }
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
      all() {
        return Array.from(manifests.values());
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
