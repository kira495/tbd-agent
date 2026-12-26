"use strict";

importScripts("lib/capability-runtime.js", "lib/site-pack-core.js", "packs/booking.js", "packs/calendly.js", "lib/verticals/lodging-core.js", "lib/verticals/scheduling-core.js", "lib/profile-core.js", "lib/authorization-core.js", "lib/disclosure-core.js", "lib/reservation-core.js", "lib/effect-core.js", "lib/run-lifecycle-core.js", "lib/session-recovery-core.js");

const CapabilityRuntime = self.WindowCapabilityRuntime;
const SitePackCore = self.WindowSitePackCore;
const EffectCore = self.WindowEffectCore;
const RunLifecycleCore = self.WindowRunLifecycleCore;
const SessionRecoveryCore = self.WindowSessionRecoveryCore;
const capabilityRegistry = CapabilityRuntime.createRegistry([
  self.WindowBookingCapabilityManifest,
  self.WindowCalendlyCapabilityManifest,
  ...(self.WindowAdditionalCapabilityManifests || []),
]);
const coreBundles = new Map();
const verticalCores = new Map();
const pausedCapabilityKeys = new Set();

function capabilityFor(job) {
  return capabilityRegistry.require(job?.contract?.provider, job?.contract?.capability);
}

function buildCapabilityUrl(capability, templateId, contract, context = {}) {
  return SitePackCore.buildUrl({
    scope: { allowed_origins: capability.allowedOrigins },
    url_templates: capability.urlTemplates,
  }, templateId, contract, context);
}

function verticalFor(capability) {
  if (verticalCores.has(capability.key)) return verticalCores.get(capability.key);
  const verticalFactory = capability.vertical === "lodging"
    ? self.WindowLodgingCore
    : capability.vertical === "scheduling"
      ? self.WindowSchedulingCore
      : null;
  if (!verticalFactory) throw new Error(`No deterministic vertical core is registered for ${capability.vertical || "unknown"}.`);
  const core = verticalFactory.create({
    provider: capability.provider,
    capability: capability.capability,
    currencies: capability.limits.currencies,
    allowedOrigins: capability.allowedOrigins,
    maxRooms: capability.limits.maxRooms,
    maxNights: capability.limits.maxNights,
    checkoutPath: capability.verticalConfig?.checkoutPath,
    requiredFields: capability.verticalConfig?.requiredFields,
    patterns: capability.verticalConfig?.patterns,
  });
  verticalCores.set(capability.key, core);
  return core;
}

function actionFor(capability, effectClass) {
  const action = capability.actions.find((candidate) => candidate.effectClass === effectClass);
  if (!action) throw new Error(`Capability action is missing for effect class ${effectClass}.`);
  return action;
}

function coresFor(capability) {
  if (coreBundles.has(capability.key)) return coreBundles.get(capability.key);
  const checkoutAction = capability.actions.find((candidate) => candidate.effectClass === "possible_inventory_hold");
  const disclosureAction = capability.actions.find((candidate) => candidate.effectClass === "personal_data_disclosure");
  const reservationAction = capability.actions.find((candidate) => candidate.effectClass === "contractual_commitment");
  const bundle = Object.freeze({
    profile: self.WindowProfileCore.create({
      purpose: capability.purposes.profile,
      allowedOrigin: capability.disclosure.origin,
    }),
    authorization: checkoutAction ? self.WindowAuthorizationCore.create({
      action: checkoutAction.id,
      boundary: checkoutAction.boundary,
      currencies: capability.limits.currencies,
    }) : null,
    disclosure: disclosureAction ? self.WindowDisclosureCore.create({
      action: disclosureAction.id,
      boundary: disclosureAction.boundary,
      origin: capability.disclosure.origin,
      purpose: capability.disclosure.purpose,
      profilePurpose: capability.purposes.profile,
      fields: capability.disclosure.fields,
    }) : null,
    reservation: reservationAction ? self.WindowReservationCore.create({
      action: reservationAction.id,
      boundary: reservationAction.boundary,
      currencies: capability.limits.currencies,
    }) : null,
  });
  coreBundles.set(capability.key, bundle);
  return bundle;
}
const jobs = new Map();
const PRODUCT_HOSTS = new Set(["localhost", "127.0.0.1", "window-autonomous-agent.rahulbishnoi3636.chatgpt.site"]);
const TERMINAL_STAGES = new Set(RunLifecycleCore.TERMINAL_STAGES);

const jobsReady = chrome.storage.session.get(["windowJobs", "pausedCapabilities"]).then(({ windowJobs, pausedCapabilities }) => {
  for (const job of windowJobs || []) jobs.set(job.runId, job);
  for (const key of Object.keys(pausedCapabilities || {})) pausedCapabilityKeys.add(key);
}).catch(() => undefined);

async function persistJobs() {
  await chrome.storage.session.set({ windowJobs: Array.from(jobs.values()) });
}

function recoverableJob(uiTabId) {
  return SessionRecoveryCore.latestUnacknowledged(jobs.values(), uiTabId);
}

function productUrlAllowed(value) {
  try {
    const url = new URL(value || "");
    return PRODUCT_HOSTS.has(url.hostname) && (url.protocol === "https:" || url.hostname === "localhost" || url.hostname === "127.0.0.1");
  } catch {
    return false;
  }
}

function productSenderAllowed(sender) {
  return productUrlAllowed(sender.url);
}

function makeEvent(job, stage, title, detail, tone = "pass") {
  job.sequence = (job.sequence || 0) + 1;
  return { id: `live-${job.sequence}`, stage, title, detail, tone };
}

function formatMoney(contract, amount) {
  try {
    return new Intl.NumberFormat("en", {
      style: "currency",
      currency: contract.currency,
      currencyDisplay: "code",
      maximumFractionDigits: 2,
    }).format(Number(amount));
  } catch {
    return `${String(contract.currency || "").trim()} ${Number(amount)}`.trim();
  }
}

async function sendToUi(job, type, payload = {}) {
  if (!job.uiTabId) return;
  try {
    await chrome.tabs.sendMessage(job.uiTabId, { type, payload: { runId: job.runId, ...payload } });
  } catch {
    // The product tab may have reloaded. The durable job remains available to stop safely.
  }
}

async function emit(job, event, extra = {}) {
  job.events = [...(job.events || []), event];
  await persistJobs();
  await sendToUi(job, "WINDOW_LIVE_EVENT", { event, ...extra });
}

async function recordSnapshots(job, snapshots, parseResults) {
  const envelopes = Array.isArray(snapshots) ? snapshots : snapshots ? [snapshots] : [];
  const results = Array.isArray(parseResults) ? parseResults : parseResults ? [parseResults] : [];
  if (!envelopes.length) return;
  const additions = envelopes.map((snapshotEnvelope, index) => ({
    snapshotEnvelope,
    parseResult: results[index] ?? null,
  }));
  job.snapshotRing = [...(job.snapshotRing || []), ...additions].slice(-5);
  const { windowFixtureRecording } = await chrome.storage.session.get("windowFixtureRecording");
  if (windowFixtureRecording === true) {
    job.fixtureRecording = [...(job.fixtureRecording || []), ...additions.map((item) => ({ stage: job.stage, ...item }))].slice(-100);
  }
}

async function pauseCapability(job, step, reason) {
  const capability = capabilityFor(job);
  const key = capability.key;
  const { pausedCapabilities = {} } = await chrome.storage.session.get("pausedCapabilities");
  const failingSnapshot = lastSnapshot(job);
  const bundle = {
    key, pausedAt: new Date().toISOString(), reason, stage: job.stage, expectedState: step?.expectedState || null,
    adapterVersion: capability.adapterVersion,
    promotionLevel: capability.promotionLevel,
    failingSnapshot,
    failingSnapshotDigest: failingSnapshot ? await sha256(stableJson(failingSnapshot)) : null,
    reinductionInput: { provider: capability.provider, capability: capability.capability, step },
  };
  pausedCapabilityKeys.add(key);
  await chrome.storage.session.set({ pausedCapabilities: { ...pausedCapabilities, [key]: bundle } });
  job.capabilityPause = bundle;
}

function requireEnabledAction(capability, actionId, options = {}) {
  if (pausedCapabilityKeys.has(capability.key)) throw new Error(`Capability is paused pending replay and re-promotion: ${capability.key}.`);
  return CapabilityRuntime.requireEnabledAction(capability, actionId, options);
}

