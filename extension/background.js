"use strict";

importScripts("lib/capability-runtime.js", "providers/booking-manifest.js", "lib/booking-core.js", "lib/profile-core.js", "lib/authorization-core.js", "lib/effect-core.js", "lib/session-recovery-core.js");

const CapabilityRuntime = self.WindowCapabilityRuntime;
const Core = self.WindowBookingCore;
const ProfileCore = self.WindowProfileCore;
const AuthorizationCore = self.WindowAuthorizationCore;
const EffectCore = self.WindowEffectCore;
const SessionRecoveryCore = self.WindowSessionRecoveryCore;
const capabilityRegistry = CapabilityRuntime.createRegistry([self.WindowBookingCapabilityManifest]);
const BookingCapability = capabilityRegistry.require("booking.com", "hotel.search_and_book.v1");
const jobs = new Map();
const MAX_SEARCH_PAGES = BookingCapability.limits.maxSearchPages;
const PRODUCT_HOSTS = new Set(["localhost", "127.0.0.1", "window-autonomous-agent.rahulbishnoi3636.chatgpt.site"]);

const jobsReady = chrome.storage.session.get("windowJobs").then(({ windowJobs }) => {
  for (const job of windowJobs || []) jobs.set(job.runId, job);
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

async function sha256(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

async function profileStatus() {
  const { windowGuestProfile } = await chrome.storage.session.get("windowGuestProfile");
  const inspection = ProfileCore.inspectRecord(windowGuestProfile);
  if (!inspection.ready) {
    if (windowGuestProfile) await chrome.storage.session.remove("windowGuestProfile");
    return { profileReady: false, profileReason: inspection.reason, profileHandle: null, profileExpiresAt: null };
  }
  return {
    profileReady: true,
    profileReason: null,
    profileHandle: `profile_${windowGuestProfile.handleId}`,
    profileExpiresAt: windowGuestProfile.expiresAt,
  };
}

function checkoutConfirmationMaterial(job, status) {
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

function runReceipt(job, status, explanation, selected = null) {
  return {
    runId: job.runId,
    intentId: job.contract.id,
    status,
    provider: BookingCapability.provider,
    mode: "live",
    selected,
    chargedAmount: 0,
    providerReference: null,
    grantDigest: job.checkoutGrantDigest || job.grantDigest || null,
    liveBoundary: job.stage === "armed" ? "armed" : job.stage === "checkout_ready" ? "guest_checkout_ready" : job.stage === "prepared" ? "property_rate_selected" : null,
    logicalEffectId: job.checkoutEffect?.logicalEffectId || null,
    effectStatus: job.checkoutEffect?.phase || null,
    dispatchAttempts: job.checkoutEffect?.dispatchAttempts || 0,
    outcomeEvidence: job.outcomeEvidence || null,
    proof: job.proof || ["zero consequential provider effects"],
    explanation,
  };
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

async function startLiveRun(payload, sender) {
  const runId = String(payload?.runId || "");
  const contract = payload?.contract;
  if (!runId || jobs.has(runId)) throw new Error("A unique run ID is required.");
  const capability = capabilityRegistry.require(contract?.provider, contract?.capability);
  CapabilityRuntime.requireEnabledAction(capability, "hotel.search.observe.v1");
  const errors = Core.validateContract(contract);
  if (errors.length) throw new Error(errors.join("; "));

  const job = {
    runId,
    contract,
    uiTabId: sender.tab.id,
    bookingTabId: null,
    stage: "opening_search",
    page: 0,
    events: [],
    candidates: [],
    sequence: 0,
    startedAt: new Date().toISOString(),
  };
  job.contractDigest = await sha256(JSON.stringify(contract));
  jobs.set(runId, job);
  await emit(job, makeEvent(job, "observe", "Opening the live provider", "A dedicated Booking.com tab is being opened with the exact destination, dates, occupancy, and capability filters.", "working"));
  const tab = await chrome.tabs.create({ url: Core.buildSearchUrl(contract), active: true });
  job.bookingTabId = tab.id;
  job.stage = "search";
  await persistJobs();
  return job;
}

async function stopLiveRun(runId) {
  await jobsReady;
  const job = jobs.get(runId);
  if (!job || ["blocked", "prepared", "checkout_ready", "armed", "unknown", "stopped"].includes(job.stage)) return;
  if (job.stage === "checkout_navigating") {
    await finishUnknown(job, "The operator stopped while a hold-capable provider navigation was in flight.");
    return;
  }
  job.stage = "stopped";
  if (job.bookingTabId) {
    try { await chrome.tabs.sendMessage(job.bookingTabId, { type: "WINDOW_BOOKING_STOP", runId }); } catch { /* already navigated */ }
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

async function commandCurrentPage(job) {
  if (!job.bookingTabId || ["blocked", "prepared", "checkout_ready", "armed", "unknown", "stopped"].includes(job.stage)) return;
  const message = job.stage === "search"
    ? { type: "WINDOW_OBSERVE_SEARCH", runId: job.runId, contract: job.contract }
    : job.stage === "property"
      ? { type: "WINDOW_OBSERVE_PROPERTY", runId: job.runId, contract: job.contract, selected: job.selected }
      : ["checkout_navigating", "final_review"].includes(job.stage)
        ? { type: "WINDOW_OBSERVE_CHECKOUT", runId: job.runId, contract: job.contract, selected: job.selected, selectedRate: job.selectedRate }
      : null;
  if (!message) return;
  try {
    await chrome.tabs.sendMessage(job.bookingTabId, message);
  } catch (error) {
    if (["checkout_navigating", "final_review"].includes(job.stage)) {
      await finishUnknown(job, `The guest-checkout page could not be inspected after dispatch: ${error.message}`);
      return;
    }
    await emit(job, makeEvent(job, "stop", "Provider page unavailable", `The verified Booking.com capability script could not inspect this page: ${error.message}`, "blocked"));
    await finishBlocked(job, "The provider page could not be recognized, so the capability failed closed.");
  }
}

async function handleSearchResult(payload, sender) {
  await jobsReady;
  const job = jobs.get(payload.runId);
  if (!job || sender.tab?.id !== job.bookingTabId || job.stage !== "search") return;
  const merged = new Map((job.candidates || []).map((candidate) => [candidate.id, candidate]));
  for (const candidate of payload.candidates || []) merged.set(candidate.id, Core.evaluateCandidate(job.contract, candidate));
  job.candidates = Array.from(merged.values());
  const eligible = Core.rankCandidates(job.candidates);
  const provisional = eligible.length ? [] : Core.rankCandidatesForRevalidation(job.candidates);
  await emit(job, makeEvent(job, "observe", "Live inventory normalized", `${job.candidates.length} unique properties have been read from Booking.com across ${job.page + 1} page${job.page ? "s" : ""}.`, "pass"), {
    candidates: job.candidates.slice(0, 40),
  });

  const observedAll = job.candidates.length >= payload.totalProperties;
  if (!observedAll && job.page + 1 < MAX_SEARCH_PAGES) {
    job.page += 1;
    await emit(job, makeEvent(job, "observe", "Expanding the observation window", `The adapter is checking result page ${job.page + 1} before selecting a best observed match.`, "working"));
    await persistJobs();
    await chrome.tabs.update(job.bookingTabId, { url: Core.buildSearchUrl(job.contract, job.page * 25) });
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
    await finishBlocked(job, "No observed live Booking.com property satisfied the exact standing intent.");
    return;
  }

  job.selected = eligible[0] || provisional[0];
  job.stage = "property";
  await emit(job, makeEvent(job, "qualify", eligible.length ? "Best observed property selected" : "Provisional property selected for exact proof", `${job.selected.name} ranked highest inside the bounded live observation window. Its rate is being re-read on the property page before any preparation${eligible.length ? "." : "; the search-card price grants no authority."}`, "pass"), {
    candidates: job.candidates.slice(0, 40), selected: job.selected,
  });
  await persistJobs();
  const propertyUrl = new URL(job.selected.sourceUrl);
  propertyUrl.searchParams.set("selected_currency", job.contract.currency);
  await chrome.tabs.update(job.bookingTabId, { url: propertyUrl.href });
}

async function handlePropertyResult(payload, sender) {
  await jobsReady;
  const job = jobs.get(payload.runId);
  if (!job || sender.tab?.id !== job.bookingTabId || job.stage !== "property") return;
  CapabilityRuntime.requireEnabledAction(BookingCapability, "hotel.rate.select.v1");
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
  await emit(job, makeEvent(job, "authorize", "One-use preparation grant issued", `Bound to ${job.selected.name}, ${job.selectedRate.roomName}, INR ${job.selectedRate.totalPrice.toLocaleString("en-IN")}, ${job.contract.rooms} room, and the pre-reservation boundary only.`, "pass"));
  await emit(job, makeEvent(job, "execute", "Selecting the exact live rate", "The agent is selecting the verified room quantity on Booking.com. It is not pressing the reservation button or submitting guest data.", "working"));
  await persistJobs();
  await chrome.tabs.sendMessage(job.bookingTabId, {
    type: "WINDOW_PREPARE_RATE",
    runId: job.runId,
    rateId: job.selectedRate.rateId,
    rooms: job.contract.rooms,
  });
}

async function handlePrepared(payload, sender) {
  await jobsReady;
  const job = jobs.get(payload.runId);
  if (!job || sender.tab?.id !== job.bookingTabId || job.stage !== "preparing") return;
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
    `Booking.com property URL: ${payload.url}`,
    `Verified live rate ID: ${job.selectedRate.rateId}`,
    `Exact all-in amount observed: INR ${job.selectedRate.totalPrice}`,
    `Checkout boundary visible: ${payload.checkoutBoundaryLabel}`,
    "No reservation button pressed; no guest data transmitted; no charge made",
  ];
  await emit(job, makeEvent(job, "verify", "Live preparation verified", "The exact room is selected and the reservation boundary is visible. The agent stopped before transmitting personal data or creating a reservation.", "pass"), { selected });
  job.receipt = runReceipt(job, "prepared_live", "The live Booking.com flow is prepared at the reservation boundary. Final checkout requires a separately bound guest profile and action-time confirmation.", selected);
  await persistJobs();
  await sendToUi(job, "WINDOW_LIVE_COMPLETE", { receipt: job.receipt, candidates: job.candidates.slice(0, 40), selected });
}

async function requestCheckoutChallenge(payload, sender) {
  await jobsReady;
  const job = jobs.get(payload?.runId);
  if (!job || sender.tab?.id !== job.uiTabId || job.stage !== "prepared") throw new Error("The run is not at a verified checkout-preparation boundary.");
  const status = await profileStatus();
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
  const status = await profileStatus();
  if (!status.profileReady) throw new Error("The session guest profile is missing or expired.");
  const currentDigest = await checkoutConfirmationDigest(job, status);
  const validation = AuthorizationCore.validateResponse(job.checkoutChallenge, payload?.confirmation, currentDigest, status.profileHandle);
  if (!validation.valid) throw new Error(validation.errors.join(" "));
  CapabilityRuntime.requireEnabledAction(BookingCapability, "guest_checkout.enter.v1", { confirmed: true });

  job.checkoutChallenge.usedAt = new Date().toISOString();
  job.uiAcknowledgedAt = null;
  job.checkoutGrantDigest = await sha256(JSON.stringify({
    confirmation: currentDigest,
    effect: AuthorizationCore.ACTION,
    boundary: AuthorizationCore.BOUNDARY,
    bookingTabId: job.bookingTabId,
    uses: 1,
  }));
  job.checkoutEffect = EffectCore.createEffect({
    logicalEffectId: `effect:${job.runId}:guest_checkout.enter.v1`,
    provider: BookingCapability.provider,
    capability: BookingCapability.capability,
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
  await emit(job, makeEvent(job, "authorize", "Checkout-navigation grant issued", `Bound to ${job.selected.name}, ${job.selectedRate.roomName}, INR ${job.selectedRate.totalPrice.toLocaleString("en-IN")}, the current session profile handle, and one guest-details navigation only.`, "pass"));
  await emit(job, makeEvent(job, "execute", "Entering guest-details preparation", "Booking.com may create a temporary inventory hold. The adapter will inspect the guest-details page but will not fill personal data or press a final booking control.", "working"));
  await persistJobs();
  try {
    await chrome.tabs.sendMessage(job.bookingTabId, {
      type: "WINDOW_ENTER_CHECKOUT",
      runId: job.runId,
      rateId: job.selectedRate.rateId,
      rooms: job.contract.rooms,
    });
  } catch (error) {
    await finishUnknown(job, `The verified property-page command channel closed after the dispatch checkpoint: ${error.message}`);
  }
}

async function handleCheckoutResult(payload, sender) {
  await jobsReady;
  const job = jobs.get(payload.runId);
  if (!job || sender.tab?.id !== job.bookingTabId || !["checkout_navigating", "final_review"].includes(job.stage)) return;
  const checkout = payload.checkout;
  const expectedState = job.stage === "final_review" ? "final_review" : "guest_details";
  job.outcomeEvidence = checkout?.evidence ? {
    ...checkout.evidence,
    observedAt: new Date().toISOString(),
  } : null;
  await persistJobs();
  if (!checkout?.recognized || checkout.state !== expectedState) {
    const reasons = checkout?.reasons?.join("; ") || "The guest-details state was not recognized.";
    await finishUnknown(job, `Guest checkout failed verification at ${expectedState}: ${reasons}`);
    return;
  }
  if (expectedState === "final_review") {
    job.stage = "armed";
    job.proof = [
      ...(job.proof || []),
      `Purpose-bound disclosure receipt: ${job.disclosureReceipt?.receipt_digest || "unavailable"}`,
      `Final reservation control recognized but not pressed: ${checkout.finalControlLabel}`,
      "Synthetic placeholder claims forbid confirmation",
      "No payment instrument entered; no reservation submitted; no charge made",
    ];
    await emit(job, makeEvent(job, "verify", "Reservation flow armed safely", "The final Booking.com control is recognized after the exact placeholder disclosure. It was not pressed, and placeholder claims make confirmation structurally forbidden.", "pass"), { selected: job.preparedSelected });
    job.receipt = runReceipt(job, "prepared_live", "The Booking.com flow is armed at the final reservation boundary. The final control was recognized and not pressed; synthetic placeholder claims prohibit confirmation.", job.preparedSelected);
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
    `Booking.com guest-details URL: ${checkout.url}`,
    `Exact all-in amount still visible: INR ${job.selectedRate.totalPrice}`,
    "Required guest fields recognized but left empty",
    `Non-final continuation control recognized but not pressed: ${checkout.continuationControlLabel}`,
    "No personal data transmitted; no reservation submitted; no charge made",
  ];
  await emit(job, makeEvent(job, "verify", "Guest-details boundary verified", "The exact property, amount, free-cancellation/no-prepayment terms, required guest fields, and non-final continuation control are recognized. The agent stopped before disclosure review.", "pass"), { selected: job.preparedSelected });
  job.receipt = runReceipt(job, "prepared_live", "Booking.com guest checkout is recognized and ready for a separately confirmed profile-disclosure step. No guest data, reservation, or payment effect occurred.", job.preparedSelected);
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

async function authorizePlaceholderDisclosure(payload, sender) {
  await jobsReady;
  const job = jobs.get(payload?.runId);
  if (!job || sender.tab?.id !== job.uiTabId || job.stage !== "checkout_ready") throw new Error("The run is not at a recognized guest-details boundary.");
  if (payload?.confirmation !== "release_exact_placeholder_claims_to_booking_guest_details") throw new Error("The exact placeholder disclosure review was not accepted.");
  CapabilityRuntime.requireEnabledAction(BookingCapability, "guest_profile.disclose.v1", { confirmed: true });
  const { brokerUrl, brokerToken } = await brokerConfiguration();
  const effectId = `effect:${job.runId}:guest_profile.disclose.v1`;
  const response = await fetch(`${brokerUrl}/guest-disclosure`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${brokerToken}` },
    body: JSON.stringify({
      runId: job.runId,
      intentId: job.contract.id,
      effectId,
      placeholder: true,
    }),
  });
  if (!response.ok) throw new Error(`The purpose-bound guest broker denied disclosure (${response.status}).`);
  const release = await response.json();
  const fieldNames = Object.keys(release.fields || {}).sort().join(",");
  if (release.placeholder !== true || release.finalSubmissionAllowed !== false || fieldNames !== "countryCode,email,familyName,givenName,phone") {
    throw new Error("The guest broker release did not satisfy the exact placeholder-only disclosure contract.");
  }
  if (release.receipt?.run_id !== job.runId || release.receipt?.intent_id !== job.contract.id || release.receipt?.effect_id !== effectId || release.receipt?.origin !== "https://www.booking.com") {
    throw new Error("The guest broker receipt scope does not match the live effect.");
  }
  const receiptItems = Array.isArray(release.receipt.items) ? release.receipt.items : [];
  const receiptFieldNames = receiptItems.map((item) => item?.field_name).sort().join(",");
  if (release.receipt.placeholder !== true || receiptFieldNames !== fieldNames || receiptItems.some((item) =>
    item?.purpose !== "booking.com/hotel.search_and_book.v1/guest_details"
    || typeof item?.binding_id !== "string" || !item.binding_id
    || typeof item?.reason !== "string" || !item.reason
  )) {
    throw new Error("The guest broker receipt does not prove the exact purpose, bindings, and reasons.");
  }
  job.disclosureReceipt = release.receipt;
  job.uiAcknowledgedAt = null;
  job.stage = "disclosing";
  await emit(job, makeEvent(job, "authorize", "Purpose-bound placeholder disclosure issued", "ProfileVault released only given name, family name, phone, and country; the email broker minted one run-bound alias. The receipt records every field and purpose without storing raw values.", "pass"));
  await persistJobs();
  await chrome.tabs.sendMessage(job.bookingTabId, {
    type: "WINDOW_FILL_GUEST_DETAILS",
    runId: job.runId,
    contract: job.contract,
    selected: job.selected,
    selectedRate: job.selectedRate,
    placeholder: true,
    fields: release.fields,
  });
}

async function handleGuestDetailsFilled(payload, sender) {
  await jobsReady;
  const job = jobs.get(payload.runId);
  if (!job || sender.tab?.id !== job.bookingTabId || job.stage !== "disclosing") return;
  job.disclosureEvidence = payload.evidence;
  job.stage = "final_review";
  await emit(job, makeEvent(job, "execute", "Guest details disclosed once", "The exact placeholder claim set was filled through opaque bindings. The adapter used the recognized non-final continuation and is now waiting to recognize the final review without pressing it.", "pass"));
  await persistJobs();
}

async function handleProviderError(payload, sender) {
  await jobsReady;
  const job = jobs.get(payload.runId);
  if (!job || sender.tab?.id !== job.bookingTabId || ["blocked", "prepared", "checkout_ready", "armed", "unknown", "stopped"].includes(job.stage)) return;
  if (["checkout_navigating", "final_review", "disclosing"].includes(job.stage)) {
    await finishUnknown(job, payload.message || "The hold-capable provider state could not be recognized after dispatch.");
    return;
  }
  await emit(job, makeEvent(job, "stop", "Booking adapter paused", payload.message || "The provider state could not be recognized.", "blocked"));
  await finishBlocked(job, "The live capability encountered an unrecognized provider state and failed closed.");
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
        capability: BookingCapability.key,
        capabilities: capabilityRegistry.describe(),
        liveBoundary: "prepare_only",
        ...(job ? SessionRecoveryCore.snapshot(job) : {}),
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
    authorizePlaceholderDisclosure(message.payload, sender).then(() => sendResponse({ accepted: true })).catch((error) => sendResponse({ accepted: false, error: error.message }));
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
  if (message.type === "WINDOW_BOOKING_PAGE_READY") {
    jobsReady.then(() => {
      const job = Array.from(jobs.values()).find((item) => item.bookingTabId === sender.tab?.id);
      if (job) return commandCurrentPage(job);
    });
    return;
  }
  const handlers = {
    WINDOW_BOOKING_SEARCH_RESULT: handleSearchResult,
    WINDOW_BOOKING_PROPERTY_RESULT: handlePropertyResult,
    WINDOW_BOOKING_RATE_PREPARED: handlePrepared,
    WINDOW_BOOKING_CHECKOUT_RESULT: handleCheckoutResult,
    WINDOW_BOOKING_GUEST_DETAILS_FILLED: handleGuestDetailsFilled,
    WINDOW_BOOKING_ERROR: handleProviderError,
  };
  const handler = handlers[message.type];
  if (handler) {
    handler(message.payload || {}, sender).catch((error) => handleProviderError({ runId: message.payload?.runId, message: error.message }, sender));
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  jobsReady.then(async () => {
    const job = Array.from(jobs.values()).find((item) => item.bookingTabId === tabId && !["blocked", "prepared", "checkout_ready", "armed", "unknown", "stopped"].includes(item.stage));
    if (!job) return;
    if (job.stage === "checkout_navigating") {
      await finishUnknown(job, "The provider tab closed after the hold-capable dispatch checkpoint.");
      return;
    }
    await emit(job, makeEvent(job, "stop", "Provider tab closed", "The live run stopped before the reservation boundary because its Booking.com tab was closed.", "blocked"));
    await finishBlocked(job, "The provider tab was closed with zero consequential effects.");
  });
});
