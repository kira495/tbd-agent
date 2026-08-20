(function installAuthorizationCore(globalScope) {
  "use strict";

  const ACTION = "booking.com/guest_checkout.enter.v1";
  const BOUNDARY = "checkout_navigation_only";
  const CHALLENGE_TTL_MS = 5 * 60 * 1000;

  function clean(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function material(input = {}) {
    const output = {
      action: ACTION,
      boundary: BOUNDARY,
      intentDigest: clean(input.intentDigest),
      propertyId: clean(input.propertyId),
      propertyName: clean(input.propertyName),
      rateId: clean(input.rateId),
      roomName: clean(input.roomName),
      currency: clean(input.currency),
      totalPrice: Number(input.totalPrice),
      checkIn: clean(input.checkIn),
      checkOut: clean(input.checkOut),
      adults: Number(input.adults),
      rooms: Number(input.rooms),
      cancellationPolicy: clean(input.cancellationPolicy),
      profileHandle: clean(input.profileHandle),
    };
    const missing = Object.entries(output).filter(([key, value]) => key !== "totalPrice" && key !== "adults" && key !== "rooms" && !value).map(([key]) => key);
    if (missing.length) throw new Error(`Confirmation material is missing: ${missing.join(", ")}.`);
    if (output.currency !== "INR") throw new Error("The current Booking capability requires INR.");
    if (!Number.isSafeInteger(output.totalPrice) || output.totalPrice <= 0) throw new Error("An exact positive all-in price is required.");
    if (!Number.isSafeInteger(output.adults) || output.adults < 1) throw new Error("A positive adult count is required.");
    if (!Number.isSafeInteger(output.rooms) || output.rooms < 1) throw new Error("A positive room count is required.");
    return output;
  }

  function createChallenge(input, digest, nonce, now = Date.now()) {
    const bound = material(input);
    if (!/^sha256:[a-f0-9]{64}$/.test(digest || "")) throw new Error("A SHA-256 confirmation digest is required.");
    if (!clean(nonce)) throw new Error("A confirmation nonce is required.");
    return {
      action: ACTION,
      boundary: BOUNDARY,
      digest,
      nonce: clean(nonce),
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + CHALLENGE_TTL_MS).toISOString(),
      usedAt: null,
      summary: {
        propertyName: bound.propertyName,
        roomName: bound.roomName,
        currency: bound.currency,
        totalPrice: bound.totalPrice,
        checkIn: bound.checkIn,
        checkOut: bound.checkOut,
        adults: bound.adults,
        rooms: bound.rooms,
        cancellationPolicy: bound.cancellationPolicy,
      },
      profileHandle: bound.profileHandle,
    };
  }

  function validateResponse(challenge, response, currentDigest, currentProfileHandle, now = Date.now()) {
    const errors = [];
    if (!challenge || challenge.action !== ACTION || challenge.boundary !== BOUNDARY) errors.push("The checkout challenge is invalid.");
    if (challenge?.usedAt) errors.push("The checkout challenge was already used.");
    if (Date.parse(challenge?.expiresAt || "") <= now) errors.push("The checkout challenge expired.");
    if (response?.accepted !== true) errors.push("Explicit checkout-navigation acceptance is required.");
    if (response?.digest !== challenge?.digest || currentDigest !== challenge?.digest) errors.push("The selected reservation changed after review.");
    if (response?.nonce !== challenge?.nonce) errors.push("The checkout confirmation nonce does not match.");
    if (currentProfileHandle !== challenge?.profileHandle) errors.push("The session guest profile changed after review.");
    return { valid: errors.length === 0, errors };
  }

  globalScope.WindowAuthorizationCore = Object.freeze({
    ACTION,
    BOUNDARY,
    CHALLENGE_TTL_MS,
    createChallenge,
    material,
    validateResponse,
  });
})(typeof self === "undefined" ? globalThis : self);