async function shadowExtraction(job, state, snapshots, deterministicFacts) {
  const configuration = await chrome.storage.session.get([
    "windowShadowExtraction", "windowExtractionBrokerUrl", "windowExtractionBrokerToken",
  ]);
  if (configuration.windowShadowExtraction !== true) return;
  const url = new URL(configuration.windowExtractionBrokerUrl || "http://127.0.0.1:8776");
  const token = configuration.windowExtractionBrokerToken;
  job.shadowExtraction = job.shadowExtraction || { attempts: 0, disagreements: 0, errors: 0, latestFacts: null };
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname) || url.pathname !== "/" || typeof token !== "string" || token.length < 16) {
    job.shadowExtraction.errors += 1;
    return;
  }
  const envelopes = Array.isArray(snapshots) ? snapshots : snapshots ? [snapshots] : [];
  const facts = Array.isArray(deterministicFacts) ? deterministicFacts : deterministicFacts ? [deterministicFacts] : [];
  for (let index = 0; index < envelopes.length; index += 1) {
    job.shadowExtraction.attempts += 1;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1000);
    try {
      const response = await fetch(`${url.origin}/v1/shadow-extraction`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ runId: job.runId, vertical: capabilityFor(job).vertical, state, snapshot: envelopes[index], deterministicFacts: facts[index] || {} }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`shadow broker denied request (${response.status})`);
      const result = await response.json();
      job.shadowExtraction.disagreements += Array.isArray(result.disagreements) ? result.disagreements.length : 0;
      job.shadowExtraction.latestFacts = result.facts && typeof result.facts === "object" ? result.facts : null;
    } catch {
      job.shadowExtraction.errors += 1;
    } finally {
      clearTimeout(timeout);
    }
  }
}

function lastSnapshot(job) {
  return job.snapshotRing?.at(-1)?.snapshotEnvelope || null;
}

async function sha256(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

function promotionEvidenceRequirements(level) {
  const requirements = {
    observed: ["static_verification"],
    prepared: ["fixture_success", "fixture_no_match", "schema_drift"],
    supervised: ["sandbox_observation", "sandbox_action", "ambiguous_reconciliation"],
    bounded_autonomous: ["duplicate_idempotency", "origin_drift", "price_drift", "kill_switch", "principal_gate"],
    serviced: ["servicing_cancel", "servicing_reconciliation"],
  };
  const order = ["observed", "prepared", "supervised", "bounded_autonomous", "serviced"];
  const index = order.indexOf(level);
  return index < 0 ? [] : order.slice(0, index + 1).flatMap((item) => requirements[item]);
}

async function validateReplayPromotion(pause, capability, report) {
  if (!pause?.failingSnapshotDigest) throw new Error("The capability pause is not bound to a failing snapshot.");
  if (!capability || capability.adapterVersion === pause.adapterVersion) {
    throw new Error("Re-promotion requires a newer installed adapter release with reviewed replay evidence.");
  }
  const material = {
    capabilityKey: report?.capabilityKey,
    pausedAdapterVersion: report?.pausedAdapterVersion,
    adapterVersion: report?.adapterVersion,
    promotionLevel: report?.promotionLevel,
    failingSnapshotDigest: report?.failingSnapshotDigest,
    fixtures: report?.fixtures,
    evidence: report?.evidence,
  };
  if (report?.reportDigest !== await sha256(stableJson(material))) throw new Error("The replay report digest is invalid.");
  if (report.capabilityKey !== pause.key || report.pausedAdapterVersion !== pause.adapterVersion
    || report.adapterVersion !== capability.adapterVersion || report.promotionLevel !== pause.promotionLevel
    || capability.promotionLevel !== pause.promotionLevel
    || report.failingSnapshotDigest !== pause.failingSnapshotDigest) {
    throw new Error("The replay report is not bound to the paused release, installed release, retained level, and failing snapshot.");
  }
  if (!Array.isArray(report.fixtures) || !report.fixtures.length || report.fixtures.some((fixture) => (
    fixture?.passed !== true
    || !/^sha256:[a-f0-9]{64}$/.test(String(fixture?.snapshotDigest || ""))
    || !/^sha256:[a-f0-9]{64}$/.test(String(fixture?.fixtureDigest || ""))
  ))
    || !report.fixtures.some((fixture) => fixture?.snapshotDigest === pause.failingSnapshotDigest)) {
    throw new Error("Replay must pass fully digested fixtures including the paused failing snapshot.");
  }
  const missing = promotionEvidenceRequirements(pause.promotionLevel).filter((name) => report.evidence?.[name] !== true);
  if (missing.length) throw new Error(`Re-promotion evidence is missing or failed: ${missing.join(", ")}.`);
  const attested = (capability.replayAttestations || []).some((attestation) => (
    attestation.fromAdapterVersion === pause.adapterVersion
    && attestation.adapterVersion === capability.adapterVersion
    && attestation.promotionLevel === pause.promotionLevel
    && attestation.failingSnapshotDigest === pause.failingSnapshotDigest
    && attestation.reportDigest === report.reportDigest
  ));
  if (!attested) throw new Error("The installed adapter release does not attest this replay report.");
}

async function profileStatus(capability = null) {
  const { windowGuestProfile, windowProfileReservation } = await chrome.storage.session.get(["windowGuestProfile", "windowProfileReservation"]);
  const candidates = capability ? [capability] : capabilityRegistry.all();
  const inspections = candidates.map((candidate) => ({
    candidate,
    inspection: coresFor(candidate).profile.inspectRecord(windowGuestProfile),
  }));
  const matched = inspections.find(({ inspection }) => inspection.ready);
  const inspection = matched?.inspection || inspections[0]?.inspection || { ready: false, reason: "No valid session guest profile is stored." };
  if (!inspection.ready) {
    if (windowGuestProfile) await chrome.storage.session.remove("windowGuestProfile");
    return { profileReady: false, profileReason: inspection.reason, profileHandle: null, profileExpiresAt: null };
  }
  if (windowProfileReservation?.handleId === windowGuestProfile.handleId) {
    return { profileReady: false, profileReason: "The session guest profile is reserved by an armed or submitted run.", profileHandle: null, profileExpiresAt: windowGuestProfile.expiresAt };
  }
  return {
    profileReady: true,
    profileReason: null,
    profileHandle: `profile_${windowGuestProfile.handleId}`,
    profileExpiresAt: windowGuestProfile.expiresAt,
  };
}

async function jobProfileStatus(job) {
  const ProfileCore = coresFor(capabilityFor(job)).profile;
  const { windowGuestProfile, windowProfileReservation } = await chrome.storage.session.get(["windowGuestProfile", "windowProfileReservation"]);
  const expectedHandle = job.checkoutChallenge?.profileHandle;
  const actualHandle = windowGuestProfile?.handleId ? `profile_${windowGuestProfile.handleId}` : null;
  const { errors } = ProfileCore.validate(windowGuestProfile?.profile);
  if (!actualHandle || actualHandle !== expectedHandle || errors.length || Date.parse(windowGuestProfile?.expiresAt || "") <= Date.now()) {
    throw new Error("The exact real guest profile bound to this run is missing, changed, or expired.");
  }
  if (windowProfileReservation?.runId !== job.runId || windowProfileReservation?.handleId !== windowGuestProfile.handleId) {
    throw new Error("The real guest profile is not reserved for this exact run.");
  }
  return { profileReady: true, profileHandle: actualHandle, profileExpiresAt: windowGuestProfile.expiresAt };
}

async function consumeJobProfile(job) {
  const { windowGuestProfile, windowProfileReservation } = await chrome.storage.session.get(["windowGuestProfile", "windowProfileReservation"]);
  if (windowProfileReservation?.runId !== job.runId || windowProfileReservation?.handleId !== windowGuestProfile?.handleId) return;
  await chrome.storage.session.set({ windowGuestProfile: { ...windowGuestProfile, usesRemaining: 0 } });
  await chrome.storage.session.remove("windowProfileReservation");
  await broadcastProfileStatus();
}

function checkoutConfirmationMaterial(job, status) {
  assertDeterministicAuthority(job);
  const AuthorizationCore = coresFor(capabilityFor(job)).authorization;
  return AuthorizationCore.material({
    intentDigest: job.contractDigest,
    propertyId: job.selected?.id,
    propertyName: job.selected?.name,
    rateId: job.selectedRate?.rateId,
    roomName: job.selectedRate?.roomName,
    currency: job.contract?.currency,
    totalPrice: job.selectedRate?.totalPrice,
    checkIn: job.contract?.checkIn,
    checkOut: job.contract?.checkOut,
    adults: job.contract?.adults,
    rooms: job.contract?.rooms,
    cancellationPolicy: job.selectedRate?.policyText,
    profileHandle: status.profileHandle,
  });
}

function assertDeterministicAuthority(job) {
  const sources = [job.selected, job.selectedRate, job.finalReview].filter(Boolean);
  if (sources.some((value) => value.authoritySource === "llm_fallback" || value.source === "shadow_extraction")) {
    throw new Error("Shadow extraction facts cannot enter grant material.");
  }
}

async function checkoutConfirmationDigest(job, status) {
  return sha256(JSON.stringify(checkoutConfirmationMaterial(job, status)));
}

async function broadcastProfileStatus() {
  const status = await profileStatus();
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.filter((tab) => productUrlAllowed(tab.url)).map(async (tab) => {
    try { await chrome.tabs.sendMessage(tab.id, { type: "WINDOW_PROFILE_STATUS", payload: status }); } catch { /* tab is not ready */ }
  }));
}

