import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";

const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const PHONE = /(?<!\w)\+?\d(?:[\s().-]*\d){7,14}(?!\w)/g;

function cleanSegment(value) {
  return String(value || "unknown").toLowerCase().replace(/[^a-z0-9_.-]+/g, "_").slice(0, 120) || "unknown";
}

function redact(value, limit = 50000) {
  return String(value || "").slice(0, limit).replace(EMAIL, "[redacted-email]").replace(PHONE, "[redacted-phone]");
}

function sanitizeValue(value, key = "", depth = 0) {
  if (depth > 7) return null;
  if (["value", "values", "inputvalue", "inputvalues", "formvalues"].includes(key.toLowerCase())) return undefined;
  if (typeof value === "string") return redact(value);
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => sanitizeValue(item, key, depth + 1)).filter((item) => item !== undefined);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).slice(0, 100)
      .map(([childKey, item]) => [childKey.slice(0, 300), sanitizeValue(item, childKey, depth + 1)])
      .filter(([, item]) => item !== undefined));
  }
  return undefined;
}

export function sanitizeFixtureRecord(record) {
  const snapshot = record?.snapshotEnvelope;
  if (!snapshot || snapshot.schemaVersion !== "1.0" || !["search", "property", "checkout", "reservation_result"].includes(snapshot.kind)) {
    throw new Error("Fixture recording requires a canonical snapshot envelope.");
  }
  return {
    fixtureVersion: "1.0",
    recordedAt: new Date().toISOString(),
    provider: cleanSegment(record.provider),
    capability: cleanSegment(record.capability),
    runId: cleanSegment(record.runId),
    stage: cleanSegment(record.stage),
    snapshotEnvelope: sanitizeValue(snapshot),
    parseResult: sanitizeValue(record.parseResult || {}),
  };
}

async function metadataToken(fetchImpl) {
  const response = await fetchImpl("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token", {
    headers: { "metadata-flavor": "Google" },
  });
  if (!response.ok) throw new Error("Fixture recorder identity is unavailable.");
  const token = String((await response.json()).access_token || "");
  if (!token) throw new Error("Fixture recorder identity token is empty.");
  return token;
}

export function createFixtureRecorder({
  enabled = false,
  localDirectory = "",
  bucket = "",
  fetchImpl = fetch,
  tokenProvider = () => metadataToken(fetchImpl),
} = {}) {
  let sequence = 0;
  return Object.freeze({
    enabled: Boolean(enabled),
    async record(input) {
      if (!enabled) return null;
      const record = sanitizeFixtureRecord(input);
      const encoded = `${JSON.stringify(record)}\n`;
      const objectName = [record.provider, record.capability, record.runId, `${String(sequence++).padStart(4, "0")}-${record.stage}.json`].join("/");
      const writes = [];
      if (localDirectory) {
        const directory = path.resolve(localDirectory);
        await mkdir(directory, { recursive: true });
        writes.push(appendFile(path.join(directory, `${record.runId}.jsonl`), encoded, { encoding: "utf8", mode: 0o600 }));
      }
      if (bucket) {
        writes.push((async () => {
          const token = await tokenProvider();
          const response = await fetchImpl(`https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=media&name=${encodeURIComponent(objectName)}`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: encoded,
          });
          if (!response.ok) throw new Error(`Fixture GCS mirror failed (${response.status}).`);
        })());
      }
      await Promise.all(writes);
      return record;
    },
  });
}

export function createFixtureRecorderFromEnvironment() {
  const enabled = process.env.WINDOW_FIXTURE_RECORDING === "1";
  const bucket = String(process.env.WINDOW_FIXTURE_BUCKET || "").trim();
  const localDirectory = String(process.env.WINDOW_FIXTURE_DIR || (enabled && !bucket ? "/tmp/window-fixtures" : "")).trim();
  return createFixtureRecorder({ enabled, bucket, localDirectory });
}
