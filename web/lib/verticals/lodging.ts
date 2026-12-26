import { LODGING_CAPABILITY_ID, LODGING_PROVIDER_ID } from "./provider-artifacts";
import {
  ConsumptionTracker, accountForResiduals, dateRange, explicitDomain, formatDate, formatMoney, hash, location, moneyValue,
} from "./intent-compilation";
import type {
  BaseCandidate, BaseStandingIntentContract, CandidateDisplay, IntentPreference, InterpretationSchema,
  PreferenceResult, PreferenceStatus, PreferenceTaxonomyEntry, SupportedCurrency,
} from "./types";

export type LodgingPolicy = "required" | "preferred" | "unspecified";
export type LodgingCurrency = "INR" | "USD" | "UNSPECIFIED";

export interface LodgingInterpretationFields extends Record<string, unknown> {
  destination: string;
  area: string;
  checkIn: string;
  checkOut: string;
  adults: number;
  rooms: number;
  currency: LodgingCurrency;
  maxNightly: number;
  minStars: number;
  minRating: number;
  breakfast: LodgingPolicy;
  freeCancellation: LodgingPolicy;
  payAtProperty: LodgingPolicy;
  authorityRequested: boolean;
  preferences: string[];
  unhandled: string[];
  assumptions: string[];
}

const policies = new Set<LodgingPolicy>(["required", "preferred", "unspecified"]);
const currencies = new Set<LodgingCurrency>(["INR", "USD", "UNSPECIFIED"]);
const array = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const number = (value: unknown) => Number.isFinite(Number(value)) ? Number(value) : 0;

export const lodgingInterpretationSchema: InterpretationSchema<LodgingInterpretationFields> = Object.freeze({
  kind: "lodging",
  parse(input: unknown) {
    const fields = input && typeof input === "object" ? input as Record<string, unknown> : {};
    const policy = (value: unknown): LodgingPolicy => policies.has(value as LodgingPolicy) ? value as LodgingPolicy : "unspecified";
    const currency = currencies.has(fields.currency as LodgingCurrency) ? fields.currency as LodgingCurrency : "UNSPECIFIED";
    return {
      destination: String(fields.destination || "").trim(), area: String(fields.area || "").trim(),
      checkIn: String(fields.checkIn || ""), checkOut: String(fields.checkOut || ""),
      adults: number(fields.adults), rooms: number(fields.rooms), currency,
      maxNightly: number(fields.maxNightly), minStars: number(fields.minStars), minRating: number(fields.minRating),
      breakfast: policy(fields.breakfast), freeCancellation: policy(fields.freeCancellation), payAtProperty: policy(fields.payAtProperty),
      authorityRequested: fields.authorityRequested === true,
      preferences: array(fields.preferences), unhandled: array(fields.unhandled), assumptions: array(fields.assumptions),
    };
  },
});

export interface HotelStandingIntentContract extends BaseStandingIntentContract {
  kind: "hotel";
  destination: string;
  area: string | null;
  checkIn: string;
  checkOut: string;
  nights: number;
  adults: number;
  rooms: number;
  currency: SupportedCurrency;
  maxNightly: number;
  maxTotal: number;
  minStars: number;
  minRating: number;
  requireBreakfast: boolean;
  requireFreeCancellation: boolean;
  requirePayAtProperty: boolean;
}

export interface HotelCandidate extends BaseCandidate {
  kind?: "hotel";
  amenities?: string[];
  area: string;
  stars: number;
  rating: number;
  reviewCount: number;
  nightlyPrice: number;
  totalPrice: number;
  breakfastIncluded: boolean;
  freeCancellation: boolean;
  paymentTiming: "pay_at_property" | "before_arrival" | "unknown";
  room: string;
  sourceUrl?: string | null;
  priceComplete?: boolean;
  observedPriceText?: string;
  memberPriceRequired?: boolean;
}

type UnevaluatedHotel = Omit<HotelCandidate, "eligible" | "rejectionReasons" | "score">;

function amenityCheck(amenity: string) {
  return (candidate: UnevaluatedHotel) => candidate.amenities ? candidate.amenities.includes(amenity) : null;
}

