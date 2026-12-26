(function installReservationServicingCore(globalScope) {
  "use strict";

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
      if (FORBIDDEN_KEYS.has(key)) throw new Error(`${path}.${key} is forbidden; servicing accepts opaque account handles only.`);
      rejectRawIdentity(child, `${path}.${key}`);
    }
  }

  function create(options = {}) {
    const ACTION = clean(options.action);
    const BOUNDARY = clean(options.boundary);
    const LOOKUP_METHOD = clean(options.lookupMethod);
    const CURRENCIES = Object.freeze(Array.from(new Set(options.currencies || []), clean).filter(Boolean));
    if (!ACTION || !BOUNDARY || !LOOKUP_METHOD) throw new Error("Servicing action, boundary, and lookup method are required.");
    if (!CURRENCIES.length) throw new Error("At least one allowed currency is required.");

    function material(input = {}) {
      rejectRawIdentity(input);
      requireDigest(input.reservationProofDigest, "reservationProofDigest");
      requireDigest(input.termsDigest, "termsDigest");
      const output = {
        action: ACTION,
        boundary: BOUNDARY,
        lookupMethod: LOOKUP_METHOD,
        logicalEffectId: clean(input.logicalEffectId),
        reservationProofDigest: input.reservationProofDigest,
        termsDigest: input.termsDigest,
        providerReference: clean(input.providerReference),
        accountHandle: clean(input.accountHandle),
        propertyId: clean(input.propertyId),
        rateId: clean(input.rateId),
        checkIn: clean(input.checkIn),
        checkOut: clean(input.checkOut),
        currency: clean(input.currency),
        totalPrice: Number(input.totalPrice),
        cancellationCutoff: clean(input.cancellationCutoff),
        maximumCancellationLiability: Number(input.maximumCancellationLiability),
        paymentTiming: clean(input.paymentTiming),
        serviceUntil: clean(input.serviceUntil),
      };
      for (const [field, value] of Object.entries(output)) {
        if (!["totalPrice", "maximumCancellationLiability"].includes(field) && !value) throw new Error(`Servicing material is missing ${field}.`);
      }
      if (!/^account_[a-zA-Z0-9-]{16,64}$/.test(output.accountHandle)) throw new Error("A valid opaque account handle is required.");
      if (!clean(output.providerReference)) throw new Error("A proven provider reservation reference is required.");
      if (!/^20\d{2}-\d{2}-\d{2}$/.test(output.checkIn) || !/^20\d{2}-\d{2}-\d{2}$/.test(output.checkOut)) throw new Error("Exact reservation dates are required.");
      if (!CURRENCIES.includes(output.currency) || !Number.isSafeInteger(output.totalPrice) || output.totalPrice <= 0) throw new Error("An exact positive total in an allowed currency is required.");
      if (!Number.isSafeInteger(output.maximumCancellationLiability) || output.maximumCancellationLiability < 0) throw new Error("Maximum cancellation liability must be explicit and non-negative.");
      if (!["pay_at_property", "before_arrival", "immediate"].includes(output.paymentTiming)) throw new Error("Payment timing is not recognized.");
      const checkout = Date.parse(`${output.checkOut}T00:00:00Z`);
      const cutoff = Date.parse(output.cancellationCutoff);
      const serviceUntil = Date.parse(output.serviceUntil);
      if (!Number.isFinite(cutoff) || !Number.isFinite(serviceUntil) || serviceUntil <= checkout) throw new Error("Servicing coverage must extend beyond checkout.");
      return output;
    }

    function createPlan(input, planDigest, now = Date.now()) {
      const bound = material(input);
      requireDigest(planDigest, "planDigest");
      return { ...bound, planDigest, createdAt: new Date(now).toISOString() };
    }

    function exactReservation(plan, snapshot) {
      return snapshot.providerReference === plan.providerReference
        && snapshot.propertyId === plan.propertyId
        && snapshot.rateId === plan.rateId
        && snapshot.checkIn === plan.checkIn
        && snapshot.checkOut === plan.checkOut
        && snapshot.currency === plan.currency
        && snapshot.totalPrice === plan.totalPrice;
    }

    function classify(plan, snapshot = {}, now = Date.now()) {
      rejectRawIdentity(snapshot, "snapshot");
      const bound = material(plan);
      if (now > Date.parse(bound.serviceUntil)) return { status: "coverage_ended", reason: "The declared servicing window ended." };
      if (snapshot.challengeRequired === true) return { status: "needs_principal", reason: "The provider requires a principal-only account challenge." };
      if (snapshot.authoritative !== true) return { status: "pending", reason: "No authoritative reservation status is available." };
      if (!exactReservation(bound, snapshot)) return { status: "ambiguous", reason: "The servicing result does not match the proven reservation." };
      requireDigest(snapshot.proofDigest, "proofDigest");
      if (snapshot.status === "active") {
        const liability = Number(snapshot.currentCancellationLiability);
        if (!Number.isSafeInteger(liability) || liability < 0 || liability > bound.maximumCancellationLiability) return { status: "ambiguous", reason: "Current cancellation exposure exceeds or cannot be compared with the approved terms." };
        return {
          status: "active",
          proofDigest: snapshot.proofDigest,
          currentCancellationLiability: liability,
          canCancelWithoutPenalty: liability === 0,
          cancellationCutoff: bound.cancellationCutoff,
        };
      }
      if (snapshot.status === "cancelled") {
        const refundAmount = Number(snapshot.refundAmount);
        if (!clean(snapshot.cancellationReference) || !Number.isSafeInteger(refundAmount) || refundAmount < 0 || refundAmount > bound.totalPrice) return { status: "ambiguous", reason: "Cancellation or refund proof is incomplete or inconsistent." };
        if (!["pending", "settled", "not_applicable"].includes(snapshot.refundStatus)) return { status: "ambiguous", reason: "Refund status is not recognized." };
        return { status: "cancelled", proofDigest: snapshot.proofDigest, cancellationReference: clean(snapshot.cancellationReference), refundAmount, refundStatus: snapshot.refundStatus };
      }
      if (snapshot.status === "no_show") {
        const liability = Number(snapshot.liabilityAmount);
        if (!Number.isSafeInteger(liability) || liability < 0 || liability > bound.maximumCancellationLiability) return { status: "ambiguous", reason: "No-show liability exceeds or cannot be compared with the approved terms." };
        return { status: "no_show", proofDigest: snapshot.proofDigest, liabilityAmount: liability };
      }
      return { status: "ambiguous", reason: "The provider returned a changed or unrecognized servicing state." };
    }

    return Object.freeze({ ACTION, BOUNDARY, CURRENCIES, LOOKUP_METHOD, classify, createPlan, material });
  }

  globalScope.WindowReservationServicingCore = Object.freeze({ create });
})(typeof self === "undefined" ? globalThis : self);