function receiptOutcomeEvidence(evidence) {
  if (!evidence) return null;
  const { providerPath = null, state = null, reasons = [], ...facts } = evidence;
  return { providerPath, state, reasons: Array.from(reasons || []), facts };
}

function liveReceiptShape(job, { status, explanation, selected = null, recovery = false }) {
  const effect = job.reservationEffect || job.checkoutEffect;
  const capability = capabilityFor(job);
  return {
    runId: job.runId,
    intentId: job.contract.id,
    status,
    provider: capability.provider,
    mode: "live",
    selected,
    chargedAmount: 0,
    providerReference: job.reservationEffect?.providerReference || null,
    grantDigest: job.reservationGrantDigest || job.checkoutGrantDigest || job.grantDigest || null,
    liveBoundary: (() => {
      const candidate = job.liveBoundary || RunLifecycleCore.liveBoundary(job.stage);
      const vocabulary = capability.receipt?.liveBoundaries || [];
      return candidate && (!vocabulary.length || vocabulary.includes(candidate)) ? candidate : null;
    })(),
    logicalEffectId: effect?.logicalEffectId || null,
    effectStatus: effect?.phase || null,
    dispatchAttempts: effect?.dispatchAttempts || 0,
    outcomeEvidence: receiptOutcomeEvidence(job.reservationOutcomeEvidence || job.outcomeEvidence),
    shadowExtraction: job.shadowExtraction ? {
      attempts: job.shadowExtraction.attempts || 0,
      disagreements: job.shadowExtraction.disagreements || 0,
      errors: job.shadowExtraction.errors || 0,
    } : undefined,
    finalSubmissionAllowed: job.disclosureReceipt?.placeholder === false && job.disclosureFinalSubmissionAllowed === true,
    committedAmount: job.stage === "succeeded" ? job.selectedRate?.totalPrice || 0 : 0,
    proof: recovery ? Array.from(job.proof || []) : job.proof || ["zero consequential provider effects"],
    explanation,
  };
}

function runReceipt(job, status, explanation, selected = null) {
  return liveReceiptShape(job, { status, explanation, selected });
}

async function finishBlocked(job, explanation) {
  job.stage = "blocked";
  job.receipt = runReceipt(job, "blocked", explanation);
  await persistJobs();
  await sendToUi(job, "WINDOW_LIVE_COMPLETE", { receipt: job.receipt, candidates: job.candidates || [] });
}

async function finishUnknown(job, detail) {
  if (job.checkoutEffect?.phase === "dispatching") {
    job.checkoutEffect = EffectCore.transition(job.checkoutEffect, { type: "OUTCOME_UNCERTAIN", reason: detail });
  }
  job.stage = "unknown";
  const evidenceReasons = Array.from(job.outcomeEvidence?.reasons || []);
  job.proof = [
    `Logical effect: ${job.checkoutEffect?.logicalEffectId || "unavailable"}`,
    `Dispatch attempts: ${job.checkoutEffect?.dispatchAttempts || 0}`,
    ...(job.outcomeEvidence?.providerPath ? [`Observed provider boundary: ${job.outcomeEvidence.providerPath}`] : []),
    ...(evidenceReasons.length ? [`Recognizer refused: ${evidenceReasons.join("; ")}`] : []),
    job.disclosureReceipt ? "Only the receipt-bound synthetic placeholder field set was released" : "No guest profile values were released",
    "No final reservation control was pressed by Window",
    "Possible temporary inventory hold requires provider reconciliation before any retry",
  ];
  await emit(job, makeEvent(job, "reconcile", "Checkout-navigation outcome unknown", `${detail} The agent will not retry or continue until provider state proves whether a temporary hold exists.`, "unknown"));
  job.receipt = runReceipt(job, "unknown_live", job.disclosureReceipt
    ? "The final-review state was not proven after a one-use synthetic placeholder disclosure. No reservation submission, payment entry, or charge was attempted, and blind retry is forbidden."
    : "The hold-capable checkout navigation may have occurred, but its provider outcome is not proven. No guest data, reservation submission, or charge was attempted, and blind retry is forbidden.", job.preparedSelected || null);
  await persistJobs();
  await sendToUi(job, "WINDOW_LIVE_COMPLETE", { receipt: job.receipt, candidates: job.candidates || [], selected: job.preparedSelected || null });
}

async function finishReservationUnknown(job, detail) {
  if (job.reservationEffect?.phase === "dispatching") {
    job.reservationEffect = EffectCore.transition(job.reservationEffect, { type: "OUTCOME_UNCERTAIN", reason: detail });
  }
  job.stage = "unknown_final";
  await consumeJobProfile(job);
  job.proof = [
    ...(job.proof || []),
    `Final logical effect: ${job.reservationEffect?.logicalEffectId || "unavailable"}`,
    `Final dispatch attempts: ${job.reservationEffect?.dispatchAttempts || 0}`,
    "The final reservation command must not be retried without authoritative reconciliation",
    "The run-bound agent mailbox remains available for provider confirmation evidence",
  ];
  await emit(job, makeEvent(job, "reconcile", "Final reservation outcome unknown", `${detail} The agent will not press the final control again. Check the provider page or the relayed Booking confirmation.`, "unknown"));
  job.receipt = runReceipt(job, "unknown_live", "The single final reservation command may have committed, but provider proof was not recognized. Blind retry is forbidden; reconcile using the Booking reference or run-bound confirmation email.", job.preparedSelected || null);
  await persistJobs();
  await sendToUi(job, "WINDOW_LIVE_COMPLETE", { receipt: job.receipt, candidates: job.candidates || [], selected: job.preparedSelected || null });
}

async function startLiveRun(payload, sender) {
  const runId = String(payload?.runId || "");
  const contract = payload?.contract;
  if (!runId || jobs.has(runId)) throw new Error("A unique run ID is required.");
  const capability = capabilityRegistry.require(contract?.provider, contract?.capability);
  requireEnabledAction(capability, actionFor(capability, "observation").id);
  const errors = verticalFor(capability).validateContract(contract);
  if (errors.length) throw new Error(errors.join("; "));

  const job = {
    runId,
    contract,
    uiTabId: sender.tab.id,
    providerTabId: null,
    stage: `opening_${capability.initialStage || "provider"}`,
    page: 0,
    events: [],
    candidates: [],
    sequence: 0,
    startedAt: new Date().toISOString(),
  };
  job.contractDigest = await sha256(JSON.stringify(contract));
  jobs.set(runId, job);
  await emit(job, makeEvent(job, "observe", "Opening the live provider", `A dedicated ${capability.provider} tab is being opened with the exact authorized contract fields.`, "working"));
  const tab = await chrome.tabs.create({ url: buildCapabilityUrl(capability, capability.entryTemplate, contract), active: true });
  job.providerTabId = tab.id;
  job.stage = capability.initialStage;
  await persistJobs();
  return job;
}

async function stopLiveRun(runId) {
  await jobsReady;
  const job = jobs.get(runId);
  if (!job || TERMINAL_STAGES.has(job.stage)) return;
  if (job.stage === "reservation_submitting") {
    await finishReservationUnknown(job, "The operator stopped while the contractual reservation effect was in flight.");
    return;
  }
  if (job.stage === "checkout_navigating") {
    await finishUnknown(job, "The operator stopped while a hold-capable provider navigation was in flight.");
    return;
  }
  job.stage = "stopped";
  if (job.providerTabId) {
    try { await chrome.tabs.sendMessage(job.providerTabId, { type: "WINDOW_RUN_STOP", runId }); } catch { /* already navigated */ }
  }
  const event = makeEvent(job, "stop", "Operator stop accepted", "The run was revoked before the reservation boundary. No reservation or charge was submitted.", "blocked");
  await emit(job, event);
  job.receipt = runReceipt(job, "blocked", "The live run was stopped with zero consequential provider effects.");
  await persistJobs();
  await sendToUi(job, "WINDOW_LIVE_COMPLETE", { receipt: job.receipt, candidates: job.candidates || [] });
}

async function acknowledgeLiveRun(payload, sender) {
  await jobsReady;
  const job = jobs.get(payload?.runId);
  const acknowledged = SessionRecoveryCore.acknowledge(job, payload?.runId, sender.tab?.id);
  jobs.set(job.runId, acknowledged);
  await persistJobs();
}

