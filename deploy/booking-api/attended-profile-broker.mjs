import { createHash, randomUUID } from "node:crypto";

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

function digest(value) {
  return `sha256:${createHash("sha256").update(stableJson(value)).digest("hex")}`;
}

function exactScope(input) {
  const fields = Array.from(input?.fields || [], (field) => String(field || "").trim());
  if (!fields.length || new Set(fields).size !== fields.length || fields.some((field) => !/^[a-zA-Z][a-zA-Z0-9]*$/.test(field))) {
    throw new Error("The attended profile broker requires one exact unique field set.");
  }
  const origin = new URL(String(input?.origin || ""));
  if (origin.protocol !== "https:" || origin.href !== origin.origin + "/") throw new Error("The attended profile broker requires one exact HTTPS origin.");
  const purpose = String(input?.purpose || "").trim();
  const action = String(input?.action || "").trim();
  if (!purpose || !action) throw new Error("The attended profile broker requires one exact purpose and action.");
  return { fields, origin: origin.origin, purpose, action };
}

function same(left, right) {
  return stableJson(left) === stableJson(right);
}

export function createAttendedProfileBroker(profile, configuration = {}) {
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) throw new Error("An attended profile object is required.");
  const ttlMs = Number(configuration.ttlMs || 5 * 60 * 1000);
  if (!Number.isInteger(ttlMs) || ttlMs < 10_000 || ttlMs > 15 * 60 * 1000) throw new Error("A bounded attended profile TTL is required.");
  const issuedAtMs = Number(configuration.now || Date.now());
  const profileHandle = `profile:${randomUUID()}`;
  const salt = randomUUID();
  let reviewed = null;
  let used = false;

  function review(input) {
    const scope = exactScope(input);
    if (reviewed && !same(reviewed.scope, scope)) throw new Error("The attended profile scope cannot change after review.");
    const values = {};
    for (const field of scope.fields) {
      const value = String(profile[field] || "").trim();
      if (!value || value.length > 320) throw new Error(`The attended profile is missing ${field}.`);
      values[field] = value;
    }
    if (!reviewed) {
      reviewed = {
        scope,
        values,
        bindingDigest: digest({ salt, scope, values }),
        issuedAt: new Date(issuedAtMs).toISOString(),
        expiresAt: new Date(issuedAtMs + ttlMs).toISOString(),
      };
    }
    return structuredClone({
      profileHandle,
      ...reviewed.scope,
      bindingDigest: reviewed.bindingDigest,
      issuedAt: reviewed.issuedAt,
      expiresAt: reviewed.expiresAt,
    });
  }

  function release(input, now = Date.now()) {
    if (!reviewed) throw new Error("The attended profile was not reviewed.");
    if (used) throw new Error("The attended profile release was already used.");
    if (Date.parse(reviewed.expiresAt) <= now) throw new Error("The attended profile release expired.");
    const scope = exactScope(input);
    if (!same(scope, reviewed.scope) || input?.profileHandle !== profileHandle || input?.bindingDigest !== reviewed.bindingDigest) {
      throw new Error("The attended profile release scope changed.");
    }
    if (!/^sha256:[a-f0-9]{64}$/.test(input?.authorizationDigest || "")) throw new Error("An exact disclosure authorization digest is required.");
    used = true;
    const releasedAt = new Date(now).toISOString();
    return structuredClone({
      values: reviewed.values,
      receipt: {
        profileHandle,
        fields: reviewed.scope.fields,
        origin: reviewed.scope.origin,
        purpose: reviewed.scope.purpose,
        action: reviewed.scope.action,
        bindingDigest: reviewed.bindingDigest,
        authorizationDigest: input.authorizationDigest,
        releasedAt,
        useCount: 1,
      },
    });
  }

  return Object.freeze({ review, release });
}
