import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";

export const TERMINAL_STATES = new Set(["succeeded", "blocked", "unknown", "stopped", "expired"]);

export function clean(value, maximum = 500) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, maximum);
}

export function sha256(value) {
  return `sha256:${createHash("sha256").update(String(value)).digest("hex")}`;
}

export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function exactBearer(actual, expected) {
  const supplied = Buffer.from(clean(actual, 2048));
  const wanted = Buffer.from(clean(expected, 2048));
  return supplied.length > 0 && supplied.length === wanted.length && timingSafeEqual(supplied, wanted);
}

export function encryptionKey(encoded) {
  const key = Buffer.from(clean(encoded, 1000), "base64");
  if (key.length !== 32) throw new Error("WINDOW_DATA_ENCRYPTION_KEY must decode to exactly 32 bytes.");
  return key;
}

export function encryptJson(value, encodedKey) {
  const key = encryptionKey(encodedKey);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return {
    v: 1,
    alg: "A256GCM",
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

export function decryptJson(record, encodedKey) {
  if (!record || record.v !== 1 || record.alg !== "A256GCM") throw new Error("Encrypted profile envelope is invalid.");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(encodedKey), Buffer.from(record.iv, "base64"));
  decipher.setAuthTag(Buffer.from(record.tag, "base64"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(record.ciphertext, "base64")),
    decipher.final(),
  ]);
  return JSON.parse(plaintext.toString("utf8"));
}

export function validateContract(contract, capabilityPolicy = {}) {
  const errors = [];
  if (!contract || typeof contract !== "object") return ["A compiled hotel contract is required."];
  const provider = clean(capabilityPolicy.provider, 160);
  const capability = clean(capabilityPolicy.capability, 160);
  const currencies = Array.from(new Set(capabilityPolicy.currencies || []), (value) => clean(value, 3)).filter(Boolean);
  const promotionLevel = clean(capabilityPolicy.promotionLevel, 80);
  const maxRooms = Number(capabilityPolicy.maxRooms || 0);
  const maxNights = Number(capabilityPolicy.maxNights || 0);
  if (!provider || !capability || !currencies.length || !["supervised", "bounded_autonomous", "serviced"].includes(promotionLevel)) {
    return ["A supervised manifest-derived live capability policy is required."];
  }
  if (contract.kind !== "hotel" || contract.provider !== provider || contract.capability !== capability) errors.push("The contract does not match the promoted hotel capability.");
  if (contract.ready !== true || (contract.validationErrors ?? []).length) errors.push("The intent contract is not ready.");
  if (!clean(contract.id, 160) || !clean(contract.digest, 240)) errors.push("The intent ID and reviewed digest are required.");
  if (!clean(contract.destination, 160)) errors.push("Destination is required.");
  if (!/^20\d{2}-\d{2}-\d{2}$/.test(contract.checkIn ?? "") || !/^20\d{2}-\d{2}-\d{2}$/.test(contract.checkOut ?? "")) errors.push("Exact check-in and check-out dates are required.");
  const checkIn = Date.parse(`${contract.checkIn}T00:00:00Z`);
  const checkOut = Date.parse(`${contract.checkOut}T00:00:00Z`);
  const derivedNights = Number.isFinite(checkIn) && Number.isFinite(checkOut) ? Math.round((checkOut - checkIn) / 86_400_000) : 0;
  if (!Number.isInteger(contract.nights) || contract.nights < 1 || contract.nights > maxNights) errors.push(`Nights must be between 1 and ${maxNights}.`);
  if (derivedNights !== contract.nights) errors.push("The date range and night count do not match.");
  if (!Number.isInteger(contract.adults) || contract.adults < 1 || contract.adults > 16) errors.push("Adults must be between 1 and 16.");
  if (!Number.isInteger(contract.rooms) || contract.rooms < 1 || contract.rooms > maxRooms) errors.push(`Rooms must be between 1 and ${maxRooms}.`);
  if (!currencies.includes(contract.currency)) errors.push(`The current live capability requires one of: ${currencies.join(", ")}.`);
  if (!Number.isSafeInteger(contract.maxNightly) || contract.maxNightly <= 0) errors.push("A positive nightly ceiling is required.");
  if (!Number.isSafeInteger(contract.maxTotal) || contract.maxTotal <= 0) errors.push("A positive total ceiling is required.");
  if (!Number.isInteger(contract.minStars) || contract.minStars < 0 || contract.minStars > 5) errors.push("Minimum stars must be between 0 and 5.");
  if (!Number.isFinite(contract.minRating) || contract.minRating < 0 || contract.minRating > 10) errors.push("Minimum rating must be between 0 and 10.");
  if (typeof contract.requireBreakfast !== "boolean") errors.push("Breakfast must be an explicit typed constraint.");
  if (contract.requireFreeCancellation !== true) errors.push("Free cancellation must remain a hard constraint.");
  if (contract.requirePayAtProperty !== true) errors.push("No prepayment / pay at property must remain a hard constraint.");
  if (contract.authority !== "complete_best_match") errors.push("The authority grant is unsupported.");
  if (contract.stopAfterSuccess !== true) errors.push("The contract must stop after one verified success.");
  return errors;
}

