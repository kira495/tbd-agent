(function installAuthorizationCore(globalScope) {
  "use strict";

  function clean(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function create(options = {}) {
    const ACTION = clean(options.action);
    const BOUNDARY = clean(options.boundary);
    const CURRENCIES = Object.freeze(Array.from(new Set(options.currencies || []), clean).filter(Boolean));
    const CHALLENGE_TTL_MS = options.challengeTtlMs ?? 5 * 60 * 1000;
    if (!ACTION || !BOUNDARY) throw new Error("An action and boundary are required.");
    if (!CURRENCIES.length) throw new Error("At least one allowed currency is required.");
    if (!Number.isSafeInteger(CHALLENGE_TTL_MS) || CHALLENGE_TTL_MS <= 0) throw new Error("A positive challenge lifetime is required.");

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
      if (!CURRENCIES.includes(output.currency)) throw new Error(`The capability requires one of these currencies: ${CURRENCIES.join(", ")}.`);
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

    return Object.freeze({ ACTION, BOUNDARY, CHALLENGE_TTL_MS, CURRENCIES, createChallenge, material, validateResponse });
  }

  globalScope.WindowAuthorizationCore = Object.freeze({ create });
})(typeof self === "undefined" ? globalThis : self);
