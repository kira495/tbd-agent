(function installReservationCore(globalScope) {
  "use strict";

  const ACTION = "hotel.reservation.submit.v1";
  const BOUNDARY = "single_final_submit";
  const CHALLENGE_TTL_MS = 2 * 60 * 1000;

  function clean(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function requireDigest(value, label) {
    if (!/^sha256:[a-f0-9]{64}$/.test(value || "")) throw new Error(`${label} must be a SHA-256 digest.`);
  }

  function material(input = {}) {
    for (const field of ["intentDigest", "checkoutProofDigest", "profileDisclosureDigest", "termsDigest"]) requireDigest(input[field], field);
    const output = {
      action: ACTION,
      boundary: BOUNDARY,
      logicalEffectId: clean(input.logicalEffectId),
      intentDigest: input.intentDigest,
      checkoutProofDigest: input.checkoutProofDigest,
      profileDisclosureDigest: input.profileDisclosureDigest,
      termsDigest: input.termsDigest,
      propertyId: clean(input.propertyId),
      propertyName: clean(input.propertyName),
      rateId: clean(input.rateId),
      roomName: clean(input.roomName),
      checkIn: clean(input.checkIn),
      checkOut: clean(input.checkOut),
      currency: clean(input.currency),
      totalPrice: Number(input.totalPrice),
      cancellationCutoff: clean(input.cancellationCutoff),
      cancellationLiability: Number(input.cancellationLiability),
      paymentTiming: clean(input.paymentTiming),
      reconciliationMethod: clean(input.reconciliationMethod),
      profileHandle: clean(input.profileHandle),
    };
    for (const [field, value] of Object.entries(output)) {
      if (!["totalPrice", "cancellationLiability"].includes(field) && !value) throw new Error(`Final reservation material is missing ${field}.`);
    }
    if (output.currency !== "INR") throw new Error("The current reservation capability requires INR.");
    if (!Number.isSafeInteger(output.totalPrice) || output.totalPrice <= 0) throw new Error("An exact positive all-in total is required.");
    if (!Number.isSafeInteger(output.cancellationLiability) || output.cancellationLiability < 0) throw new Error("Cancellation liability must be an explicit non-negative amount.");
    if (!new Set(["pay_at_property", "before_arrival", "immediate"]).has(output.paymentTiming)) throw new Error("Payment timing is not recognized.");
    if (!/^profile_[a-zA-Z0-9-]{16,64}$/.test(output.profileHandle)) throw new Error("A valid profile handle is required.");
    return output;
  }

  function createChallenge(input, digest, nonce, now = Date.now()) {
    const bound = material(input);
    requireDigest(digest, "confirmationDigest");
    if (!clean(nonce)) throw new Error("A confirmation nonce is required.");
    return {
      digest,
      nonce: clean(nonce),
      action: ACTION,
      boundary: BOUNDARY,
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + CHALLENGE_TTL_MS).toISOString(),
      usedAt: null,
      summary: {
        logicalEffectId: bound.logicalEffectId,
        propertyName: bound.propertyName,
        roomName: bound.roomName,
        checkIn: bound.checkIn,
        checkOut: bound.checkOut,
        currency: bound.currency,
        totalPrice: bound.totalPrice,
        cancellationCutoff: bound.cancellationCutoff,
        cancellationLiability: bound.cancellationLiability,
        paymentTiming: bound.paymentTiming,
      },
      profileHandle: bound.profileHandle,
    };
  }

  function validateResponse(challenge, response, currentDigest, currentProfileHandle, now = Date.now()) {
    const errors = [];
    if (!challenge || challenge.action !== ACTION || challenge.boundary !== BOUNDARY) errors.push("The final reservation challenge is invalid.");
    if (challenge?.usedAt) errors.push("The final reservation challenge was already used.");
    if (Date.parse(challenge?.expiresAt || "") <= now) errors.push("The final reservation challenge expired.");
    if (response?.accepted !== true) errors.push("Explicit final reservation acceptance is required.");
    if (response?.digest !== challenge?.digest || currentDigest !== challenge?.digest) errors.push("Reservation terms changed after review.");
    if (response?.nonce !== challenge?.nonce) errors.push("The final reservation nonce does not match.");
    if (currentProfileHandle !== challenge?.profileHandle) errors.push("The guest profile changed after review.");
    return { valid: errors.length === 0, errors };
  }

  globalScope.WindowReservationCore = Object.freeze({ ACTION, BOUNDARY, CHALLENGE_TTL_MS, createChallenge, material, validateResponse });
})(typeof self === "undefined" ? globalThis : self);