function stepFor(job) {
  return capabilityFor(job).stepGraph.find((step) => step.stage === job.stage) || null;
}

function stepMessage(job, step) {
  const capability = capabilityFor(job);
  return {
    type: step.command,
    runId: job.runId,
    step,
    packFragment: capability.runtimeFragments?.[step.expectedState]
      ? { ...capability.runtimeFragments[step.expectedState], allowedOrigins: capability.allowedOrigins }
      : null,
    packFragments: Object.fromEntries(Object.entries(capability.runtimeFragments || {}).map(([state, fragment]) => [
      state, { ...fragment, allowedOrigins: capability.allowedOrigins },
    ])),
    stepGraph: capability.stepGraph,
    contract: job.contract,
    selected: job.selected || null,
    selectedRate: job.selectedRate || null,
  };
}

function executionMessage(job, execution, parameters = {}) {
  const capability = capabilityFor(job);
  return {
    type: "WINDOW_EXECUTE_STEP",
    runId: job.runId,
    execution,
    packFragment: capability.runtimeFragments?.[execution]
      ? { ...capability.runtimeFragments[execution], allowedOrigins: capability.allowedOrigins }
      : null,
    contract: job.contract,
    selected: job.selected || null,
    selectedRate: job.selectedRate || null,
    ...parameters,
  };
}

async function failStep(job, step, detail) {
  if (step && step.boundary !== "read_only") await pauseCapability(job, step, detail);
  if (step?.onUnrecognized === "unknown_final") {
    await finishReservationUnknown(job, detail);
    return;
  }
  if (step?.onUnrecognized === "unknown") {
    await finishUnknown(job, detail);
    return;
  }
  if (step?.onUnrecognized === "armed") {
    job.stage = "armed";
    job.reservationChallenge = null;
    await emit(job, makeEvent(job, "stop", "Final state unavailable", `${detail} No final command was dispatched.`, "blocked"));
    job.receipt = runReceipt(job, "prepared_live", "The final provider state could not be revalidated. No final command was dispatched.", job.preparedSelected || null);
    await persistJobs();
    await sendToUi(job, "WINDOW_LIVE_COMPLETE", { receipt: job.receipt, candidates: job.candidates || [], selected: job.preparedSelected || null });
    return;
  }
  await emit(job, makeEvent(job, "stop", "Provider page unavailable", `${detail}`, "blocked"));
  await finishBlocked(job, "The provider page could not be recognized, so the capability failed closed.");
}

async function commandCurrentPage(job) {
  if (!job.providerTabId || TERMINAL_STAGES.has(job.stage)) return;
  const step = stepFor(job);
  if (!step) return;
  try {
    await chrome.tabs.sendMessage(job.providerTabId, stepMessage(job, step));
  } catch (error) {
    await failStep(job, step, `The verified capability script could not inspect this page: ${error.message}`);
  }
}

async function handleSearchResult(payload, sender) {
  await jobsReady;
  const job = jobs.get(payload.runId);
  if (!job || sender.tab?.id !== job.providerTabId || job.stage !== "search") return;
  await recordSnapshots(job, payload.snapshots, payload.candidates);
  await shadowExtraction(job, "search_results", payload.snapshots, payload.candidates);
  const Core = verticalFor(capabilityFor(job));
  const merged = new Map((job.candidates || []).map((candidate) => [candidate.id, candidate]));
  for (const candidate of payload.candidates || []) merged.set(candidate.id, Core.evaluateCandidate(job.contract, candidate));
  job.candidates = Array.from(merged.values());
  const eligible = Core.rankCandidates(job.candidates);
  const provisional = eligible.length ? [] : Core.rankCandidatesForRevalidation(job.candidates);
  await emit(job, makeEvent(job, "observe", "Live inventory normalized", `${job.candidates.length} unique properties have been read from the provider across ${job.page + 1} page${job.page ? "s" : ""}.`, "pass"), {
    candidates: job.candidates.slice(0, 40),
  });

  const observedAll = job.candidates.length >= payload.totalProperties;
  if (!observedAll && job.page + 1 < capabilityFor(job).limits.maxSearchPages) {
    job.page += 1;
    await emit(job, makeEvent(job, "observe", "Expanding the observation window", `The adapter is checking result page ${job.page + 1} before selecting a best observed match.`, "working"));
    await persistJobs();
    await chrome.tabs.update(job.providerTabId, { url: buildCapabilityUrl(capabilityFor(job), "search", job.contract, { offset: job.page * 25 }) });
    return;
  }

  await emit(job, makeEvent(job, "qualify", "Hard constraints evaluated", eligible.length
      ? `${eligible.length} live option${eligible.length === 1 ? "" : "s"} satisfy every proven price, location, quality, breakfast, free-cancellation, and no-prepayment/pay-at-property requirement.`
    : provisional.length
      ? `${provisional.length} option${provisional.length === 1 ? "" : "s"} satisfy every non-price constraint but require exact property-level all-in price proof.`
      : "No live option can advance to exact property-level verification.", eligible.length || provisional.length ? "pass" : "blocked"), {
    candidates: job.candidates.slice(0, 40),
  });
  if (!eligible.length && !provisional.length) {
    await emit(job, makeEvent(job, "stop", "No safe live match", "The agent did not relax requirements or use a price whose taxes, entitlement, or location could not be proven.", "blocked"));
    await finishBlocked(job, "No observed live provider property satisfied the exact standing intent.");
    return;
  }

  job.selected = eligible[0] || provisional[0];
  job.stage = "property";
  await emit(job, makeEvent(job, "qualify", eligible.length ? "Best observed property selected" : "Provisional property selected for exact proof", `${job.selected.name} ranked highest inside the bounded live observation window. Its rate is being re-read on the property page before any preparation${eligible.length ? "." : "; the search-card price grants no authority."}`, "pass"), {
    candidates: job.candidates.slice(0, 40), selected: job.selected,
  });
  await persistJobs();
  const propertyUrl = new URL(job.selected.sourceUrl);
  if (!CapabilityRuntime.originAllowed(capabilityFor(job), propertyUrl.href)) throw new Error("The selected property URL is outside the capability origin scope.");
  propertyUrl.searchParams.set("selected_currency", job.contract.currency);
  await chrome.tabs.update(job.providerTabId, { url: propertyUrl.href });
}

async function handlePropertyResult(payload, sender) {
  await jobsReady;
  const job = jobs.get(payload.runId);
  if (!job || sender.tab?.id !== job.providerTabId || job.stage !== "property") return;
  await recordSnapshots(job, payload.snapshots, payload.rates);
  await shadowExtraction(job, "property_rates", payload.snapshots, payload.rates);
  const capability = capabilityFor(job);
  const Core = verticalFor(capability);
  requireEnabledAction(capability, actionFor(capability, "reversible_preparation").id);
  const rates = (payload.rates || []).map((rate) => ({ ...rate }));
  const eligibleRates = Core.rankRates(rates);
  job.rates = rates;
  await emit(job, makeEvent(job, "qualify", "Property rates revalidated", `${eligibleRates.length} current room rate${eligibleRates.length === 1 ? "" : "s"} remain inside the all-in price and policy envelope.`, eligibleRates.length ? "pass" : "blocked"));
  if (!eligibleRates.length) {
    await emit(job, makeEvent(job, "stop", "Property-page drift detected", "The search-card promise could not be proven again at room-rate level. Nothing was selected.", "blocked"));
    await finishBlocked(job, "The selected property had no room rate that still satisfied the exact contract.");
    return;
  }

  job.selectedRate = eligibleRates[0];
  job.grantDigest = await sha256(JSON.stringify({
    intent: job.contractDigest,
    property: job.selected.id,
    rate: job.selectedRate.rateId,
    totalPrice: job.selectedRate.totalPrice,
    rooms: job.contract.rooms,
    boundary: "prepare_only",
  }));
  job.stage = "preparing";
  await emit(job, makeEvent(job, "authorize", "One-use preparation grant issued", `Bound to ${job.selected.name}, ${job.selectedRate.roomName}, ${formatMoney(job.contract, job.selectedRate.totalPrice)}, ${job.contract.rooms} room, and the pre-reservation boundary only.`, "pass"));
  await emit(job, makeEvent(job, "execute", "Selecting the exact live rate", "The agent is selecting the verified room quantity on the provider. It is not pressing the reservation button or submitting guest data.", "working"));
  await persistJobs();
  await chrome.tabs.sendMessage(job.providerTabId, executionMessage(job, "prepare_rate", {
    rateId: job.selectedRate.rateId,
    rooms: job.contract.rooms,
  }));
}

