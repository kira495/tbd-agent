import { appendFile } from "node:fs/promises";
import { responseSchemaFor } from "./schemas.mjs";
import { sanitizeSnapshot } from "./sanitize.mjs";

const DEFAULT_MODEL = process.env.WINDOW_EXTRACTION_MODEL || "gemini-2.5-flash-lite";
const DEFAULT_LOCATION = process.env.WINDOW_EXTRACTION_LOCATION || "global";

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  return value;
}

function normalizeFacts(raw, schema) {
  const output = {};
  for (const [key, rule] of Object.entries(schema.properties || {})) {
    const value = raw?.[key];
    if (rule.type === "STRING") output[key] = String(value || "").slice(0, rule.maxLength || 1000);
    else if (rule.type === "NUMBER") output[key] = Number.isFinite(Number(value)) ? Number(value) : 0;
    else if (rule.type === "BOOLEAN") output[key] = value === true;
    else if (rule.type === "ARRAY") output[key] = Array.isArray(value) ? value.slice(0, rule.maxItems || 50).map((item) => String(item).slice(0, rule.items?.maxLength || 500)) : [];
  }
  return output;
}

export function compareFacts(deterministicFacts, shadowFacts) {
  const keys = new Set([...Object.keys(deterministicFacts || {}), ...Object.keys(shadowFacts || {})]);
  return Array.from(keys).sort().flatMap((field) => {
    const deterministic = canonical(deterministicFacts?.[field]);
    const shadow = canonical(shadowFacts?.[field]);
    return JSON.stringify(deterministic) === JSON.stringify(shadow) ? [] : [{ field, deterministic, shadow }];
  });
}

async function defaultTokenProvider() {
  const { GoogleAuth } = await import("google-auth-library");
  const client = await new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] }).getClient();
  const token = await client.getAccessToken();
  if (!token.token) throw new Error("Vertex access token is unavailable.");
  return token.token;
}

export function createExtractionClient(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const tokenProvider = options.tokenProvider || defaultTokenProvider;
  const project = options.project || process.env.GOOGLE_CLOUD_PROJECT;
  const location = options.location || DEFAULT_LOCATION;
  const model = options.model || DEFAULT_MODEL;
  const disagreementLog = options.disagreementLog || process.env.WINDOW_EXTRACTION_DISAGREEMENTS || "/tmp/window-extraction-disagreements.jsonl";

  return Object.freeze({
    async shadow({ snapshot, deterministicFacts, vertical, state, runId = null }) {
      const sanitized = sanitizeSnapshot(snapshot);
      const responseSchema = responseSchemaFor(vertical, state);
      try {
        if (!project) throw new Error("GOOGLE_CLOUD_PROJECT is unavailable.");
        const token = await tokenProvider();
        const endpoint = `https://aiplatform.googleapis.com/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
        const response = await fetchImpl(endpoint, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: `Extract advisory ${vertical}/${state} facts from this sanitized snapshot.\n${JSON.stringify(sanitized)}` }] }],
            generationConfig: { temperature: 0, maxOutputTokens: 1800, responseMimeType: "application/json", responseSchema },
          }),
        });
        if (!response.ok) throw new Error(`Vertex extraction failed (${response.status}).`);
        const body = await response.json();
        const encoded = body?.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("");
        if (!encoded) throw new Error("Vertex extraction returned no JSON.");
        const parsed = JSON.parse(encoded);
        const facts = normalizeFacts(parsed.facts, responseSchema.properties.facts);
        const disagreements = compareFacts(deterministicFacts, facts);
        if (disagreements.length && disagreementLog) {
          await appendFile(disagreementLog, `${JSON.stringify({ recordedAt: new Date().toISOString(), runId, vertical, state, model, disagreements })}\n`, "utf8");
        }
        return { status: "shadow", model, facts, disagreements };
      } catch (error) {
        return { status: "fallback", model, facts: structuredClone(deterministicFacts || {}), disagreements: [], error: error instanceof Error ? error.message : String(error) };
      }
    },
  });
}
