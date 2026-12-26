(function installSessionRecoveryCore(globalScope) {
  "use strict";

  const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
  const Lifecycle = globalScope.WindowRunLifecycleCore;
  if (!Lifecycle) throw new Error("The shared run lifecycle must load before session recovery.");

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

  function fallbackReceipt(job, receiptShape) {
    if (typeof receiptShape !== "function") throw new Error("A provider receipt shape is required for recovery.");
    const stage = String(job.stage || "");
    return receiptShape(job, {
      status: Lifecycle.fallbackStatus(stage),
      selected: job.preparedSelected || null,
      recovery: true,
      explanation: Lifecycle.isTerminal(stage)
        ? "The live run was recovered from the extension session ledger."
        : "The live run is still executing from its durable extension checkpoint.",
    });
  }

  function snapshot(job, receiptShape) {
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
        receipt: job.receipt || fallbackReceipt(job, receiptShape),
      },
      activeRunState: stage === "stopped" ? "stopped" : Lifecycle.isTerminal(stage) ? "complete" : "running",
    };
  }

  function acknowledge(job, runId, uiTabId, now = Date.now()) {
    if (!job || job.runId !== runId || job.uiTabId !== uiTabId) throw new Error("Run acknowledgement does not match the persisted UI job.");
    if (!Lifecycle.isTerminal(String(job.stage || ""))) throw new Error("Only a terminal live run can be acknowledged.");
    if (job.uiAcknowledgedAt) return job;
    return { ...job, uiAcknowledgedAt: new Date(now).toISOString() };
  }

  globalScope.WindowSessionRecoveryCore = Object.freeze({
    DEFAULT_MAX_AGE_MS,
    TERMINAL_STAGES: Lifecycle.TERMINAL_STAGES,
    acknowledge,
    fallbackReceipt,
    latestUnacknowledged,
    snapshot,
  });
})(typeof self === "undefined" ? globalThis : self);