export function validateProfile(profile) {
  const givenName = clean(profile?.givenName, 80);
  const familyName = clean(profile?.familyName, 80);
  const phone = clean(profile?.phone, 24);
  const countryCode = clean(profile?.countryCode, 2).toUpperCase();
  const errors = [];
  if (!/^[\p{L}][\p{L}\p{M} .'-]{0,79}$/u.test(givenName)) errors.push("Given name is invalid.");
  if (!/^[\p{L}][\p{L}\p{M} .'-]{0,79}$/u.test(familyName)) errors.push("Family name is invalid.");
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) errors.push("Phone must include a valid country calling code.");
  if (!/^[A-Z]{2}$/.test(countryCode)) errors.push("Residence country must be a two-letter code.");
  return { errors, profile: { givenName, familyName, phone, countryCode } };
}

export function newChallenge({ action, boundary, material, profileHandle, ttlMs }) {
  const digest = sha256(stableJson(material));
  const now = Date.now();
  return {
    action,
    boundary,
    digest,
    nonce: randomUUID(),
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
    usedAt: null,
    profileHandle,
    summary: material.summary,
  };
}

export function validateChallenge(challenge, response, { action, boundary, now = Date.now() }) {
  const errors = [];
  if (!challenge || challenge.action !== action || challenge.boundary !== boundary) errors.push("The confirmation challenge is invalid.");
  if (challenge?.usedAt) errors.push("The confirmation challenge was already used.");
  if (Date.parse(challenge?.expiresAt ?? "") <= now) errors.push("The confirmation challenge expired.");
  if (response?.accepted !== true) errors.push("Explicit acceptance is required.");
  if (response?.digest !== challenge?.digest) errors.push("The reviewed terms changed.");
  if (response?.nonce !== challenge?.nonce) errors.push("The confirmation nonce does not match.");
  return errors;
}

export function publicRunDocument(document) {
  if (!document) return null;
  return {
    id: document.id,
    state: document.state,
    run: document.run,
    checkoutChallenge: document.checkoutChallenge ?? null,
    disclosureChallenge: document.disclosureChallenge ?? null,
    reservationChallenge: document.reservationChallenge ?? null,
    cancellationPolicy: document.cancellationPolicy ?? "",
    expiresAt: document.expiresAt?.toDate?.().toISOString?.() ?? document.expiresAt ?? null,
    providerMode: document.providerMode ?? "hosted_browser_beta",
  };
}

export function event(stage, title, detail, tone = "working") {
  return { id: `event_${randomUUID()}`, stage, title, detail, tone };
}

export function initialRun(id, contract) {
  return {
    id,
    contract,
    mode: "live",
    fault: "none",
    candidates: [],
    events: [event("observe", "Hosted session queued", "A private provider session was queued. No provider action has occurred yet.")],
    receipt: {
      runId: id,
      intentId: contract.id,
      status: "blocked",
      provider: contract.provider,
      mode: "live",
      selected: null,
      chargedAmount: 0,
      committedAmount: 0,
      providerReference: null,
      grantDigest: null,
      liveBoundary: null,
      finalSubmissionAllowed: false,
      logicalEffectId: null,
      effectStatus: null,
      dispatchAttempts: 0,
      outcomeEvidence: null,
      proof: [],
      explanation: "The hosted run is starting.",
    },
  };
}

export function safeError(error) {
  const message = clean(error instanceof Error ? error.message : error, 600);
  return message || "The hosted operator stopped unexpectedly.";
}
