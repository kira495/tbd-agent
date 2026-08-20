(function installProfileCore(globalScope) {
  "use strict";

  const PURPOSE = "booking.com/hotel.search_and_book.v1";
  const ALLOWED_ORIGIN = "https://www.booking.com";
  const PROFILE_TTL_MS = 4 * 60 * 60 * 1000;

  function clean(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function normalize(input = {}) {
    return {
      givenName: clean(input.givenName),
      familyName: clean(input.familyName),
      email: clean(input.email).toLowerCase(),
      phone: clean(input.phone).replace(/[^+\d]/g, ""),
      countryCode: clean(input.countryCode).toUpperCase(),
    };
  }

  function validate(input) {
    const profile = normalize(input);
    const errors = [];
    if (!profile.givenName || profile.givenName.length > 80) errors.push("A valid given name is required.");
    if (!profile.familyName || profile.familyName.length > 80) errors.push("A valid family name is required.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.email) || profile.email.length > 254) errors.push("A valid email address is required.");
    if (!/^\+?\d{7,15}$/.test(profile.phone)) errors.push("A valid international phone number is required.");
    if (!/^[A-Z]{2}$/.test(profile.countryCode)) errors.push("A two-letter country code is required.");
    return { profile, errors };
  }

  function createRecord(input, now = Date.now(), handleId = "") {
    const { profile, errors } = validate(input);
    if (errors.length) throw new Error(errors.join(" "));
    if (!/^[a-zA-Z0-9-]{16,64}$/.test(handleId)) throw new Error("A random profile handle is required.");
    return {
      version: 1,
      handleId,
      purpose: PURPOSE,
      allowedOrigin: ALLOWED_ORIGIN,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + PROFILE_TTL_MS).toISOString(),
      usesRemaining: 1,
      profile,
    };
  }

  function inspectRecord(record, now = Date.now()) {
    if (!record || record.version !== 1 || !/^[a-zA-Z0-9-]{16,64}$/.test(record.handleId || "") || record.purpose !== PURPOSE || record.allowedOrigin !== ALLOWED_ORIGIN) {
      return { ready: false, reason: "No valid session guest profile is stored." };
    }
    const { errors } = validate(record.profile);
    if (errors.length) return { ready: false, reason: errors.join(" ") };
    const expiry = Date.parse(record.expiresAt || "");
    if (!Number.isFinite(expiry) || expiry <= now) return { ready: false, reason: "The session guest profile expired." };
    if (record.usesRemaining !== 1) return { ready: false, reason: "The session guest profile is no longer available for a new effect." };
    return { ready: true, reason: null, expiresAt: record.expiresAt };
  }

  globalScope.WindowProfileCore = Object.freeze({
    ALLOWED_ORIGIN,
    PROFILE_TTL_MS,
    PURPOSE,
    createRecord,
    inspectRecord,
    normalize,
    validate,
  });
})(typeof self === "undefined" ? globalThis : self);
