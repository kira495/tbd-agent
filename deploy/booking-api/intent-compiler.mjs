import { clean } from "./lib.mjs";

const MODEL = clean(process.env.WINDOW_INTENT_MODEL || "gemini-2.5-flash-lite", 120);
const LOCATION = clean(process.env.WINDOW_INTENT_LOCATION || "global", 80);

const responseSchema = {
  type: "OBJECT",
  required: [
    "kind", "destination", "area", "checkIn", "checkOut", "adults", "rooms",
    "currency", "maxNightly", "minStars", "minRating", "breakfast",
    "freeCancellation", "payAtProperty", "authorityRequested", "preferences",
    "unhandled", "assumptions", "service", "eventUrl", "requestedStart",
    "durationMinutes", "timezone", "maxTotal", "freeOnly", "meetingType",
  ],
  properties: {
    kind: { type: "STRING", enum: ["hotel", "appointment", "unsupported"] },
    destination: { type: "STRING" },
    area: { type: "STRING" },
    checkIn: { type: "STRING" },
    checkOut: { type: "STRING" },
    adults: { type: "INTEGER" },
    rooms: { type: "INTEGER" },
    currency: { type: "STRING", enum: ["INR", "USD", "UNSPECIFIED"] },
    maxNightly: { type: "INTEGER" },
    minStars: { type: "INTEGER" },
    minRating: { type: "NUMBER" },
    breakfast: { type: "STRING", enum: ["required", "preferred", "unspecified"] },
    freeCancellation: { type: "STRING", enum: ["required", "preferred", "unspecified"] },
    payAtProperty: { type: "STRING", enum: ["required", "preferred", "unspecified"] },
    authorityRequested: { type: "BOOLEAN" },
    preferences: { type: "ARRAY", items: { type: "STRING" } },
    unhandled: { type: "ARRAY", items: { type: "STRING" } },
    assumptions: { type: "ARRAY", items: { type: "STRING" } },
    service: { type: "STRING" },
    eventUrl: { type: "STRING" },
    requestedStart: { type: "STRING" },
    durationMinutes: { type: "INTEGER" },
    timezone: { type: "STRING" },
    maxTotal: { type: "INTEGER" },
    freeOnly: { type: "BOOLEAN" },
    meetingType: { type: "STRING", enum: ["video", "UNSPECIFIED"] },
  },
};

async function accessToken() {
  const response = await fetch("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token", {
    headers: { "metadata-flavor": "Google" },
  });
  if (!response.ok) throw new Error("The intent interpreter identity is unavailable.");
  const token = clean((await response.json()).access_token, 4096);
  if (!token) throw new Error("The intent interpreter identity is empty.");
  return token;
}

function safeArray(value, maximum = 12) {
  return Array.isArray(value) ? value.map((item) => clean(item, 240)).filter(Boolean).slice(0, maximum) : [];
}

function safeInteger(value, minimum, maximum) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= minimum && number <= maximum ? number : 0;
}

function safeNumber(value, minimum, maximum) {
  const number = Number(value);
  return Number.isFinite(number) && number >= minimum && number <= maximum ? number : 0;
}

function safeCalendlyEventUrl(value) {
  try {
    const url = new URL(clean(value, 1000));
    const allowedHost = url.hostname === "calendly.com" || url.hostname.endsWith(".calendly.com");
    if (url.protocol !== "https:" || !allowedHost || url.username || url.password || url.pathname.split("/").filter(Boolean).length < 2) return "";
    url.hash = "";
    return url.href;
  } catch {
    return "";
  }
}