export const LODGING_PREFERENCE_TAXONOMY: PreferenceTaxonomyEntry<UnevaluatedHotel>[] = [
  { id: "balcony", aliases: /\bbalcon(?:y|ies)\b/i, check: amenityCheck("balcony") },
  { id: "pool", aliases: /\b(?:swimming\s+)?pool\b/i, check: amenityCheck("pool") },
  { id: "parking", aliases: /\bparking\b/i, check: amenityCheck("parking") },
  { id: "wifi", aliases: /\b(?:wi-?fi|wireless\s+internet)\b/i, check: amenityCheck("wifi") },
  { id: "gym_spa", aliases: /\b(?:gym|fitness|spa)\b/i, check: amenityCheck("gym_spa") },
  { id: "pet_friendly", aliases: /\bpet-?\s?friendly\b|\bpets?\b/i, check: amenityCheck("pet_friendly") },
  { id: "quiet", aliases: /\bquiet(?:\s+(?:room|area|street|location))?\b|\bpeaceful\b|\bcalm\b/i, check: amenityCheck("quiet") },
  { id: "view", aliases: /\b(?:sea|ocean|city|mountain)?\s*view\b/i, check: amenityCheck("view") },
  { id: "high_rating", aliases: /\b(?:nice|good|great|excellent)\s+(?:reviews?|ratings?)\b|\bhighly\s+rated\b|\bwell[-\s]reviewed\b/i, check: (candidate) => candidate.rating >= 8.8 },
];

export function isLodgingIntent(originalIntent: string) {
  const domain = explicitDomain(originalIntent);
  return domain ? domain === LODGING_PROVIDER_ID : /\b(hotel|stay|accommodation|room)\b/i.test(originalIntent);
}

export function compileHotelIntent(originalIntent: string): HotelStandingIntentContract {
  const normalized = originalIntent.trim();
  const tracker = new ConsumptionTracker(normalized);
  const dates = dateRange(normalized, tracker);
  const place = location(normalized, tracker);
  const adults = Number(tracker.consume(normalized.match(/(\d+)\s+adults?/i))?.[1] ?? 0);
  const rooms = Number(tracker.consume(normalized.match(/(\d+)\s+rooms?/i))?.[1] ?? 0);
  const maxNightly = moneyValue(normalized, tracker);
  const minStars = Number(tracker.consume(normalized.match(/(\d)(?:\s*-?star|\s+star)/i))?.[1] ?? 0);
  const minRating = Number(tracker.consume(normalized.match(/(?:rating|review score|rated)\s+(?:above|over|at least)?\s*(\d+(?:\.\d+)?)/i))?.[1] ?? 0);
  const requireBreakfast = Boolean(tracker.consume(normalized.match(/breakfast(?:\s+included)?/i)));
  const requireFreeCancellation = Boolean(tracker.consume(normalized.match(/free cancellation|refundable/i)));
  const noPrepayment = tracker.consume(normalized.match(/no (?:advance payment|prepayment)/i));
  const payAtProperty = tracker.consume(normalized.match(/pay at (?:the )?property/i));
  const requirePayAtProperty = Boolean(noPrepayment || payAtProperty);
  const errors: string[] = [];
  if (!place.destination) errors.push("Name a destination.");
  if (!dates) errors.push("Give a supported date range, for example ‘October 12 to 15, 2026’.");
  if (!adults) errors.push("State the number of adults.");
  if (!rooms) errors.push("State the number of rooms.");
  if (!maxNightly) errors.push("Set a nightly price ceiling.");
  if (!requireFreeCancellation) errors.push("Require free cancellation for this live-safe hotel capability.");
  if (!requirePayAtProperty) errors.push("Require no prepayment or pay at the property.");
  if (!/(?:₹|\bINR\b)/i.test(normalized)) errors.push("State the budget currency (₹ or INR for this adapter).");
  if (!/\b(book|reserve|complete|execute)\b/i.test(normalized)) errors.push("Explicitly authorize the agent to book or complete the reservation.");
  const { preferences, unhandled } = accountForResiduals(tracker, LODGING_PREFERENCE_TAXONOMY);
  const material = JSON.stringify({ normalized, dates, place, adults, rooms, maxNightly, minStars, minRating, requireFreeCancellation, requirePayAtProperty, preferences, unhandled });
  const nights = dates?.nights ?? 0;
  const maxTotal = (maxNightly ?? 0) * nights * rooms;
  return {
    id: `int_${hash(material + ":intent")}`, kind: "hotel", provider: LODGING_PROVIDER_ID, capability: LODGING_CAPABILITY_ID,
    destination: place.destination ?? "Destination required", area: place.area, checkIn: dates?.checkIn ?? "", checkOut: dates?.checkOut ?? "",
    nights, adults, rooms, currency: "INR", maxNightly: maxNightly ?? 0, maxTotal, minStars, minRating,
    requireBreakfast, requireFreeCancellation, requirePayAtProperty, authority: "complete_best_match", stopAfterSuccess: true,
    originalIntent: normalized, digest: `rehearsal-fnv1a32:${hash(material)}`, ready: errors.length === 0,
    validationErrors: errors, preferences, unhandled,
    display: {
      meta: `${nights} nights`, title: `${place.destination ?? "Destination required"}${place.area ? ` · ${place.area}` : ""}`,
      subtitle: `${formatDate(dates?.checkIn ?? "")} — ${formatDate(dates?.checkOut ?? "")} · ${adults} adults · ${rooms} room`,
      constraints: [
        { label: "Nightly ceiling", value: formatMoney(maxNightly ?? 0) }, { label: "Total ceiling", value: formatMoney(maxTotal) },
        { label: "Minimum quality", value: `${minStars} star · ${minRating}+` }, { label: "Must include", value: requireBreakfast ? "Breakfast" : "—" },
        { label: "Cancellation", value: requireFreeCancellation ? "Free" : "Any" },
        { label: "Payment timing", value: requirePayAtProperty ? "Pay at property · no prepayment" : "Required" },
      ], authority: "Complete best match",
    },
  };
}

