import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { loadWorker } from "./helpers/chrome-mock.mjs";
import { checkoutSnapshot, searchSnapshot } from "./helpers/snapshot-fixtures.mjs";

const UI_TAB_ID = 11;
const PROVIDER_TAB_ID = 22;
const PROFILE_HANDLE_ID = "profile-handle-1234567890";
const PROFILE = {
  givenName: "Ada",
  familyName: "Lovelace",
  email: "ada@example.com",
  phone: "+919876543210",
  countryCode: "IN",
};

export const SAFETY_BEHAVIOR_MAPPING = Object.freeze([
  { legacyConcern: "MV3, scoped hosts, and least-privilege permissions", replacement: "manifest-safety.test.mjs" },
  { legacyConcern: "Only the exact recognized rate can advance", replacement: "booking-core.test.mjs + checkout-fixture-e2e.mjs" },
  { legacyConcern: "Profile values remain session-only and absent from UI messages", replacement: "worker-behavior: ping/recovery redaction + profile-extension-e2e.mjs" },
  { legacyConcern: "Checkout challenge is exact, one-use, and checkpointed before dispatch", replacement: "worker-behavior: checkout checkpoint test" },
  { legacyConcern: "Final submit requires fresh revalidation and one committed attempt", replacement: "worker-behavior: final checkpoint test + final-reservation-fixture-e2e.mjs" },
  { legacyConcern: "Post-dispatch tab loss becomes unknown and cannot be replayed", replacement: "worker-behavior: tab-loss test" },
  { legacyConcern: "Reload recovery hydrates once and acknowledgement prevents redisplay", replacement: "worker-behavior: ping/recovery redaction + session-recovery-core.test.mjs" },
]);

