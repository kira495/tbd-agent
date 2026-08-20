(function installReservationReconciliationCore(globalScope) {
  "use strict";

  const ACTION = "hotel.reservation.reconcile.v1";
  const BOUNDARY = "exact_effect_lookup";
  const METHOD = "booking_reference_lookup";
  const QUERY_TTL_MS = 10 * 60 * 1000;
  const FORBIDDEN_KEYS = new Set(["givenName", "familyName", "email", "phone", "countryCode", "password", "cardNumber"]);

  function clean(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function requireDigest(value, label) {
    if (!/^sha256:[a-f0-9]{64}$/.test(value || "")) throw new Error(`${label} must be a SHA-256 digest.`);
  }

  function rejectRawIdentity(value, path = "input") {
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) throw new Error(`${path}.${key} is forbidden; reconciliation accepts opaque account handles only.`);
      rejectRawIdentity(child, `${path}.${key}`);
    }
  }

  function material(input = {}) {
    rejectRawIdentity(input);
    requireDigest(input.requestDigest, "requestDigest");
    const output = {
      action: ACTION,
      boundary: BOUNDARY,
      method: METHOD,
      logicalEffectId: clean(input.logicalEffectId),
      requestDigest: input.requestDigest,
      provider: clean(input.provider),
      capability: clean(input.capability),
      accountHandle: clean(input.accountHandle),
      propertyId: clean(input.propertyId),
      rateId: clean(input.rateId),
      checkIn: clean(input.checkIn),
      checkOut: clean(input.checkOut),
      currency: clean(input.currency),
      totalPrice: Number(input.totalPrice),
      submittedAt: clean(input.submittedAt),
      nonCommitNotBefore: clean(input.nonCommitNotBefore),
    };
    for (const [field, value] of Object.entries(output)) {
      if (field !== "totalPrice" && !value) throw new Error(`Reconciliation material is missing ${field}.`);
    }
    if (output.provider !== "booking.com" || output.capability !== "hotel.search_and_book.v1") throw new Error("The current reconciler is restricted to the Booking hotel capability.");
    if (!/^account_[a-zA-Z0-9-]{16,64}$/.test(output.accountHandle)) throw new Error("A valid opaque account handle is required.");
    if (!/^20\d{2}-\d{2}-\d{2}$/.test(output.checkIn) || !/^20\d{2}-\d{2}-\d{2}$/.test(output.checkOut)) throw new Error("Exact reservation dates are required.");
    if (output.currency !== "INR" || !Number.isSafeInteger(output.totalPrice) || output.totalPrice <= 0) throw new Error("An exact positive INR total is required.");
    const submitted = Date.parse(output.submittedAt);
    const nonCommit = Date.parse(output.nonCommitNotBefore);
    if (!Number.isFinite(submitted) || !Number.isFinite(nonCommit) || nonCommit <= submitted) throw new Error("A valid post-submission non-commit proof window is required.");
    return output;
  }

  function createQuery(input, queryDigest, now = Date.now()) {
    const bound = material(input);
    requireDigest(queryDigest, "queryDigest");
    return {
      ...bound,
      queryDigest,
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + QUERY_TTL_MS).toISOString(),
    };
  }

  function exactReservation(query, result) {
    return result.logicalEffectId === query.logicalEffectId
      && result.propertyId === query.propertyId
      && result.rateId === query.rateId
      && result.checkIn === query.checkIn
      && result.checkOut === query.checkOut
      && result.currency === query.currency
      && result.totalPrice === query.totalPrice;
  }

  function classify(query, result = {}, now = Date.now()) {
    rejectRawIdentity(result, "result");
    const bound = material(query);
    if (Date.parse(query?.expiresAt || "") <= now) return { status: "ambiguous", reason: "The reconciliation query expired before authoritative proof." };
    if (result.challengeRequired === true) return { status: "needs_principal", reason: "The provider requires a principal-only account challenge before lookup can continue." };
    if (result.authoritative !== true) return { status: "pending", reason: "No authoritative provider result is available yet." };
    if (result.status === "confirmed") {
      if (!clean(result.providerReference) || !exactReservation(bound, result)) return { status: "ambiguous", reason: "Provider confirmation does not match the exact logical effect." };
      requireDigest(result.proofDigest, "proofDigest");
      return { status: "committed", providerReference: clean(result.providerReference), proofDigest: result.proofDigest };
    }
    if (result.status === "multiple" || result.status === "conflicting") return { status: "ambiguous", reason: "Provider lookup returned multiple or conflicting reservations." };
    if (result.status === "not_found") {
      if (now < Date.parse(bound.nonCommitNotBefore)) return { status: "pending", reason: "A not-found result is too early to prove non-commit." };
      const coverageComplete = result.scopeLogicalEffectId === bound.logicalEffectId
        && Date.parse(result.checkedThrough || "") >= Date.parse(bound.nonCommitNotBefore);
      if (!coverageComplete) return { status: "pending", reason: "The not-found lookup does not cover the complete effect window." };
      requireDigest(result.proofDigest, "proofDigest");
      return { status: "non_commit", proofDigest: result.proofDigest };
    }
    return { status: "ambiguous", reason: "The provider returned an unrecognized reservation state." };
  }

  globalScope.WindowReservationReconciliationCore = Object.freeze({
    ACTION, BOUNDARY, METHOD, QUERY_TTL_MS, classify, createQuery, material,
  });
})(typeof self === "undefined" ? globalThis : self);
