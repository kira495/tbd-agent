import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const [lifecycleSource, source] = await Promise.all([
  readFile(new URL("../lib/run-lifecycle-core.js", import.meta.url), "utf8"),
  readFile(new URL("../lib/session-recovery-core.js", import.meta.url), "utf8"),
]);
const context = vm.createContext({ console });
context.self = context;
context.globalThis = context;
vm.runInContext(lifecycleSource, context);
vm.runInContext(source, context);
const Core = context.WindowSessionRecoveryCore;
const Lifecycle = context.WindowRunLifecycleCore;
const now = Date.parse("2026-08-20T20:00:00.000Z");

function job(overrides = {}) {
  return {
    runId: "live-1", uiTabId: 7, stage: "search", startedAt: "2026-08-20T19:55:00.000Z", events: [], candidates: [],
    contract: { id: "intent-1", provider: "provider.example", capability: "task.execute.v1" },
    ...overrides,
  };
}

function receiptShape(persisted, { status, selected, explanation }) {
  const effect = persisted.reservationEffect || persisted.checkoutEffect;
  return {
    runId: persisted.runId,
    intentId: persisted.contract.id,
    status,
    provider: persisted.contract.provider,
    mode: "live",
    selected,
    chargedAmount: 0,
    providerReference: persisted.reservationEffect?.providerReference || null,
    grantDigest: persisted.reservationGrantDigest || persisted.checkoutGrantDigest || persisted.grantDigest || null,
    liveBoundary: Lifecycle.liveBoundary(persisted.stage),
    logicalEffectId: effect?.logicalEffectId || null,
    effectStatus: effect?.phase || null,
    dispatchAttempts: effect?.dispatchAttempts || 0,
    outcomeEvidence: persisted.reservationOutcomeEvidence || persisted.outcomeEvidence || null,
    finalSubmissionAllowed: persisted.disclosureReceipt?.placeholder === false && persisted.disclosureFinalSubmissionAllowed === true,
    committedAmount: persisted.stage === "succeeded" ? persisted.selectedRate?.totalPrice || 0 : 0,
    proof: Array.from(persisted.proof || []),
    explanation,
  };
}

test("recovers only the newest unacknowledged job for the exact UI tab", () => {
  const selected = Core.latestUnacknowledged([
    job({ runId: "older", startedAt: "2026-08-20T19:40:00.000Z" }),
    job({ runId: "other-tab", uiTabId: 8, startedAt: "2026-08-20T19:59:00.000Z" }),
    job({ runId: "newer", startedAt: "2026-08-20T19:58:00.000Z" }),
  ], 7, now);
  assert.equal(selected.runId, "newer");
});

test("ignores acknowledged, stale, future, and different-tab jobs", () => {
  assert.equal(Core.latestUnacknowledged([
    job({ uiAcknowledgedAt: "2026-08-20T19:59:00.000Z" }),
    job({ runId: "stale", startedAt: "2026-08-18T19:00:00.000Z" }),
    job({ runId: "future", startedAt: "2026-08-20T20:01:00.000Z" }),
    job({ runId: "other", uiTabId: 9 }),
  ], 7, now), null);
});

test("hydrates provider-neutral state and acknowledges a terminal run exactly", () => {
  const terminal = job({
    stage: "unknown",
    events: [{ id: "e1", stage: "reconcile", title: "Unknown", detail: "No retry", tone: "unknown" }],
    checkoutEffect: { logicalEffectId: "effect:live-1", phase: "unknown", dispatchAttempts: 1 },
    outcomeEvidence: { providerPath: "https://secure.booking.com/book.html", reasons: ["guest-details page title is not recognized"] },
  });
  const recovered = Core.snapshot(terminal, receiptShape);
  assert.equal(recovered.activeRunState, "complete");
  assert.equal(recovered.activeRun.receipt.status, "unknown_live");
  assert.equal(recovered.activeRun.receipt.dispatchAttempts, 1);
  assert.equal(recovered.activeRun.receipt.outcomeEvidence.providerPath, "https://secure.booking.com/book.html");
  assert.equal(recovered.activeRun.contract.provider, "provider.example");
  const acknowledged = Core.acknowledge(terminal, "live-1", 7, now);
  assert.equal(acknowledged.uiAcknowledgedAt, "2026-08-20T20:00:00.000Z");
  assert.equal(Core.acknowledge(acknowledged, "live-1", 7, now), acknowledged);
  assert.throws(() => Core.acknowledge(terminal, "wrong", 7, now), /does not match/);
  assert.throws(() => Core.acknowledge(job(), "live-1", 7, now), /terminal/);
});

test("recovers the final-control-recognized armed state without granting submission", () => {
  const armed = job({
    stage: "armed",
    proof: ["Final reservation control recognized but not pressed"],
    disclosureReceipt: { placeholder: true, receipt_digest: "sha256:fixture" },
  });
  const recovered = Core.snapshot(armed, receiptShape);
  assert.equal(recovered.activeRunState, "complete");
  assert.equal(recovered.activeRun.receipt.liveBoundary, "armed");
  assert.equal(recovered.activeRun.receipt.status, "prepared_live");
});