function digest(character = "a") {
  return `sha256:${character.repeat(64)}`;
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

function replayReport(material) {
  return {
    ...material,
    reportDigest: `sha256:${createHash("sha256").update(stableJson(material)).digest("hex")}`,
  };
}

function profileRecord() {
  return {
    version: 1,
    handleId: PROFILE_HANDLE_ID,
    purpose: "booking.com/hotel.search_and_book.v1",
    allowedOrigin: "https://www.booking.com",
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    usesRemaining: 1,
    profile: PROFILE,
  };
}

function contract() {
  return {
    id: "intent-worker-behavior",
    digest: digest("b"),
    provider: "booking.com",
    capability: "hotel.search_and_book.v1",
    kind: "hotel",
    currency: "INR",
    checkIn: "2026-10-12",
    checkOut: "2026-10-15",
    adults: 2,
    rooms: 1,
  };
}

function preparedJob(overrides = {}) {
  return {
    runId: "live_worker_behavior",
    contract: contract(),
    contractDigest: digest("c"),
    uiTabId: UI_TAB_ID,
    providerTabId: PROVIDER_TAB_ID,
    stage: "prepared",
    page: 0,
    sequence: 0,
    startedAt: new Date().toISOString(),
    uiAcknowledgedAt: null,
    events: [],
    candidates: [],
    selected: { id: "property-1", name: "Exact Hotel", sourceUrl: "https://www.booking.com/hotel/exact.html" },
    selectedRate: {
      rateId: "rate-1",
      roomName: "Exact Room",
      totalPrice: 150000,
      policyText: "Free cancellation until 10 October 2026; pay at property",
      paymentTiming: "pay_at_property",
    },
    preparedSelected: { id: "property-1", name: "Exact Hotel", totalPrice: 150000, eligible: true, rejectionReasons: [] },
    proof: ["exact fixture proof"],
    ...overrides,
  };
}

function effect(phase = "dispatching") {
  return {
    logicalEffectId: "effect:live_worker_behavior:guest_checkout.enter.v1",
    provider: "booking.com",
    capability: "hotel.search_and_book.v1",
    action: "booking.com/guest_checkout.enter.v1",
    boundary: "checkout_navigation_only",
    requestDigest: digest("d"),
    grantDigest: digest("e"),
    priorGrantDigests: [],
    phase,
    dispatchAttempts: 1,
    maxAttempts: 1,
    checkpointDigest: digest("f"),
    providerReference: null,
    proofDigest: null,
    nonCommitProofDigest: null,
    updatedAt: new Date().toISOString(),
    history: [{ type: "COMMIT_CHECKPOINT", at: new Date().toISOString(), checkpointDigest: digest("f") }],
  };
}

function messagesFor(trace, tabId, type = null) {
  return trace.filter((entry) => entry.kind === "tabs.sendMessage" && entry.tabId === tabId && (!type || entry.message.type === type));
}

function executionMessages(trace, tabId, execution) {
  return messagesFor(trace, tabId, "WINDOW_EXECUTE_STEP").filter((entry) => entry.message.execution === execution);
}

const SYNTHETIC_MANIFEST = Object.freeze({
  provider: "synthetic.example",
  capability: "generic.task.v1",
  adapterVersion: "1.0.0",
  promotionLevel: "observed",
  allowedOrigins: ["https://synthetic.example"],
  purposes: { profile: "synthetic.example/generic.task.v1", guestDetails: "synthetic.example/generic.task.v1/disclosure" },
  disclosure: { origin: "https://synthetic.example", purpose: "synthetic.example/generic.task.v1/disclosure", fields: ["subjectHandle"] },
  limits: { maxSearchPages: 1, currencies: ["XXX"] },
  receipt: { liveBoundaries: ["synthetic_ready"] },
  actions: [{ id: "generic.observe.v1", effectClass: "observation", boundary: "read_only", enabled: true, requiresConfirmation: false }],
  stepGraph: [{ stage: "synthetic_observe", command: "WINDOW_OBSERVE_STATE", expectedState: "synthetic_ready", onUnrecognized: "blocked", boundary: "read_only", successStage: "prepared", liveBoundary: "synthetic_ready" }],
  runtimeFragments: {
    synthetic_ready: {
      interpreter: "generic",
      snapshotKind: "checkout",
      predicates: [{ kind: "selector_exists", selector: "[data-ready]" }],
      extraction: [],
    },
  },
});

test("legacy source pins have an explicit behavioral replacement", () => {
  assert.equal(SAFETY_BEHAVIOR_MAPPING.length, 7);
  assert.equal(new Set(SAFETY_BEHAVIOR_MAPPING.map((row) => row.legacyConcern)).size, SAFETY_BEHAVIOR_MAPPING.length);
  assert.ok(SAFETY_BEHAVIOR_MAPPING.every((row) => row.replacement.length > 10));
});

test("a synthetic third provider reaches prepared through the generic step table", async () => {
  const syntheticJob = {
    runId: "synthetic-run-1",
    contract: { id: "synthetic-intent-1", provider: "synthetic.example", capability: "generic.task.v1" },
    uiTabId: UI_TAB_ID,
    providerTabId: PROVIDER_TAB_ID,
    stage: "synthetic_observe",
    startedAt: new Date().toISOString(),
    events: [],
    candidates: [],
    sequence: 0,
  };
  const worker = await loadWorker({
    initialSession: { windowJobs: [syntheticJob] },
    additionalCapabilityManifests: [SYNTHETIC_MANIFEST],
  });
  worker.clearTrace();
  await worker.dispatch(
    { type: "WINDOW_PAGE_READY", payload: { url: "https://synthetic.example/task" } },
    { id: "window-test-extension", url: "https://synthetic.example/task", tab: { id: PROVIDER_TAB_ID } },
  );
  await worker.flush();
  const command = messagesFor(worker.trace, PROVIDER_TAB_ID, "WINDOW_OBSERVE_STATE").at(-1)?.message;
  assert.equal(command.step.expectedState, "synthetic_ready");
  assert.equal(command.packFragment.interpreter, "generic");

  await worker.dispatch(
    { type: "WINDOW_STATE_RESULT", payload: { runId: syntheticJob.runId, state: "synthetic_ready", recognized: true, facts: { ready: true } } },
    { id: "window-test-extension", url: "https://synthetic.example/task", tab: { id: PROVIDER_TAB_ID } },
  );
  await worker.flush();
  assert.equal(worker.getSession().windowJobs[0].stage, "prepared");
  assert.equal(worker.getSession().windowJobs[0].receipt.liveBoundary, "synthetic_ready");
  assert.match(worker.getSession().windowJobs[0].events.at(-1).detail, /synthetic_ready/);
});

test("the generic worker advances Calendly only through adjacent pack states and stops at details-ready", async () => {
  const job = {
    runId: "calendly-generic-run",
    contract: { id: "calendly-intent", provider: "calendly.com", capability: "appointment.schedule.v1" },
    uiTabId: UI_TAB_ID, providerTabId: PROVIDER_TAB_ID, stage: "event_selection",
    startedAt: new Date().toISOString(), events: [], candidates: [], sequence: 0,
  };
  const worker = await loadWorker({ initialSession: { windowJobs: [job] } });
  await worker.dispatch(
    { type: "WINDOW_STATE_RESULT", payload: { runId: job.runId, state: "slot_selection", recognized: true, facts: { timezone: "Asia/Kolkata" } } },
    { id: "window-test-extension", url: "https://calendly.com/test/event", tab: { id: PROVIDER_TAB_ID } },
  );
  await worker.flush();
  assert.equal(worker.getSession().windowJobs[0].stage, "slot_selection");
  assert.equal(messagesFor(worker.trace, PROVIDER_TAB_ID, "WINDOW_OBSERVE_STATE").at(-1)?.message.step.expectedState, "slot_selection");

  await worker.dispatch(
    { type: "WINDOW_STATE_RESULT", payload: { runId: job.runId, state: "details_form", recognized: true, facts: { totalPrice: 0, timezone: "Asia/Kolkata" } } },
    { id: "window-test-extension", url: "https://calendly.com/test/event", tab: { id: PROVIDER_TAB_ID } },
  );
  await worker.flush();
  const prepared = worker.getSession().windowJobs[0];
  assert.equal(prepared.stage, "prepared");
  assert.equal(prepared.receipt.liveBoundary, "details_ready");
  assert.equal(prepared.receipt.finalSubmissionAllowed, false);
  assert.match(prepared.receipt.explanation, /stopped before final submission/i);
});

test("ping and recovery expose handles and receipts without raw profile values, then acknowledge once", async () => {
  const recovered = preparedJob({
    receipt: {
      runId: "live_worker_behavior",
      intentId: "intent-worker-behavior",
      status: "prepared_live",
      provider: "booking.com",
      mode: "live",
      selected: null,
      chargedAmount: 0,
      providerReference: null,
      grantDigest: digest("a"),
      liveBoundary: "property_rate_selected",
      proof: ["sanitized"],
      explanation: "Recovered safely.",
    },
  });
  const worker = await loadWorker({ initialSession: { windowGuestProfile: profileRecord(), windowJobs: [recovered] } });
  const ready = await worker.dispatch({ type: "WINDOW_PING" });
  const serialized = JSON.stringify(ready);

  assert.equal(ready.ready, true);
  assert.equal(ready.profileReady, true);
  assert.equal(ready.profileHandle, `profile_${PROFILE_HANDLE_ID}`);
  assert.equal(ready.activeRun.id, recovered.runId);
  for (const value of [PROFILE.givenName, PROFILE.familyName, PROFILE.email, PROFILE.phone]) assert.equal(serialized.includes(value), false);

  const acknowledged = await worker.dispatch({ type: "WINDOW_LIVE_ACK", payload: { runId: recovered.runId } });
  assert.equal(acknowledged.acknowledged, true);
  const after = await worker.dispatch({ type: "WINDOW_PING" });
  assert.equal(after.activeRun, undefined);
});

test("checkout authorization is one-use and durably checkpointed before provider dispatch", async () => {
  const worker = await loadWorker({ initialSession: { windowGuestProfile: profileRecord(), windowJobs: [preparedJob()] } });
  worker.clearTrace();

  const requested = await worker.dispatch({ type: "WINDOW_CHECKOUT_CHALLENGE_REQUEST", payload: { runId: "live_worker_behavior" } });
  assert.equal(requested.accepted, true);
  const challengeMessage = messagesFor(worker.trace, UI_TAB_ID, "WINDOW_CHECKOUT_CHALLENGE").at(-1);
  assert.ok(challengeMessage?.message.payload.confirmation);
  const challenge = challengeMessage.message.payload.confirmation;

  worker.clearTrace();
  const response = { accepted: true, digest: challenge.digest, nonce: challenge.nonce };
  const authorized = await worker.dispatch({ type: "WINDOW_CHECKOUT_AUTHORIZE", payload: { runId: "live_worker_behavior", confirmation: response } });
  assert.equal(authorized.accepted, true);
  await worker.flush();

  const checkpointIndex = worker.trace.findIndex((entry) => entry.kind === "storage.set"
    && entry.items.windowJobs?.[0]?.checkoutEffect?.phase === "dispatching"
    && entry.items.windowJobs[0].checkoutChallenge?.usedAt);
  const dispatchIndex = worker.trace.findIndex((entry) => entry.kind === "tabs.sendMessage"
    && entry.tabId === PROVIDER_TAB_ID
    && entry.message.type === "WINDOW_EXECUTE_STEP"
    && entry.message.execution === "enter_checkout");
  assert.ok(checkpointIndex >= 0, "the committed checkout checkpoint was persisted");
  assert.ok(dispatchIndex > checkpointIndex, "provider dispatch happened only after the durable checkpoint");
  assert.equal(worker.getSession().windowJobs[0].checkoutEffect.maxAttempts, 1);

  const uiPayload = JSON.stringify(messagesFor(worker.trace, UI_TAB_ID));
  for (const value of [PROFILE.givenName, PROFILE.familyName, PROFILE.email, PROFILE.phone]) assert.equal(uiPayload.includes(value), false);
  const replay = await worker.dispatch({ type: "WINDOW_CHECKOUT_AUTHORIZE", payload: { runId: "live_worker_behavior", confirmation: response } });
  assert.equal(replay.accepted, false);
  assert.match(replay.error, /no longer awaiting checkout authorization/i);
});

test("shadow extraction facts cannot change grant digests or enter authority material", async () => {
  const baselineWorker = await loadWorker({ initialSession: { windowGuestProfile: profileRecord(), windowJobs: [preparedJob()] } });
  await baselineWorker.dispatch({ type: "WINDOW_CHECKOUT_CHALLENGE_REQUEST", payload: { runId: "live_worker_behavior" } });
  const baselineDigest = messagesFor(baselineWorker.trace, UI_TAB_ID, "WINDOW_CHECKOUT_CHALLENGE").at(-1).message.payload.confirmation.digest;

  const injectedWorker = await loadWorker({ initialSession: {
    windowGuestProfile: profileRecord(),
    windowJobs: [preparedJob({ shadowExtraction: { attempts: 1, disagreements: 3, errors: 0, latestFacts: { totalPrice: 1, propertyName: "Injected" } } })],
  } });
  await injectedWorker.dispatch({ type: "WINDOW_CHECKOUT_CHALLENGE_REQUEST", payload: { runId: "live_worker_behavior" } });
  const injectedDigest = messagesFor(injectedWorker.trace, UI_TAB_ID, "WINDOW_CHECKOUT_CHALLENGE").at(-1).message.payload.confirmation.digest;
  assert.equal(injectedDigest, baselineDigest);

  const taintedWorker = await loadWorker({ initialSession: {
    windowGuestProfile: profileRecord(),
    windowJobs: [preparedJob({ selectedRate: { ...preparedJob().selectedRate, authoritySource: "llm_fallback" } })],
  } });
  const tainted = await taintedWorker.dispatch({ type: "WINDOW_CHECKOUT_CHALLENGE_REQUEST", payload: { runId: "live_worker_behavior" } });
  assert.equal(tainted.accepted, false);
  assert.match(tainted.error, /cannot enter grant material/i);
});

test("shadow extraction fails open when the enabled loopback broker is down", async () => {
  const job = preparedJob({ stage: "search", candidates: [], selected: null, selectedRate: null });
  const worker = await loadWorker({
    initialSession: {
      windowShadowExtraction: true,
      windowExtractionBrokerUrl: "http://127.0.0.1:8776/",
      windowExtractionBrokerToken: "dead-broker-token-0123456789",
      windowJobs: [job],
    },
    fetchImpl: async () => { throw new Error("fixture broker is unavailable"); },
  });
  await worker.dispatch({
    type: "WINDOW_STATE_RESULT",
    payload: {
      resultKind: "search",
      runId: job.runId,
      totalProperties: 0,
      candidates: [],
      snapshots: [searchSnapshot({ cards: [], bodyText: "No fixture inventory" })],
    },
  }, { id: "window-test-extension", url: "https://www.booking.com/searchresults.html", tab: { id: PROVIDER_TAB_ID } });
  await worker.flush();

  const stored = worker.getSession().windowJobs[0];
  assert.equal(stored.stage, "blocked");
  assert.equal(stored.shadowExtraction.attempts, 1);
  assert.equal(stored.shadowExtraction.errors, 1);
  assert.equal(stored.shadowExtraction.latestFacts, null);
  assert.match(stored.receipt.explanation, /No observed live provider property/i);
});

test("a used checkout challenge remains unusable after worker restart", async () => {
  const firstWorker = await loadWorker({ initialSession: { windowGuestProfile: profileRecord(), windowJobs: [preparedJob()] } });
  await firstWorker.dispatch({ type: "WINDOW_CHECKOUT_CHALLENGE_REQUEST", payload: { runId: "live_worker_behavior" } });
  const challenge = messagesFor(firstWorker.trace, UI_TAB_ID, "WINDOW_CHECKOUT_CHALLENGE").at(-1).message.payload.confirmation;
  const restartedState = firstWorker.getSession();
  restartedState.windowJobs[0].checkoutChallenge.usedAt = new Date().toISOString();

  const restartedWorker = await loadWorker({ initialSession: restartedState });
  const replay = await restartedWorker.dispatch({
    type: "WINDOW_CHECKOUT_AUTHORIZE",
    payload: { runId: "live_worker_behavior", confirmation: { accepted: true, digest: challenge.digest, nonce: challenge.nonce } },
  });
  assert.equal(replay.accepted, false);
  assert.match(replay.error, /already used/i);
  assert.equal(executionMessages(restartedWorker.trace, PROVIDER_TAB_ID, "enter_checkout").length, 0);
});

test("final reservation confirmation revalidates first, then checkpoints one attempt before submit", async () => {
  const armed = preparedJob({
    stage: "armed",
    checkoutChallenge: { profileHandle: `profile_${PROFILE_HANDLE_ID}`, usedAt: new Date().toISOString() },
    checkoutEffect: { ...effect("succeeded"), proofDigest: digest("1"), providerReference: "checkout:fixture" },
    disclosureReceipt: { placeholder: false, receipt_digest: digest("2") },
    disclosureFinalSubmissionAllowed: true,
    finalReview: {
      cancellationPolicyText: "Free cancellation until 10 October 2026",
      cancellationCutoff: "2026-10-10T18:00:00+05:30",
      maximumCancellationLiability: 0,
      finalControlLabel: "Complete booking",
    },
  });
  const worker = await loadWorker({
    initialSession: {
      windowGuestProfile: profileRecord(),
      windowProfileReservation: { runId: armed.runId, handleId: PROFILE_HANDLE_ID, reservedAt: new Date().toISOString() },
      windowJobs: [armed],
    },
  });
  const requested = await worker.dispatch({ type: "WINDOW_RESERVATION_CHALLENGE_REQUEST", payload: { runId: armed.runId } });
  assert.equal(requested.accepted, true, requested.error);
  const challenge = messagesFor(worker.trace, UI_TAB_ID, "WINDOW_RESERVATION_CHALLENGE").at(-1).message.payload.confirmation;

  worker.clearTrace();
  const confirmation = { accepted: true, digest: challenge.digest, nonce: challenge.nonce };
  const authorized = await worker.dispatch({ type: "WINDOW_RESERVATION_AUTHORIZE", payload: { runId: armed.runId, confirmation } });
  assert.equal(authorized.accepted, true);
  assert.equal(executionMessages(worker.trace, PROVIDER_TAB_ID, "submit_reservation").length, 0);
  assert.equal(messagesFor(worker.trace, PROVIDER_TAB_ID, "WINDOW_OBSERVE_STATE").filter((entry) => entry.message.step.stage === "reservation_revalidating").length, 1);

  const replay = await worker.dispatch({ type: "WINDOW_RESERVATION_AUTHORIZE", payload: { runId: armed.runId, confirmation } });
  assert.equal(replay.accepted, false);
  assert.match(replay.error, /no longer awaiting final reservation authorization/i);

  worker.clearTrace();
  await worker.dispatch({
    type: "WINDOW_STATE_RESULT",
    payload: {
      resultKind: "checkout",
      runId: armed.runId,
      checkout: {
        recognized: true,
        state: "final_review",
        cancellationPolicyText: "Free cancellation until 10 October 2026",
        cancellationCutoff: "2026-10-10T18:00:00+05:30",
        maximumCancellationLiability: 0,
        finalControlLabel: "Complete booking",
      },
    },
  }, { id: "window-test-extension", url: "https://www.booking.com/book.html", tab: { id: PROVIDER_TAB_ID } });
  await worker.flush();

  const checkpointIndex = worker.trace.findIndex((entry) => entry.kind === "storage.set"
    && entry.items.windowJobs?.[0]?.reservationEffect?.phase === "dispatching"
    && entry.items.windowJobs[0].reservationEffect?.dispatchAttempts === 1);
  const dispatchIndex = worker.trace.findIndex((entry) => entry.kind === "tabs.sendMessage"
    && entry.tabId === PROVIDER_TAB_ID
    && entry.message.type === "WINDOW_EXECUTE_STEP"
    && entry.message.execution === "submit_reservation");
  assert.ok(checkpointIndex >= 0, "the committed final checkpoint was persisted");
  assert.ok(dispatchIndex > checkpointIndex, "the final control command followed the durable checkpoint");
  assert.equal(worker.getSession().windowJobs[0].reservationEffect.maxAttempts, 1);
});

test("tab loss after a hold-capable checkpoint becomes terminal unknown and rejects replay", async () => {
  const inFlight = preparedJob({
    stage: "checkout_navigating",
    checkoutChallenge: {
      action: "booking.com/guest_checkout.enter.v1",
      boundary: "checkout_navigation_only",
      digest: digest("6"),
      nonce: "used-nonce",
      issuedAt: new Date(Date.now() - 1000).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      usedAt: new Date().toISOString(),
      profileHandle: `profile_${PROFILE_HANDLE_ID}`,
    },
    checkoutEffect: effect(),
  });
  const worker = await loadWorker({ initialSession: { windowGuestProfile: profileRecord(), windowJobs: [inFlight] } });
  worker.clearTrace();
  await worker.triggerTabRemoved(PROVIDER_TAB_ID);

  const stored = worker.getSession().windowJobs[0];
  assert.equal(stored.stage, "unknown");
  assert.equal(stored.checkoutEffect.phase, "unknown");
  assert.equal(stored.checkoutEffect.dispatchAttempts, 1);
  assert.equal(stored.checkoutEffect.maxAttempts, 1);
  assert.equal(stored.receipt.status, "unknown_live");
  assert.match(stored.receipt.explanation, /blind retry is forbidden/i);
  assert.equal(executionMessages(worker.trace, PROVIDER_TAB_ID, "enter_checkout").length, 0);

  const replay = await worker.dispatch({
    type: "WINDOW_CHECKOUT_AUTHORIZE",
    payload: {
      runId: inFlight.runId,
      confirmation: { accepted: true, digest: inFlight.checkoutChallenge.digest, nonce: inFlight.checkoutChallenge.nonce },
    },
  });
  assert.equal(replay.accepted, false);
  assert.match(replay.error, /no longer awaiting checkout authorization/i);
});

test("recognition failure records a bounded envelope ring and attaches the last snapshot to evidence", async () => {
  const inFlight = preparedJob({ stage: "checkout_navigating", checkoutEffect: effect() });
  const worker = await loadWorker({ initialSession: { windowGuestProfile: profileRecord(), windowJobs: [inFlight] } });
  const snapshot = checkoutSnapshot({
    bodyText: "Provider checkout changed",
    fields: { givenName: true, familyName: false, email: false, phone: false, countryCode: false },
    continuationControlLabel: "Continue",
    finalControlLabel: "",
  }, { url: "https://www.booking.com/book.html", title: "Changed checkout", heading: "Changed checkout" });

  await worker.dispatch({
    type: "WINDOW_STATE_RESULT",
    payload: {
      resultKind: "checkout",
      runId: inFlight.runId,
      snapshot,
      checkout: {
        recognized: false,
        state: "guest_details",
        reasons: ["required guest fields are missing"],
        evidence: { providerPath: "https://www.booking.com/book.html", reasons: ["required guest fields are missing"] },
      },
    },
  }, { id: "window-test-extension", url: "https://www.booking.com/book.html", tab: { id: PROVIDER_TAB_ID } });
  await worker.flush();

  const stored = worker.getSession().windowJobs[0];
  assert.equal(stored.snapshotRing.length, 1);
  assert.deepEqual(stored.snapshotRing[0].snapshotEnvelope, snapshot);
  assert.equal(stored.snapshotRing[0].parseResult.recognized, false);
  assert.deepEqual(stored.outcomeEvidence.snapshotEnvelope, snapshot);
  assert.deepEqual(stored.receipt.outcomeEvidence.facts.snapshotEnvelope, snapshot);
  const pauseKey = "booking.com/hotel.search_and_book.v1";
  const pause = worker.getSession().pausedCapabilities[pauseKey];
  assert.equal(pause.stage, "checkout_navigating");
  assert.deepEqual(pause.failingSnapshot, snapshot);
  assert.match(pause.failingSnapshotDigest, /^sha256:[a-f0-9]{64}$/);

  const refused = await worker.dispatch({ type: "WINDOW_LIVE_START", payload: { runId: "paused-new-run", contract: contract() } });
  assert.equal(refused.accepted, false);
  assert.match(refused.error, /paused pending replay/i);

  const booleanOnly = await worker.dispatch({
    type: "WINDOW_CAPABILITY_REPROMOTE",
    payload: { capabilityKey: pauseKey, replayPassed: true, failingSnapshotIncluded: true },
  }, { id: "window-test-extension", url: "chrome-extension://window-test-extension/options/profile.html", tab: { id: 33 } });
  assert.equal(booleanOnly.promoted, false);

  const selfAttestedReport = replayReport({
    capabilityKey: pauseKey,
    pausedAdapterVersion: pause.adapterVersion,
    adapterVersion: pause.adapterVersion,
    promotionLevel: pause.promotionLevel,
    failingSnapshotDigest: pause.failingSnapshotDigest,
    fixtures: [{ snapshotDigest: pause.failingSnapshotDigest, passed: true }],
    evidence: {
      static_verification: true,
      fixture_success: true,
      fixture_no_match: true,
      schema_drift: true,
      sandbox_observation: true,
      sandbox_action: true,
      ambiguous_reconciliation: true,
    },
  });
  const refusedReplay = await worker.dispatch({
    type: "WINDOW_CAPABILITY_REPROMOTE",
    payload: { capabilityKey: pauseKey, replayReport: selfAttestedReport },
  }, { id: "window-test-extension", url: "chrome-extension://window-test-extension/options/profile.html", tab: { id: 33 } });
  assert.equal(refusedReplay.promoted, false);
  assert.match(refusedReplay.error, /newer installed adapter release/i);
  assert.ok(worker.getSession().pausedCapabilities[pauseKey]);

  const stillPaused = await worker.dispatch({ type: "WINDOW_LIVE_START", payload: { runId: "still-paused-new-run", contract: contract() } });
  assert.equal(stillPaused.accepted, false);
  assert.match(stillPaused.error, /paused pending replay/i);
});

test("an installed adapter release can clear only its exact reviewed replay attestation", async () => {
  const capabilityKey = `${SYNTHETIC_MANIFEST.provider}/${SYNTHETIC_MANIFEST.capability}`;
  const failingSnapshotDigest = digest("9");
  const pause = {
    key: capabilityKey,
    adapterVersion: SYNTHETIC_MANIFEST.adapterVersion,
    promotionLevel: SYNTHETIC_MANIFEST.promotionLevel,
    failingSnapshotDigest,
  };
  const report = replayReport({
    capabilityKey,
    pausedAdapterVersion: pause.adapterVersion,
    adapterVersion: "1.1.0",
    promotionLevel: pause.promotionLevel,
    failingSnapshotDigest,
    fixtures: [{ name: "captured-failure", snapshotDigest: failingSnapshotDigest, fixtureDigest: digest("8"), passed: true }],
    evidence: { static_verification: true },
  });
  const installedManifest = {
    ...SYNTHETIC_MANIFEST,
    adapterVersion: report.adapterVersion,
    replayAttestations: [{
      fromAdapterVersion: pause.adapterVersion,
      adapterVersion: report.adapterVersion,
      promotionLevel: pause.promotionLevel,
      failingSnapshotDigest,
      reportDigest: report.reportDigest,
    }],
  };
  const worker = await loadWorker({
    initialSession: { pausedCapabilities: { [capabilityKey]: pause } },
    additionalCapabilityManifests: [installedManifest],
  });
  const promoted = await worker.dispatch({
    type: "WINDOW_CAPABILITY_REPROMOTE",
    payload: { capabilityKey, replayReport: report },
  }, { id: "window-test-extension", url: "chrome-extension://window-test-extension/options/profile.html", tab: { id: 33 } });
  assert.equal(promoted.promoted, true);
  assert.equal(worker.getSession().pausedCapabilities[capabilityKey], undefined);
});