export function normalizeInterpretation(raw, originalIntent = "") {
  const input = raw?.fields && typeof raw.fields === "object" ? raw.fields : raw;
  const policy = (value) => ["required", "preferred", "unspecified"].includes(value) ? value : "unspecified";
  const sourceKind = ["hotel", "appointment", "lodging", "scheduling", "unsupported"].includes(raw?.kind) ? raw.kind : "unsupported";
  const kind = sourceKind === "hotel" ? "lodging" : sourceKind === "appointment" ? "scheduling" : sourceKind;
  const currency = ["INR", "USD", "UNSPECIFIED"].includes(input?.currency) ? input.currency : "UNSPECIFIED";
  const source = clean(originalIntent, 4000);
  let area = clean(input?.area, 160);
  const preferences = safeArray(input?.preferences);
  const assumptions = safeArray(input?.assumptions, 8);
  if (/^(?:nice|good|great|safe|central|quiet)(?:\s+(?:locality|location|area|neighborhood))?$/i.test(area)) {
    if (!preferences.some((value) => value.toLowerCase() === area.toLowerCase())) preferences.push(area);
    area = "";
  }
  let payAtProperty = policy(input?.payAtProperty);
  if (/\b(?:no\s+(?:advance\s+)?(?:pre[- ]?payment|payment)|pay\s+at\s+(?:the\s+)?property)\b.{0,30}\b(?:ideally|preferably|if\s+possible)\b/i.test(source)) {
    payAtProperty = "preferred";
  }
  const rooms = safeInteger(input?.rooms, 1, 3);
  if (kind === "lodging" && rooms === 1 && !/\b(?:one|1)\s+rooms?\b|\brooms?\s*[:=]?\s*(?:one|1)\b/i.test(source)) {
    const assumption = "Defaulted rooms to 1 because the guest count was stated and rooms were omitted.";
    if (!assumptions.some((value) => /defaulted rooms to 1/i.test(value))) assumptions.push(assumption);
  }
  return {
    kind,
    fields: {
      destination: clean(input?.destination, 160),
      area,
      checkIn: /^20\d{2}-\d{2}-\d{2}$/.test(input?.checkIn ?? "") ? input.checkIn : "",
      checkOut: /^20\d{2}-\d{2}-\d{2}$/.test(input?.checkOut ?? "") ? input.checkOut : "",
      adults: safeInteger(input?.adults, 1, 16),
      rooms,
      currency,
      maxNightly: safeInteger(input?.maxNightly, 1, 100_000_000),
      minStars: safeInteger(input?.minStars, 0, 5),
      minRating: safeNumber(input?.minRating, 0, 10),
      breakfast: policy(input?.breakfast),
      freeCancellation: policy(input?.freeCancellation),
      payAtProperty,
      authorityRequested: input?.authorityRequested === true,
      preferences,
      unhandled: safeArray(input?.unhandled),
      assumptions,
      service: clean(input?.service, 160),
      eventUrl: safeCalendlyEventUrl(input?.eventUrl),
      requestedStart: Number.isFinite(Date.parse(input?.requestedStart || "")) ? new Date(input.requestedStart).toISOString() : "",
      durationMinutes: safeInteger(input?.durationMinutes, 5, 480),
      timezone: clean(input?.timezone, 80),
      maxTotal: safeInteger(input?.maxTotal, 0, 100_000_000),
      freeOnly: input?.freeOnly === true,
      meetingType: input?.meetingType === "video" ? "video" : "UNSPECIFIED",
    },
    interpreter: { provider: "vertex-ai", model: MODEL },
  };
}

export async function interpretIntent(originalIntent) {
  const text = clean(originalIntent, 4000);
  if (!text) {
    const error = new Error("An intent is required.");
    error.status = 400;
    throw error;
  }
  const token = await accessToken();
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
  const prompt = [
    "You are the intent interpretation layer for a safety-critical website operator.",
    `Today is ${today} in Asia/Kolkata.`,
    "Extract only what the user said. Resolve a month/day without a year to the next future occurrence.",
    "Understand abbreviations, misspellings, number words, country names, and natural date ranges.",
    "For hotels, default rooms to 1 only when adults are stated and rooms are omitted; record that assumption.",
    "For appointments, extract service, exact public eventUrl, ISO requestedStart, durationMinutes, timezone, maxTotal, freeOnly, and meetingType.",
    "Set freeOnly true only when the user explicitly requires a free event. Preserve only an explicit Calendly event URL; otherwise use an empty string.",
    "Map $ or dollars to USD and ₹, INR, rupees, or Rs to INR. Never convert currencies.",
    "required means the user stated a hard condition. preferred means it was softened by ideally, preferably, if possible, or similar wording.",
    "A soft marker can appear before or after its clause: 'no prepayment ideally' is preferred, not required.",
    "A direct request such as free cancellation or no prepayment is required unless explicitly softened.",
    "area is only a named district, neighborhood, or landmark. Put qualitative wishes such as nice locality, central, safe, or quiet in preferences.",
    "authorityRequested is true only for an explicit action verb such as book, reserve, schedule, complete, or execute.",
    "Put meaningful soft wishes in preferences. Put meaningful clauses that map nowhere else in unhandled.",
    "Do not infer guest count, dates, money, quality, or authority. Empty strings and zero mean missing.",
    `User intent: ${JSON.stringify(text)}`,
  ].join("\n");
  const endpoint = `https://aiplatform.googleapis.com/v1/projects/${encodeURIComponent(process.env.GOOGLE_CLOUD_PROJECT)}/locations/${encodeURIComponent(LOCATION)}/publishers/google/models/${encodeURIComponent(MODEL)}:generateContent`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: 1200,
        responseMimeType: "application/json",
        responseSchema,
      },
    }),
  });
  if (!response.ok) {
    const detail = clean(await response.text(), 800);
    throw new Error(`The intent interpreter failed (${response.status}). ${detail}`);
  }
  const body = await response.json();
  const json = body?.candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join("");
  if (!json) throw new Error("The intent interpreter returned no structured result.");
  return normalizeInterpretation(JSON.parse(json), text);
}
