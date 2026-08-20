(function installDisclosureCore(globalScope) {
  "use strict";

  const ACTION = "guest_profile.disclose.v1";
  const BOUNDARY = "guest_fields_only";
  const ALLOWED_FIELDS = Object.freeze(["givenName", "familyName", "email", "phone", "countryCode"]);
  const GRANT_TTL_MS = 2 * 60 * 1000;

  function clean(value) {
    return String(value || "").trim();
  }

  function requireDigest(value, label) {
    if (!/^sha256:[a-f0-9]{64}$/.test(value || "")) throw new Error(`${label} must be a SHA-256 digest.`);
  }

  function material(input = {}) {
    requireDigest(input.effectDigest, "effectDigest");
    const fields = Array.from(new Set(input.fields || [])).sort();
    if (!fields.length || fields.some((field) => !ALLOWED_FIELDS.includes(field))) throw new Error("Disclosure fields must be a non-empty subset of the reviewed guest profile.");
    if (clean(input.providerOrigin) !== "https://www.booking.com") throw new Error("Profile disclosure is restricted to the exact Booking.com origin.");
    if (clean(input.purpose) !== "booking.com/hotel.search_and_book.v1") throw new Error("Profile disclosure purpose does not match the Booking hotel capability.");
    if (!/^profile_[a-zA-Z0-9-]{16,64}$/.test(clean(input.profileHandle))) throw new Error("A valid random profile handle is required.");
    return {
      action: ACTION,
      boundary: BOUNDARY,
      effectDigest: input.effectDigest,
      providerOrigin: clean(input.providerOrigin),
      purpose: clean(input.purpose),
      profileHandle: clean(input.profileHandle),
      fields,
    };
  }

  function createGrant(input, grantDigest, now = Date.now()) {
    const bound = material(input);
    requireDigest(grantDigest, "grantDigest");
    return {
      ...bound,
      grantDigest,
      usesRemaining: 1,
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + GRANT_TTL_MS).toISOString(),
      usedAt: null,
    };
  }

  function release(grant, profileRecord, context, now = Date.now()) {
    const bound = material(context);
    if (!grant || grant.action !== ACTION || grant.boundary !== BOUNDARY) throw new Error("The disclosure grant is invalid.");
    if (grant.usedAt || grant.usesRemaining !== 1) throw new Error("The disclosure grant is exhausted.");
    if (Date.parse(grant.expiresAt || "") <= now) throw new Error("The disclosure grant expired.");
    for (const field of ["effectDigest", "providerOrigin", "purpose", "profileHandle"]) {
      if (grant[field] !== bound[field]) throw new Error(`Disclosure ${field} changed after authorization.`);
    }
    if (JSON.stringify(grant.fields) !== JSON.stringify(bound.fields)) throw new Error("Disclosure fields changed after authorization.");
    if (!profileRecord || profileRecord.usesRemaining !== 1 || `profile_${profileRecord.handleId}` !== grant.profileHandle) throw new Error("The session profile is missing, changed, or already consumed.");
    if (profileRecord.purpose !== grant.purpose || profileRecord.allowedOrigin !== grant.providerOrigin) throw new Error("The session profile scope does not match the disclosure grant.");
    const released = Object.fromEntries(grant.fields.map((field) => [field, profileRecord.profile[field]]));
    return {
      released,
      grant: { ...grant, usesRemaining: 0, usedAt: new Date(now).toISOString() },
      profileRecord: { ...profileRecord, usesRemaining: 0 },
    };
  }

  globalScope.WindowDisclosureCore = Object.freeze({ ACTION, ALLOWED_FIELDS, BOUNDARY, GRANT_TTL_MS, createGrant, material, release });
})(typeof self === "undefined" ? globalThis : self);