function preferenceFromText(text: string, index: number): IntentPreference {
  const taxonomy = LODGING_PREFERENCE_TAXONOMY.find((entry) => entry.aliases.test(text));
  return { id: taxonomy?.id ?? `free_text:${hash(`${index}:${text.toLowerCase()}`)}`, text, taxonomyId: taxonomy?.id ?? null };
}

export function compileHotelInterpretation(originalIntent: string, interpretation: LodgingInterpretationFields): HotelStandingIntentContract {
  const normalized = originalIntent.trim();
  const currency = interpretation.currency === "USD" ? "USD" : "INR";
  const start = Date.parse(`${interpretation.checkIn}T00:00:00Z`);
  const end = Date.parse(`${interpretation.checkOut}T00:00:00Z`);
  const nights = Number.isFinite(start) && Number.isFinite(end) && end > start ? Math.round((end - start) / 86_400_000) : 0;
  const maxNightly = Number.isSafeInteger(interpretation.maxNightly) ? interpretation.maxNightly : 0;
  const rooms = Number.isSafeInteger(interpretation.rooms) ? interpretation.rooms : 0;
  const maxTotal = maxNightly * nights * rooms;
  const errors: string[] = [];
  if (!interpretation.destination) errors.push("Name a destination.");
  if (!nights || nights > 30) errors.push("Give a valid future date range of 1 to 30 nights.");
  if (!Number.isInteger(interpretation.adults) || interpretation.adults < 1) errors.push("State the number of adults.");
  if (!Number.isInteger(rooms) || rooms < 1) errors.push("State the number of rooms.");
  if (!maxNightly) errors.push("Set a nightly price ceiling.");
  if (interpretation.currency === "UNSPECIFIED") errors.push("State the budget currency (USD/$ or INR/₹).");
  if (interpretation.freeCancellation !== "required") errors.push("Require free cancellation for this live-safe hotel capability.");
  if (interpretation.payAtProperty !== "required") errors.push("Require no prepayment or pay at the property (not only as a preference).");
  if (!interpretation.authorityRequested) errors.push("Explicitly authorize the agent to book or complete the reservation.");
  const soft = [
    ...interpretation.preferences,
    ...(interpretation.breakfast === "preferred" ? ["breakfast included"] : []),
    ...(interpretation.freeCancellation === "preferred" ? ["free cancellation"] : []),
    ...(interpretation.payAtProperty === "preferred" ? ["no prepayment · pay at property"] : []),
  ].map((text) => text.trim()).filter(Boolean);
  const preferences = Array.from(new Set(soft)).map(preferenceFromText);
  const material = JSON.stringify({ normalized, interpretation: { ...interpretation, interpreter: undefined }, preferences });
  return {
    id: `int_${hash(material + ":intent")}`, kind: "hotel", provider: LODGING_PROVIDER_ID, capability: LODGING_CAPABILITY_ID,
    destination: interpretation.destination || "Destination required", area: interpretation.area || null,
    checkIn: interpretation.checkIn, checkOut: interpretation.checkOut, nights, adults: interpretation.adults, rooms, currency,
    maxNightly, maxTotal, minStars: interpretation.minStars, minRating: interpretation.minRating,
    requireBreakfast: interpretation.breakfast === "required", requireFreeCancellation: interpretation.freeCancellation === "required",
    requirePayAtProperty: interpretation.payAtProperty === "required", authority: "complete_best_match", stopAfterSuccess: true,
    originalIntent: normalized, digest: `rehearsal-fnv1a32:${hash(material)}`, ready: errors.length === 0,
    validationErrors: errors, preferences, unhandled: interpretation.unhandled, interpretationAssumptions: interpretation.assumptions,
    display: {
      meta: `${nights} night${nights === 1 ? "" : "s"}`,
      title: `${interpretation.destination || "Destination required"}${interpretation.area ? ` · ${interpretation.area}` : ""}`,
      subtitle: `${formatDate(interpretation.checkIn)} — ${formatDate(interpretation.checkOut)} · ${interpretation.adults} adult${interpretation.adults === 1 ? "" : "s"} · ${rooms} room${rooms === 1 ? "" : "s"}`,
      constraints: [
        { label: "Nightly ceiling", value: formatMoney(maxNightly, currency) }, { label: "Total ceiling", value: formatMoney(maxTotal, currency) },
        { label: "Minimum quality", value: `${interpretation.minStars} star · ${interpretation.minRating}+` },
        { label: "Must include", value: interpretation.breakfast === "required" ? "Breakfast" : "—" },
        { label: "Cancellation", value: interpretation.freeCancellation === "required" ? "Free" : "Any" },
        { label: "Payment timing", value: interpretation.payAtProperty === "required" ? "Pay at property · no prepayment" : "Required" },
      ], authority: "Complete best match",
    },
  };
}

