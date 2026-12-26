(function installDisclosureCore(globalScope) {
  "use strict";

  function clean(value) {
    return String(value || "").trim();
  }

  function requireDigest(value, label) {
    if (!/^sha256:[a-f0-9]{64}$/.test(value || "")) throw new Error(`${label} must be a SHA-256 digest.`);
  }

  function create(options = {}) {
    const ACTION = clean(options.action);
    const BOUNDARY = clean(options.boundary);
    const ALLOWED_ORIGIN = clean(options.origin);
    const PURPOSE = clean(options.purpose);
    const PROFILE_PURPOSE = clean(options.profilePurpose);
    const ALLOWED_FIELDS = Object.freeze(Array.from(new Set(options.fields || []), clean).filter(Boolean).sort());
    const GRANT_TTL_MS = options.grantTtlMs ?? 2 * 60 * 1000;
    if (!ACTION || !BOUNDARY || !PURPOSE || !PROFILE_PURPOSE) throw new Error("Disclosure action, boundary, and purposes are required.");
    if (!ALLOWED_FIELDS.length) throw new Error("At least one disclosure field is required.");
    try {
      const origin = new URL(ALLOWED_ORIGIN);
      if (origin.protocol !== "https:" || origin.origin !== ALLOWED_ORIGIN) throw new Error();
    } catch {
      throw new Error("An exact HTTPS disclosure origin is required.");
    }
    if (!Number.isSafeInteger(GRANT_TTL_MS) || GRANT_TTL_MS <= 0) throw new Error("A positive disclosure grant lifetime is required.");

    function material(input = {}) {
      requireDigest(input.effectDigest, "effectDigest");
      const fields = Array.from(new Set(input.fields || []), clean).sort();
      if (!fields.length || fields.some((field) => !ALLOWED_FIELDS.includes(field))) throw new Error("Disclosure fields must be a non-empty subset of the reviewed guest profile.");
      if (clean(input.providerOrigin) !== ALLOWED_ORIGIN) throw new Error("Profile disclosure is restricted to the configured exact origin.");
      if (clean(input.purpose) !== PURPOSE) throw new Error("Profile disclosure purpose does not match the configured capability.");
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
      if (profileRecord.purpose !== PROFILE_PURPOSE || profileRecord.allowedOrigin !== grant.providerOrigin) throw new Error("The session profile scope does not match the disclosure grant.");
      const released = Object.fromEntries(grant.fields.map((field) => [field, profileRecord.profile[field]]));
      return {
        released,
        grant: { ...grant, usesRemaining: 0, usedAt: new Date(now).toISOString() },
        profileRecord: { ...profileRecord, usesRemaining: 0 },
      };
    }

    function validateBrokerRelease(release, expected = {}) {
      const placeholder = expected.placeholder === true;
      const fieldNames = Object.keys(release?.fields || {}).sort();
      if (release?.placeholder !== placeholder || release?.finalSubmissionAllowed !== !placeholder || JSON.stringify(fieldNames) !== JSON.stringify(ALLOWED_FIELDS)) {
        throw new Error("The guest broker release did not satisfy the exact reviewed disclosure contract.");
      }
      const receipt = release?.receipt;
      if (receipt?.run_id !== expected.runId || receipt?.intent_id !== expected.intentId || receipt?.effect_id !== expected.effectId || receipt?.origin !== ALLOWED_ORIGIN) {
        throw new Error("The guest broker receipt scope does not match the live effect.");
      }
      const receiptItems = Array.isArray(receipt.items) ? receipt.items : [];
      const receiptFieldNames = receiptItems.map((item) => item?.field_name).sort();
      if (receipt.placeholder !== placeholder || JSON.stringify(receiptFieldNames) !== JSON.stringify(fieldNames) || receiptItems.some((item) =>
        item?.purpose !== PURPOSE
        || typeof item?.binding_id !== "string" || !item.binding_id
        || typeof item?.reason !== "string" || !item.reason
      )) {
        throw new Error("The guest broker receipt does not prove the exact purpose, bindings, and reasons.");
      }
      return release;
    }

    return Object.freeze({
      ACTION,
      ALLOWED_FIELDS,
      ALLOWED_ORIGIN,
      BOUNDARY,
      GRANT_TTL_MS,
      PROFILE_PURPOSE,
      PURPOSE,
      createGrant,
      material,
      release,
      validateBrokerRelease,
    });
  }

  globalScope.WindowDisclosureCore = Object.freeze({ create });
})(typeof self === "undefined" ? globalThis : self);
