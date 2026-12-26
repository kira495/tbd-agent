const KINDS = new Set(["search", "property", "checkout", "reservation_result"]);
const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const PHONE = /(?<!\w)\+?\d(?:[\s().-]*\d){7,14}(?!\w)/g;
const NAME_LABEL = /\b(?:guest|first|last|full|given|family)\s+name\s*[:=-]\s*[\p{L}][\p{L}' -]{1,80}/giu;
const SENSITIVE_KEY = /^(?:value|values|inputValue|inputValues|profile|guestProfile|rawFields)$/i;

function text(value, maximum) {
  return String(value || "").slice(0, maximum);
}

export function redactText(value, maximum = 50000) {
  return text(value, maximum).replace(EMAIL, "[redacted-email]").replace(PHONE, "[redacted-phone]").replace(NAME_LABEL, "name: [redacted-name]");
}

function scrub(value, depth = 0) {
  if (depth > 8) return null;
  if (typeof value === "string") return redactText(value, 50000);
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => scrub(item, depth + 1));
  if (!value || typeof value !== "object") return value;
  const output = {};
  for (const [key, item] of Object.entries(value).slice(0, 200)) {
    if (SENSITIVE_KEY.test(key)) continue;
    output[key] = scrub(item, depth + 1);
  }
  return output;
}

export function sanitizeSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") throw new Error("A page snapshot envelope is required.");
  if (snapshot.schemaVersion !== "1.0" || !KINDS.has(snapshot.kind)) throw new Error("The page snapshot schema or kind is invalid.");
  if (!Number.isFinite(Date.parse(snapshot.capturedAt || ""))) throw new Error("The page snapshot timestamp is invalid.");
  if (!snapshot.payload || typeof snapshot.payload !== "object" || Array.isArray(snapshot.payload)) throw new Error("The page snapshot payload is invalid.");
  if (snapshot.payload.fields && Object.values(snapshot.payload.fields).some((value) => typeof value !== "boolean")) {
    throw new Error("Snapshot fields may contain presence booleans only.");
  }
  const payload = scrub(snapshot.payload);
  if (typeof payload.bodyText === "string") payload.bodyText = redactText(payload.bodyText, 12000);
  return {
    schemaVersion: "1.0", kind: snapshot.kind, capturedAt: text(snapshot.capturedAt, 40),
    url: text(snapshot.url, 4096), title: redactText(snapshot.title, 500), heading: redactText(snapshot.heading, 1000),
    stateHint: snapshot.stateHint == null ? null : text(snapshot.stateHint, 160), payload,
  };
}