export function evaluateHotel(contract: HotelStandingIntentContract, candidate: UnevaluatedHotel): HotelCandidate {
  const reasons: string[] = [];
  if (candidate.nightlyPrice > contract.maxNightly) reasons.push("nightly price exceeds the hard ceiling");
  if (candidate.totalPrice > contract.maxTotal) reasons.push("all-in total exceeds the hard ceiling");
  if (candidate.stars < contract.minStars) reasons.push("star class is below the minimum");
  if (candidate.rating < contract.minRating) reasons.push("guest rating is below the minimum");
  if (contract.requireBreakfast && !candidate.breakfastIncluded) reasons.push("breakfast is not included");
  if (contract.requireFreeCancellation && !candidate.freeCancellation) reasons.push("free cancellation is unavailable");
  if (contract.requirePayAtProperty && candidate.paymentTiming !== "pay_at_property") reasons.push("no-prepayment pay-at-property rate is unavailable or unproven");
  if (contract.area && !candidate.area.toLowerCase().includes(contract.area.toLowerCase())) reasons.push("outside the requested area");
  const results: PreferenceResult[] = [];
  let bonus = 0;
  for (const preference of contract.preferences) {
    const entry = preference.taxonomyId ? LODGING_PREFERENCE_TAXONOMY.find((item) => item.id === preference.taxonomyId) : undefined;
    const outcome = entry ? entry.check(candidate) : null;
    const status: PreferenceStatus = outcome === null ? "unverifiable" : outcome ? "satisfied" : "unsatisfied";
    if (status === "satisfied") bonus += 8;
    results.push({ id: preference.id, text: preference.text, status });
  }
  const value = Math.max(0, 100 - candidate.nightlyPrice / 250) + candidate.rating * 5 + candidate.stars * 3 + bonus;
  return { ...candidate, kind: "hotel", eligible: reasons.length === 0, rejectionReasons: reasons, score: Math.round(value * 10) / 10, preferenceResults: results };
}

export function lodgingCandidateDisplay(candidate: HotelCandidate): CandidateDisplay {
  return { title: candidate.name, subtitle: `${candidate.stars}★ · ${candidate.rating} · ${candidate.room}`, value: formatMoney(candidate.nightlyPrice), unit: "/ night" };
}