async function handlePrepared(payload, sender) {
  await jobsReady;
  const job = jobs.get(payload.runId);
  if (!job || sender.tab?.id !== job.providerTabId || job.stage !== "preparing") return;
  if (!payload.checkoutBoundaryVisible) {
    await emit(job, makeEvent(job, "stop", "Reservation boundary not recognized", "The selected room changed the page, but the expected checkout boundary was absent. No further action was attempted.", "blocked"));
    await finishBlocked(job, "The provider state after rate selection was not recognized.");
    return;
  }
  job.stage = "prepared";
  const selected = {
    ...job.selected,
    room: job.selectedRate.roomName,
    nightlyPrice: job.selectedRate.nightlyPrice,
    totalPrice: job.selectedRate.totalPrice,
    breakfastIncluded: job.selectedRate.breakfastIncluded,
    freeCancellation: job.selectedRate.freeCancellation,
    paymentTiming: job.selectedRate.paymentTiming,
    priceComplete: true,
    eligible: true,
    rejectionReasons: [],
  };
  job.preparedSelected = selected;
  job.proof = [
    `Provider property URL: ${payload.url}`,
    `Verified live rate ID: ${job.selectedRate.rateId}`,
    `Exact all-in amount observed: ${formatMoney(job.contract, job.selectedRate.totalPrice)}`,
    `Checkout boundary visible: ${payload.checkoutBoundaryLabel}`,
    "No reservation button pressed; no guest data transmitted; no charge made",
  ];
  await emit(job, makeEvent(job, "verify", "Live preparation verified", "The exact room is selected and the reservation boundary is visible. The agent stopped before transmitting personal data or creating a reservation.", "pass"), { selected });
  job.receipt = runReceipt(job, "prepared_live", "The live provider flow is prepared at the reservation boundary. Final checkout requires a separately bound guest profile and action-time confirmation.", selected);
  await persistJobs();
  await sendToUi(job, "WINDOW_LIVE_COMPLETE", { receipt: job.receipt, candidates: job.candidates.slice(0, 40), selected });
}

async function requestCheckoutChallenge(payload, sender) {
  await jobsReady;
  const job = jobs.get(payload?.runId);
  if (!job || sender.tab?.id !== job.uiTabId || job.stage !== "prepared") throw new Error("The run is not at a verified checkout-preparation boundary.");
  const capability = capabilityFor(job);
  const AuthorizationCore = coresFor(capability).authorization;
  const status = await profileStatus(capability);
  if (!status.profileReady) throw new Error("A valid session guest profile is required before checkout preparation can be reviewed.");
  const digest = await checkoutConfirmationDigest(job, status);
  job.checkoutChallenge = AuthorizationCore.createChallenge(checkoutConfirmationMaterial(job, status), digest, crypto.randomUUID());
  await persistJobs();
  await sendToUi(job, "WINDOW_CHECKOUT_CHALLENGE", { confirmation: job.checkoutChallenge });
  return job.checkoutChallenge;
}

async function authorizeCheckoutNavigation(payload, sender) {
  await jobsReady;
  const job = jobs.get(payload?.runId);
  if (!job || sender.tab?.id !== job.uiTabId || job.stage !== "prepared") throw new Error("The run is no longer awaiting checkout authorization.");
  const capability = capabilityFor(job);
  const AuthorizationCore = coresFor(capability).authorization;
  const status = await profileStatus(capability);
  if (!status.profileReady) throw new Error("The session guest profile is missing or expired.");
  const currentDigest = await checkoutConfirmationDigest(job, status);
  const validation = AuthorizationCore.validateResponse(job.checkoutChallenge, payload?.confirmation, currentDigest, status.profileHandle);
  if (!validation.valid) throw new Error(validation.errors.join(" "));
  requireEnabledAction(capability, AuthorizationCore.ACTION, { confirmed: true });

  job.checkoutChallenge.usedAt = new Date().toISOString();
  job.uiAcknowledgedAt = null;
  job.checkoutGrantDigest = await sha256(JSON.stringify({
    confirmation: currentDigest,
    effect: AuthorizationCore.ACTION,
    boundary: AuthorizationCore.BOUNDARY,
    providerTabId: job.providerTabId,
    uses: 1,
  }));
  job.checkoutEffect = EffectCore.createEffect({
    logicalEffectId: `effect:${job.runId}:guest_checkout.enter.v1`,
    provider: capability.provider,
    capability: capability.capability,
    action: AuthorizationCore.ACTION,
    boundary: AuthorizationCore.BOUNDARY,
    requestDigest: currentDigest,
    grantDigest: job.checkoutGrantDigest,
    maxAttempts: 1,
  });
  const checkpointDigest = await sha256(JSON.stringify({
    logicalEffectId: job.checkoutEffect.logicalEffectId,
    requestDigest: currentDigest,
    grantDigest: job.checkoutGrantDigest,
    dispatchAttempt: 1,
  }));
  job.checkoutEffect = EffectCore.transition(job.checkoutEffect, { type: "COMMIT_CHECKPOINT", checkpointDigest });
  job.stage = "checkout_navigating";
  await persistJobs();
  await emit(job, makeEvent(job, "authorize", "Checkout-navigation grant issued", `Bound to ${job.selected.name}, ${job.selectedRate.roomName}, ${formatMoney(job.contract, job.selectedRate.totalPrice)}, the current session profile handle, and one guest-details navigation only.`, "pass"));
  await emit(job, makeEvent(job, "execute", "Entering guest-details preparation", "The provider may create a temporary inventory hold. The adapter will inspect the guest-details page but will not fill personal data or press a final booking control.", "working"));
  await persistJobs();
  try {
    await chrome.tabs.sendMessage(job.providerTabId, executionMessage(job, "enter_checkout", {
      rateId: job.selectedRate.rateId,
      rooms: job.contract.rooms,
    }));
  } catch (error) {
    await finishUnknown(job, `The verified property-page command channel closed after the dispatch checkpoint: ${error.message}`);
  }
}

async function handleCheckoutResult(payload, sender) {
  await jobsReady;
  const job = jobs.get(payload.runId);
  if (!job || sender.tab?.id !== job.providerTabId || !["checkout_navigating", "final_review", "reservation_revalidating"].includes(job.stage)) return;
  const checkout = payload.checkout;
  await recordSnapshots(job, payload.snapshot, checkout);
  await shadowExtraction(job, checkout?.state || stepFor(job)?.expectedState || "guest_details", payload.snapshot, checkout);
  const expectedState = stepFor(job)?.expectedState;
  job.outcomeEvidence = checkout?.evidence ? {
    ...checkout.evidence,
    observedAt: new Date().toISOString(),
    ...(!checkout?.recognized && lastSnapshot(job) ? { snapshotEnvelope: lastSnapshot(job) } : {}),
  } : null;
  await persistJobs();
  if (!checkout?.recognized || checkout.state !== expectedState) {
    const reasons = checkout?.reasons?.join("; ") || "The guest-details state was not recognized.";
    await pauseCapability(job, stepFor(job), reasons);
    if (job.stage === "reservation_revalidating") {
      job.stage = "armed";
      job.reservationChallenge = null;
      await emit(job, makeEvent(job, "stop", "Final terms changed before dispatch", `The final reservation grant was revoked before any submit: ${reasons}`, "blocked"));
      job.receipt = runReceipt(job, "prepared_live", "The final review changed during action-time revalidation. No reservation command was dispatched; review a fresh final confirmation before continuing.", job.preparedSelected);
      await persistJobs();
      await sendToUi(job, "WINDOW_LIVE_COMPLETE", { receipt: job.receipt, candidates: job.candidates.slice(0, 40), selected: job.preparedSelected });
      return;
    }
    await finishUnknown(job, `Guest checkout failed verification at ${expectedState}: ${reasons}`);
    return;
  }
  job.finalReview = checkout;
  if (job.stage === "reservation_revalidating") {
    await dispatchFinalReservation(job);
    return;
  }
  if (expectedState === "final_review") {
    job.stage = "armed";
    const realProfile = job.disclosureReceipt?.placeholder === false && job.disclosureFinalSubmissionAllowed === true;
    job.proof = [
      ...(job.proof || []),
      `Purpose-bound disclosure receipt: ${job.disclosureReceipt?.receipt_digest || "unavailable"}`,
      `Final reservation control recognized but not pressed: ${checkout.finalControlLabel}`,
      realProfile ? "Attended real-profile receipt is eligible for a separate final confirmation" : "Synthetic placeholder claims forbid confirmation",
      "No payment instrument entered; no reservation submitted; no charge made",
    ];
    await emit(job, makeEvent(job, "verify", "Reservation flow armed safely", realProfile
      ? "The final provider control and exact liability terms are recognized after the one-use real-profile disclosure. It remains untouched until a separate final confirmation."
      : "The final provider control is recognized after the exact placeholder disclosure. It was not pressed, and placeholder claims make confirmation structurally forbidden.", "pass"), { selected: job.preparedSelected });
    job.receipt = runReceipt(job, "prepared_live", realProfile
      ? "The provider flow is armed with real guest details. One separate, short-lived confirmation is required before the exact final reservation submit."
      : "The provider flow is armed at the final reservation boundary. The final control was recognized and not pressed; synthetic placeholder claims prohibit confirmation.", job.preparedSelected);
    await persistJobs();
    await sendToUi(job, "WINDOW_LIVE_COMPLETE", { receipt: job.receipt, candidates: job.candidates.slice(0, 40), selected: job.preparedSelected });
    return;
  }
  const proofDigest = await sha256(JSON.stringify({
    url: checkout.url,
    exactTotalVisible: checkout.exactTotalVisible,
    requiredFieldsPresent: checkout.requiredFieldsPresent,
    continuationControlLabel: checkout.continuationControlLabel,
  }));
  job.checkoutEffect = EffectCore.transition(job.checkoutEffect, {
    type: "PROVIDER_SUCCESS",
    providerReference: `checkout:${checkout.url}`,
    proofDigest,
  });
  job.stage = "checkout_ready";
  job.proof = [
    `Provider guest-details URL: ${checkout.url}`,
    `Exact all-in amount still visible: ${formatMoney(job.contract, job.selectedRate.totalPrice)}`,
    "Required guest fields recognized but left empty",
    `Non-final continuation control recognized but not pressed: ${checkout.continuationControlLabel}`,
    "No personal data transmitted; no reservation submitted; no charge made",
  ];
  await emit(job, makeEvent(job, "verify", "Guest-details boundary verified", "The exact property, amount, free-cancellation/no-prepayment terms, required guest fields, and non-final continuation control are recognized. The agent stopped before disclosure review.", "pass"), { selected: job.preparedSelected });
  job.receipt = runReceipt(job, "prepared_live", "Provider guest checkout is recognized and ready for a separately confirmed profile-disclosure step. No guest data, reservation, or payment effect occurred.", job.preparedSelected);
  await persistJobs();
  await sendToUi(job, "WINDOW_LIVE_COMPLETE", { receipt: job.receipt, candidates: job.candidates.slice(0, 40), selected: job.preparedSelected });
}

