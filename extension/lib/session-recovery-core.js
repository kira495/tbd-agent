(function installSessionRecoveryCore(globalScope) {
  "use strict";

  const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
  const TERMINAL_STAGES = new Set(["blocked", "prepared", "checkout_ready", "armed", "unknown", "stopped"]);

  function latestUnacknowledged(jobs, uiTabId, now = Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS) {
    if (!Number.isSafeInteger(uiTabId) || uiTabId < 0) return null;
    if (!Number.isFinite(now) || !Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0) throw new Error("A bounded recovery window is required.");
    return Array.from(jobs || [])
      .filter((job) => {
        const startedAt = Date.parse(job?.startedAt || "");
        const age = now - startedAt;
        return job?.uiTabId === uiTabId && !job.uiAcknowledgedAt && Number.isFinite(startedAt) && age >= 0 && age <= maxAgeMs;
      })
      .sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt))[0] || null;
  }

  function fallbackReceipt(job) {
    const stage = String(job.stage || "");
    return {
      runId: job.runId,
      intentId: job.contract.id,
      status: stage === "unknown" ? "unknown_live" : ["prepared", "checkout_ready", "armed"].includes(stage) ? "prepared_live" : "blocked",
      provider: job.contract.provider,
      mode: "live",
      selected: job.preparedSelected || null,
      chargedAmount: 0,
      providerReference: null,
      grantDigest: job.checkoutGrantDigest || job.grantDigest || null,
      liveBoundary: stage === "armed" ? "armed" : stage === "checkout_ready" ? "guest_checkout_ready" : stage === "prepared" ? "property_rate_selected" : null,
      logicalEffectId: job.checkoutEffect?.logicalEffectId || null,
      effectStatus: job.checkoutEffect?.phase || null,
      dispatchAttempts: job.checkoutEffect?.dispatchAttempts || 0,
      outcomeEvidence: job.outcomeEvidence || null,
      proof: Array.from(job.proof || []),
      explanation: TERMINAL_STAGES.has(stage)
        ? "The live run was recovered from the extension session ledger."
        : "The live run is still executing from its durable extension checkpoint.",
    };
  }

  function snapshot(job) {
    if (!job?.runId || !job.contract?.id || !job.contract?.provider) throw new Error("A persisted live job is incomplete.");
    const stage = String(job.stage || "");
    return {
      activeRun: {
        id: job.runId,
        contract: job.contract,
        mode: "live",
        fault: "none",
        candidates: Array.from(job.candidates || []),
        events: Array.from(job.events || []),
        receipt: job.receipt || fallbackReceipt(job),
      },
      activeRunState: stage === "stopped" ? "stopped" : TERMINAL_STAGES.has(stage) ? "complete" : "running",
    };
  }

  function acknowledge(job, runId, uiTabId, now = Date.now()) {
    if (!job || job.runId !== runId || job.uiTabId !== uiTabId) throw new Error("Run acknowledgement does not match the persisted UI job.");
    if (!TERMINAL_STAGES.has(String(job.stage || ""))) throw new Error("Only a terminal live run can be acknowledged.");
    if (job.uiAcknowledgedAt) return job;
    return { ...job, uiAcknowledgedAt: new Date(now).toISOString() };
  }

  globalScope.WindowSessionRecoveryCore = Object.freeze({
    DEFAULT_MAX_AGE_MS,
    TERMINAL_STAGES: Object.freeze(Array.from(TERMINAL_STAGES)),
    acknowledge,
    latestUnacknowledged,
    snapshot,
  });
})(typeof self === "undefined" ? globalThis : self);
