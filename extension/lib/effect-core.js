(function installEffectCore(globalScope) {
  "use strict";

  const TERMINAL = new Set(["succeeded", "definite_failure", "stopped"]);

  function clean(value) {
    return String(value || "").trim();
  }

  function requireDigest(value, label) {
    if (!/^sha256:[a-f0-9]{64}$/.test(value || "")) throw new Error(`${label} must be a SHA-256 digest.`);
  }

  function createEffect(input, now = Date.now()) {
    const required = ["logicalEffectId", "provider", "capability", "action", "boundary"];
    for (const field of required) if (!clean(input?.[field])) throw new Error(`${field} is required.`);
    requireDigest(input.requestDigest, "requestDigest");
    requireDigest(input.grantDigest, "grantDigest");
    const maxAttempts = Number(input.maxAttempts ?? 1);
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 2) throw new Error("maxAttempts must be one or two.");
    return {
      logicalEffectId: clean(input.logicalEffectId),
      provider: clean(input.provider),
      capability: clean(input.capability),
      action: clean(input.action),
      boundary: clean(input.boundary),
      requestDigest: input.requestDigest,
      grantDigest: input.grantDigest,
      priorGrantDigests: [],
      phase: "authorized",
      dispatchAttempts: 0,
      maxAttempts,
      checkpointDigest: null,
      providerReference: null,
      proofDigest: null,
      nonCommitProofDigest: null,
      updatedAt: new Date(now).toISOString(),
      history: [{ type: "AUTHORIZED", at: new Date(now).toISOString(), grantDigest: input.grantDigest }],
    };
  }

  function transition(effect, event, now = Date.now()) {
    if (!effect || !event?.type) throw new Error("An effect and typed event are required.");
    if (TERMINAL.has(effect.phase)) {
      if (effect.phase === "succeeded" && event.type === "PROVIDER_SUCCESS" && event.providerReference === effect.providerReference && event.proofDigest === effect.proofDigest) return effect;
      throw new Error(`Effect is terminal in ${effect.phase}.`);
    }
    const next = structuredClone(effect);
    const at = new Date(now).toISOString();

    if (event.type === "COMMIT_CHECKPOINT") {
      if (next.phase !== "authorized") throw new Error(`Cannot dispatch from ${next.phase}.`);
      if (next.dispatchAttempts >= next.maxAttempts) throw new Error("The dispatch-attempt ceiling is exhausted.");
      requireDigest(event.checkpointDigest, "checkpointDigest");
      next.phase = "dispatching";
      next.dispatchAttempts += 1;
      next.checkpointDigest = event.checkpointDigest;
    } else if (event.type === "PROVIDER_SUCCESS") {
      if (!["dispatching", "unknown"].includes(next.phase)) throw new Error(`Provider success is invalid from ${next.phase}.`);
      if (!clean(event.providerReference)) throw new Error("Provider success requires a reference.");
      requireDigest(event.proofDigest, "proofDigest");
      next.phase = "succeeded";
      next.providerReference = clean(event.providerReference);
      next.proofDigest = event.proofDigest;
    } else if (event.type === "DEFINITE_FAILURE") {
      if (next.phase !== "dispatching" || event.nonCommitProven !== true) throw new Error("Definite failure requires authoritative non-commit proof while dispatching.");
      requireDigest(event.proofDigest, "proofDigest");
      next.phase = "definite_failure";
      next.proofDigest = event.proofDigest;
    } else if (event.type === "OUTCOME_UNCERTAIN") {
      if (next.phase !== "dispatching") throw new Error(`Outcome uncertainty is invalid from ${next.phase}.`);
      next.phase = "unknown";
    } else if (event.type === "RECONCILED_NON_COMMIT") {
      if (next.phase !== "unknown") throw new Error(`Non-commit reconciliation is invalid from ${next.phase}.`);
      requireDigest(event.proofDigest, "proofDigest");
      next.phase = "retryable";
      next.nonCommitProofDigest = event.proofDigest;
    } else if (event.type === "FRESH_GRANT") {
      if (next.phase !== "retryable") throw new Error(`A fresh grant is invalid from ${next.phase}.`);
      requireDigest(event.grantDigest, "grantDigest");
      if (event.requestDigest !== next.requestDigest) throw new Error("A fresh grant cannot mutate the effect request.");
      if (event.grantDigest === next.grantDigest || next.priorGrantDigests.includes(event.grantDigest)) throw new Error("A reused grant is forbidden.");
      next.priorGrantDigests.push(next.grantDigest);
      next.grantDigest = event.grantDigest;
      next.phase = "authorized";
      next.checkpointDigest = null;
    } else if (event.type === "REVOKE") {
      if (!["authorized", "retryable"].includes(next.phase)) throw new Error(`Revocation is invalid from ${next.phase}.`);
      next.phase = "stopped";
    } else {
      throw new Error(`Unknown effect event: ${event.type}.`);
    }
    next.updatedAt = at;
    next.history.push({ ...event, at });
    return next;
  }

  function receipt(effect) {
    return Object.freeze({
      logicalEffectId: effect.logicalEffectId,
      status: effect.phase,
      dispatchAttempts: effect.dispatchAttempts,
      providerReference: effect.providerReference,
      proofDigest: effect.proofDigest,
      retryAllowed: effect.phase === "retryable" && Boolean(effect.nonCommitProofDigest) && effect.dispatchAttempts < effect.maxAttempts,
    });
  }

  globalScope.WindowEffectCore = Object.freeze({ createEffect, receipt, transition });
})(typeof self === "undefined" ? globalThis : self);