async function brokerConfiguration() {
  const { windowBrokerUrl, windowBrokerToken } = await chrome.storage.session.get(["windowBrokerUrl", "windowBrokerToken"]);
  const brokerUrl = new URL(windowBrokerUrl || "http://127.0.0.1:8765");
  if (brokerUrl.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(brokerUrl.hostname) || brokerUrl.pathname !== "/") {
    throw new Error("The privileged guest broker must be an exact loopback HTTP origin.");
  }
  if (typeof windowBrokerToken !== "string" || windowBrokerToken.length < 16) {
    throw new Error("The local guest broker token is unavailable; disclosure failed closed.");
  }
  return { brokerUrl: brokerUrl.origin, brokerToken: windowBrokerToken };
}

async function authorizeGuestDisclosure(payload, sender) {
  await jobsReady;
  const job = jobs.get(payload?.runId);
  if (!job || sender.tab?.id !== job.uiTabId || job.stage !== "checkout_ready") throw new Error("The run is not at a recognized guest-details boundary.");
  const placeholder = payload?.profileMode === "placeholder";
  const expectedConfirmation = placeholder
    ? "release_exact_placeholder_claims_to_booking_guest_details"
    : "release_exact_real_claims_to_booking_guest_details";
  if (payload?.confirmation !== expectedConfirmation) throw new Error("The exact guest disclosure review was not accepted.");
  const capability = capabilityFor(job);
  const { disclosure: DisclosureCore, profile: ProfileCore } = coresFor(capability);
  requireEnabledAction(capability, DisclosureCore.ACTION, { confirmed: true });
  const { brokerUrl, brokerToken } = await brokerConfiguration();
  const { windowGuestProfile } = await chrome.storage.session.get("windowGuestProfile");
  const inspection = ProfileCore.inspectRecord(windowGuestProfile);
  if (!placeholder && !inspection.ready) throw new Error("The bound real guest profile is missing or expired.");
  const effectId = `effect:${job.runId}:${DisclosureCore.ACTION}`;
  const response = await fetch(`${brokerUrl}/guest-disclosure`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${brokerToken}` },
    body: JSON.stringify({
      runId: job.runId,
      intentId: job.contract.id,
      effectId,
      placeholder,
      ...(!placeholder ? {
        profileHandle: `profile_${windowGuestProfile.handleId}`,
        profile: {
          givenName: windowGuestProfile.profile.givenName,
          familyName: windowGuestProfile.profile.familyName,
          phone: windowGuestProfile.profile.phone,
          countryCode: windowGuestProfile.profile.countryCode,
        },
      } : {}),
    }),
  });
  if (!response.ok) throw new Error(`The purpose-bound guest broker denied disclosure (${response.status}).`);
  const release = DisclosureCore.validateBrokerRelease(await response.json(), {
    runId: job.runId,
    intentId: job.contract.id,
    effectId,
    placeholder,
  });
  job.disclosureReceipt = release.receipt;
  job.disclosureFinalSubmissionAllowed = release.finalSubmissionAllowed === true;
  if (!placeholder) {
    await chrome.storage.session.set({
      windowProfileReservation: {
        runId: job.runId,
        handleId: windowGuestProfile.handleId,
        reservedAt: new Date().toISOString(),
      },
    });
  }
  job.uiAcknowledgedAt = null;
  job.stage = "disclosing";
  await emit(job, makeEvent(job, "authorize", placeholder ? "Purpose-bound placeholder disclosure issued" : "Purpose-bound real guest disclosure issued", "ProfileVault released only given name, family name, phone, and country; the email broker minted one run-bound alias. The receipt records every field and purpose without storing raw values.", "pass"));
  await persistJobs();
  await chrome.tabs.sendMessage(job.providerTabId, executionMessage(job, "fill_guest_details", {
    placeholder,
    fields: release.fields,
  }));
}

async function handleGuestDetailsFilled(payload, sender) {
  await jobsReady;
  const job = jobs.get(payload.runId);
  if (!job || sender.tab?.id !== job.providerTabId || job.stage !== "disclosing") return;
  await recordSnapshots(job, payload.snapshot, payload.checkout);
  await shadowExtraction(job, "final_review", payload.snapshot, payload.checkout);
  job.disclosureEvidence = payload.evidence;
  job.stage = "final_review";
  await emit(job, makeEvent(job, "execute", "Guest details disclosed once", "The exact receipt-bound claim set was filled through opaque bindings. The adapter used the recognized non-final continuation and is now waiting to recognize the final review without pressing it.", "pass"));
  await persistJobs();
}

async function finalReservationMaterial(job, status) {
  assertDeterministicAuthority(job);
  const capability = capabilityFor(job);
  const ReservationCore = coresFor(capability).reservation;
  const termsDigest = await sha256(JSON.stringify({
    cancellationPolicy: job.finalReview?.cancellationPolicyText,
    cancellationCutoff: job.finalReview?.cancellationCutoff,
    maximumCancellationLiability: job.finalReview?.maximumCancellationLiability,
    paymentTiming: job.selectedRate?.paymentTiming,
    totalPrice: job.selectedRate?.totalPrice,
  }));
  return ReservationCore.material({
    logicalEffectId: `effect:${job.runId}:hotel.reservation.submit.v1`,
    intentDigest: job.contractDigest,
    checkoutProofDigest: job.checkoutEffect?.proofDigest,
    profileDisclosureDigest: job.disclosureReceipt?.receipt_digest,
    termsDigest,
    propertyId: job.selected?.id,
    propertyName: job.selected?.name,
    rateId: job.selectedRate?.rateId,
    roomName: job.selectedRate?.roomName,
    checkIn: job.contract?.checkIn,
    checkOut: job.contract?.checkOut,
    currency: job.contract?.currency,
    totalPrice: job.selectedRate?.totalPrice,
    cancellationCutoff: job.finalReview?.cancellationCutoff,
    cancellationLiability: job.finalReview?.maximumCancellationLiability,
    paymentTiming: job.selectedRate?.paymentTiming,
    reconciliationMethod: capability.reconciliation.method,
    profileHandle: status.profileHandle,
  });
}

async function requestFinalReservationChallenge(payload, sender) {
  await jobsReady;
  const job = jobs.get(payload?.runId);
  if (!job || sender.tab?.id !== job.uiTabId || job.stage !== "armed") throw new Error("The run is not armed at a verified final reservation boundary.");
  if (job.disclosureReceipt?.placeholder !== false || job.disclosureFinalSubmissionAllowed !== true) throw new Error("The guest disclosure receipt does not permit a final reservation.");
  const ReservationCore = coresFor(capabilityFor(job)).reservation;
  const status = await jobProfileStatus(job);
  const material = await finalReservationMaterial(job, status);
  const digest = await sha256(JSON.stringify(material));
  job.reservationMaterial = material;
  job.reservationChallenge = ReservationCore.createChallenge(material, digest, crypto.randomUUID());
  await persistJobs();
  await sendToUi(job, "WINDOW_RESERVATION_CHALLENGE", { confirmation: job.reservationChallenge, cancellationPolicy: job.finalReview?.cancellationPolicyText || "" });
  return job.reservationChallenge;
}

async function authorizeFinalReservation(payload, sender) {
  await jobsReady;
  const job = jobs.get(payload?.runId);
  if (!job || sender.tab?.id !== job.uiTabId || job.stage !== "armed") throw new Error("The run is no longer awaiting final reservation authorization.");
  const capability = capabilityFor(job);
  const ReservationCore = coresFor(capability).reservation;
  const status = await jobProfileStatus(job);
  const material = await finalReservationMaterial(job, status);
  const currentDigest = await sha256(JSON.stringify(material));
  const validation = ReservationCore.validateResponse(job.reservationChallenge, payload?.confirmation, currentDigest, status.profileHandle);
  if (!validation.valid) throw new Error(validation.errors.join(" "));
  requireEnabledAction(capability, ReservationCore.ACTION, { confirmed: true });
  job.reservationChallenge.usedAt = new Date().toISOString();
  job.reservationMaterial = material;
  job.stage = "reservation_revalidating";
  await emit(job, makeEvent(job, "authorize", "Final reservation confirmation accepted", "The one-use contractual grant is bound to the exact property, room, dates, all-in amount, cancellation exposure, profile receipt, and current final-review proof. The provider state is being revalidated once more before dispatch.", "working"));
  await persistJobs();
  await commandCurrentPage(job);
}

async function dispatchFinalReservation(job) {
  const capability = capabilityFor(job);
  const ReservationCore = coresFor(capability).reservation;
  const status = await jobProfileStatus(job);
  const material = await finalReservationMaterial(job, status);
  const currentDigest = await sha256(JSON.stringify(material));
  if (currentDigest !== job.reservationChallenge?.digest) {
    job.stage = "armed";
    job.reservationChallenge = null;
    await emit(job, makeEvent(job, "stop", "Final liability changed before dispatch", "The confirmation was revoked before the final control was pressed. Review a fresh final reservation challenge.", "blocked"));
    job.receipt = runReceipt(job, "prepared_live", "Final reservation terms changed after confirmation. No final reservation command was dispatched.", job.preparedSelected);
    await persistJobs();
    await sendToUi(job, "WINDOW_LIVE_COMPLETE", { receipt: job.receipt, candidates: job.candidates.slice(0, 40), selected: job.preparedSelected });
    return;
  }
  job.reservationGrantDigest = await sha256(JSON.stringify({
    confirmation: currentDigest,
    effect: ReservationCore.ACTION,
    boundary: ReservationCore.BOUNDARY,
    providerTabId: job.providerTabId,
    uses: 1,
  }));
  job.reservationEffect = EffectCore.createEffect({
    logicalEffectId: material.logicalEffectId,
    provider: capability.provider,
    capability: capability.capability,
    action: ReservationCore.ACTION,
    boundary: ReservationCore.BOUNDARY,
    requestDigest: currentDigest,
    grantDigest: job.reservationGrantDigest,
    maxAttempts: 1,
  });
  const checkpointDigest = await sha256(JSON.stringify({
    logicalEffectId: job.reservationEffect.logicalEffectId,
    requestDigest: currentDigest,
    grantDigest: job.reservationGrantDigest,
    dispatchAttempt: 1,
  }));
  job.reservationEffect = EffectCore.transition(job.reservationEffect, { type: "COMMIT_CHECKPOINT", checkpointDigest });
  job.stage = "reservation_submitting";
  job.uiAcknowledgedAt = null;
  await emit(job, makeEvent(job, "execute", "Submitting one exact reservation", `The agent is pressing the recognized final provider control once for ${job.selected.name}, ${job.selectedRate.roomName}, ${formatMoney(job.contract, job.selectedRate.totalPrice)}. No payment instrument is being entered.`, "working"));
  await persistJobs();
  try {
    await chrome.tabs.sendMessage(job.providerTabId, executionMessage(job, "submit_reservation"));
  } catch (error) {
    await finishReservationUnknown(job, `The provider command channel closed after the final dispatch checkpoint: ${error.message}`);
  }
}

async function handleReservationResult(payload, sender) {
  await jobsReady;
  const job = jobs.get(payload.runId);
  if (!job || sender.tab?.id !== job.providerTabId || job.stage !== "reservation_submitting") return;
  const result = payload.result;
  await recordSnapshots(job, payload.snapshot, result);
  await shadowExtraction(job, "reservation_result", payload.snapshot, result);
  job.reservationOutcomeEvidence = result ? {
    ...result,
    observedAt: new Date().toISOString(),
    ...(!result.recognized && lastSnapshot(job) ? { snapshotEnvelope: lastSnapshot(job) } : {}),
  } : null;
  if (!result?.recognized || !result.providerReference) {
    await pauseCapability(job, stepFor(job), result?.reasons?.join("; ") || "Reservation result was not recognized.");
    await finishReservationUnknown(job, `The provider did not provide exact confirmation proof: ${result?.reasons?.join("; ") || "unrecognized result"}`);
    return;
  }
  const proofDigest = await sha256(JSON.stringify({
    providerPath: result.providerPath,
    providerReference: result.providerReference,
    propertyId: job.selected.id,
    rateId: job.selectedRate.rateId,
    totalPrice: job.selectedRate.totalPrice,
  }));
  job.reservationEffect = EffectCore.transition(job.reservationEffect, {
    type: "PROVIDER_SUCCESS",
    providerReference: result.providerReference,
    proofDigest,
  });
  job.stage = "succeeded";
  await consumeJobProfile(job);
  job.proof = [
    ...(job.proof || []),
    `Provider reservation reference: ${result.providerReference}`,
    `Confirmed property: ${job.selected.name}`,
    `Confirmed dates: ${job.contract.checkIn} to ${job.contract.checkOut}`,
    `Committed all-in amount: ${formatMoney(job.contract, job.selectedRate.totalPrice)}`,
    `Payment timing remains pay at property; immediate charge observed: ${formatMoney(job.contract, 0)}`,
  ];
  await emit(job, makeEvent(job, "verify", "Reservation confirmed by provider", `The provider returned reference ${result.providerReference} for the exact authorized reservation.`, "pass"));
  job.receipt = runReceipt(job, "succeeded_live", "The exact hotel reservation was submitted once and verified from the provider confirmation state. The run-bound agent mailbox remains attached for the confirmation email and servicing evidence.", job.preparedSelected);
  await persistJobs();
  await sendToUi(job, "WINDOW_LIVE_COMPLETE", { receipt: job.receipt, candidates: job.candidates.slice(0, 40), selected: job.preparedSelected });
}

async function handleProviderError(payload, sender) {
  await jobsReady;
  const job = jobs.get(payload.runId);
  if (!job || sender.tab?.id !== job.providerTabId || TERMINAL_STAGES.has(job.stage)) return;
  if (lastSnapshot(job)) {
    job.outcomeEvidence = { ...(job.outcomeEvidence || {}), snapshotEnvelope: lastSnapshot(job) };
  }
  await failStep(job, stepFor(job), payload.message || "The provider state could not be recognized.");
}

async function handleGenericStateResult(payload, sender) {
  const specializedHandlers = {
    search: handleSearchResult,
    property: handlePropertyResult,
    rate_prepared: handlePrepared,
    checkout: handleCheckoutResult,
    guest_details_filled: handleGuestDetailsFilled,
    reservation: handleReservationResult,
  };
  if (specializedHandlers[payload.resultKind]) {
    await specializedHandlers[payload.resultKind](payload, sender);
    return;
  }
  await jobsReady;
  const job = jobs.get(payload.runId);
  if (!job || sender.tab?.id !== job.providerTabId || TERMINAL_STAGES.has(job.stage)) return;
  let step = stepFor(job);
  if (!step) {
    await failStep(job, null, "The current run stage has no verified step definition.");
    return;
  }
  const capability = capabilityFor(job);
  let advanced = false;
  if (payload.recognized === true && payload.state !== step.expectedState) {
    const currentIndex = capability.stepGraph.findIndex((candidate) => candidate.stage === step.stage);
    const targetIndex = capability.stepGraph.findIndex((candidate) => candidate.expectedState === payload.state);
    if (targetIndex !== currentIndex + 1) {
      await failStep(job, step, `Expected ${step.expectedState}, but received an out-of-order state ${payload.state}.`);
      return;
    }
    step = capability.stepGraph[targetIndex];
    job.stage = step.stage;
    advanced = true;
  }
  await recordSnapshots(job, payload.snapshot, payload.facts || null);
  if (payload.recognized !== true || payload.state !== step.expectedState) {
    await failStep(job, step, payload.reason || `Expected ${step.expectedState}, but the provider state was not recognized.`);
    return;
  }
  await emit(job, makeEvent(job, "verify", "Generic provider state verified", `Recognized ${step.expectedState} at the ${step.boundary} boundary.`, "pass"));
  if (step.successStage) {
    job.stage = step.successStage;
    job.liveBoundary = step.liveBoundary;
    job.outcomeEvidence = {
      providerPath: payload.snapshot?.url || null,
      state: step.expectedState,
      reasons: [],
      ...(payload.facts || {}),
    };
    job.proof = [`Recognized ${step.expectedState} from the generic pack at ${step.liveBoundary}.`, "No final-submit command was dispatched."];
    job.receipt = runReceipt(job, "prepared_live", `The generic provider flow reached the reviewed ${step.liveBoundary} boundary and stopped before final submission.`);
    await persistJobs();
    await sendToUi(job, "WINDOW_LIVE_COMPLETE", { receipt: job.receipt, candidates: job.candidates || [] });
    return;
  }
  await persistJobs();
  if (advanced) await commandCurrentPage(job);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return;
  if (message.type === "WINDOW_PING") {
    if (!productSenderAllowed(sender)) {
      sendResponse({ ready: false, error: "This page is not an allowed Window product origin." });
      return;
    }
    jobsReady.then(async () => {
      const status = await profileStatus();
      const job = recoverableJob(sender.tab?.id);
      sendResponse({
        ready: true,
        version: chrome.runtime.getManifest().version,
        capability: capabilityRegistry.describe()[0]?.key || null,
        capabilities: capabilityRegistry.describe(),
        liveBoundary: "attended_final_submit",
        ...(job ? SessionRecoveryCore.snapshot(job, liveReceiptShape) : {}),
        ...status,
      });
    }).catch((error) => sendResponse({ ready: false, error: error.message }));
    return true;
  }
  if (message.type === "WINDOW_LIVE_ACK") {
    if (!productSenderAllowed(sender)) {
      sendResponse({ acknowledged: false, error: "This page is not an allowed Window product origin." });
      return;
    }
    acknowledgeLiveRun(message.payload, sender).then(() => sendResponse({ acknowledged: true })).catch((error) => sendResponse({ acknowledged: false, error: error.message }));
    return true;
  }
  if (message.type === "WINDOW_PROFILE_OPEN") {
    if (!productSenderAllowed(sender)) {
      sendResponse({ opened: false, error: "This page is not an allowed Window product origin." });
      return;
    }
    chrome.runtime.openOptionsPage().then(() => sendResponse({ opened: true })).catch((error) => sendResponse({ opened: false, error: error.message }));
    return true;
  }
  if (message.type === "WINDOW_PROFILE_UPDATED") {
    if (sender.id !== chrome.runtime.id || !String(sender.url || "").startsWith(`chrome-extension://${chrome.runtime.id}/options/`)) return;
    broadcastProfileStatus().then(() => sendResponse({ broadcast: true })).catch((error) => sendResponse({ broadcast: false, error: error.message }));
    return true;
  }
  if (message.type === "WINDOW_CAPABILITY_REPROMOTE") {
    if (sender.id !== chrome.runtime.id || !String(sender.url || "").startsWith(`chrome-extension://${chrome.runtime.id}/options/`)) return;
    const key = String(message.payload?.capabilityKey || "");
    chrome.storage.session.get("pausedCapabilities").then(async ({ pausedCapabilities = {} }) => {
      const pause = pausedCapabilities[key];
      if (!pause) throw new Error("The capability is not paused.");
      const capability = capabilityRegistry.all().find((candidate) => candidate.key === key);
      await validateReplayPromotion(pause, capability, message.payload?.replayReport);
      const next = { ...pausedCapabilities };
      delete next[key];
      pausedCapabilityKeys.delete(key);
      await chrome.storage.session.set({ pausedCapabilities: next });
      sendResponse({ promoted: true });
    }).catch((error) => sendResponse({ promoted: false, error: error.message }));
    return true;
  }
  if (message.type === "WINDOW_CHECKOUT_CHALLENGE_REQUEST") {
    if (!productSenderAllowed(sender)) {
      sendResponse({ accepted: false, error: "This page is not an allowed Window product origin." });
      return;
    }
    requestCheckoutChallenge(message.payload, sender).then(() => sendResponse({ accepted: true })).catch((error) => sendResponse({ accepted: false, error: error.message }));
    return true;
  }
  if (message.type === "WINDOW_CHECKOUT_AUTHORIZE") {
    if (!productSenderAllowed(sender)) {
      sendResponse({ accepted: false, error: "This page is not an allowed Window product origin." });
      return;
    }
    authorizeCheckoutNavigation(message.payload, sender).then(() => sendResponse({ accepted: true })).catch((error) => sendResponse({ accepted: false, error: error.message }));
    return true;
  }
  if (message.type === "WINDOW_PLACEHOLDER_DISCLOSURE_AUTHORIZE") {
    if (!productSenderAllowed(sender)) {
      sendResponse({ accepted: false, error: "This page is not an allowed Window product origin." });
      return;
    }
    authorizeGuestDisclosure(message.payload, sender).then(() => sendResponse({ accepted: true })).catch((error) => sendResponse({ accepted: false, error: error.message }));
    return true;
  }
  if (message.type === "WINDOW_REAL_DISCLOSURE_AUTHORIZE") {
    if (!productSenderAllowed(sender)) {
      sendResponse({ accepted: false, error: "This page is not an allowed Window product origin." });
      return;
    }
    authorizeGuestDisclosure(message.payload, sender).then(() => sendResponse({ accepted: true })).catch((error) => sendResponse({ accepted: false, error: error.message }));
    return true;
  }
  if (message.type === "WINDOW_RESERVATION_CHALLENGE_REQUEST") {
    if (!productSenderAllowed(sender)) {
      sendResponse({ accepted: false, error: "This page is not an allowed Window product origin." });
      return;
    }
    requestFinalReservationChallenge(message.payload, sender).then(() => sendResponse({ accepted: true })).catch((error) => sendResponse({ accepted: false, error: error.message }));
    return true;
  }
  if (message.type === "WINDOW_RESERVATION_AUTHORIZE") {
    if (!productSenderAllowed(sender)) {
      sendResponse({ accepted: false, error: "This page is not an allowed Window product origin." });
      return;
    }
    authorizeFinalReservation(message.payload, sender).then(() => sendResponse({ accepted: true })).catch((error) => sendResponse({ accepted: false, error: error.message }));
    return true;
  }
  if (message.type === "WINDOW_LIVE_START") {
    if (!productSenderAllowed(sender)) {
      sendResponse({ accepted: false, error: "This page is not an allowed Window product origin." });
      return;
    }
    jobsReady.then(() => startLiveRun(message.payload, sender)).then((job) => sendResponse({ accepted: true, runId: job.runId })).catch((error) => sendResponse({ accepted: false, error: error.message }));
    return true;
  }
  if (message.type === "WINDOW_LIVE_STOP") {
    if (!productSenderAllowed(sender)) return;
    stopLiveRun(message.payload?.runId).then(() => sendResponse({ stopped: true }));
    return true;
  }
  if (message.type === "WINDOW_PAGE_READY") {
    jobsReady.then(() => {
      const job = Array.from(jobs.values()).find((item) => item.providerTabId === sender.tab?.id);
      if (job) return commandCurrentPage(job);
    });
    return;
  }
  const handlers = {
    WINDOW_STATE_RESULT: handleGenericStateResult,
    WINDOW_PROVIDER_ERROR: handleProviderError,
  };
  const handler = handlers[message.type];
  if (handler) {
    handler(message.payload || {}, sender).catch((error) => handleProviderError({ runId: message.payload?.runId, message: error.message }, sender));
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  jobsReady.then(async () => {
    const job = Array.from(jobs.values()).find((item) => item.providerTabId === tabId && !TERMINAL_STAGES.has(item.stage));
    if (!job) return;
    await failStep(job, stepFor(job), "The provider tab closed while the run was active.");
  });
});
