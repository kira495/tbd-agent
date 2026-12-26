import {
  compileHotelIntent, compileHotelInterpretation, evaluateHotel, isLodgingIntent, lodgingCandidateDisplay,
  lodgingInterpretationSchema, type HotelCandidate, type HotelStandingIntentContract, type LodgingInterpretationFields,
} from "./verticals/lodging";
import {
  LODGING_CAPABILITY_ID,
  LODGING_CAPABILITY_LABEL,
  LODGING_EXAMPLE,
  LODGING_PROVIDER_ID,
  SCHEDULING_CAPABILITY_ID,
  SCHEDULING_CAPABILITY_LABEL,
  SCHEDULING_EXAMPLE,
  SCHEDULING_PROVIDER_ID,
} from "./verticals/provider-artifacts";
import {
  compileAppointmentIntent, compileAppointmentInterpretation, evaluateAppointment, isSchedulingIntent, schedulingCandidateDisplay,
  schedulingInterpretationSchema, type AppointmentCandidate, type AppointmentStandingIntentContract, type SchedulingInterpretationFields,
} from "./verticals/scheduling";
import { explicitDomain, formatDateTime, hash } from "./verticals/intent-compilation";
import {
  promotionAllowsLive, type BaseStandingIntentContract, type CandidateDisplay,
  type InterpretationSchema, type MindIntentInterpretation as GenericMindIntentInterpretation,
  type PromotionLevel,
} from "./verticals/types";

export type RunMode = "rehearsal" | "live";
export type FaultScenario = "none" | "price_drift" | "duplicate_event" | "commit_timeout" | "schema_drift" | "revoked";
export type CapabilityChoice = "auto" | `${string}/${string}`;
export type MindIntentInterpretation = GenericMindIntentInterpretation;
export { promotionAllowsLive };
export type { SupportedCurrency, PreferenceStatus, IntentPreference, PreferenceResult } from "./verticals/types";
export type { HotelCandidate, HotelStandingIntentContract } from "./verticals/lodging";
export type { AppointmentCandidate, AppointmentStandingIntentContract } from "./verticals/scheduling";

export interface UnsupportedStandingIntentContract extends BaseStandingIntentContract {
  kind: "unsupported";
}

export type StandingIntentContract = HotelStandingIntentContract | AppointmentStandingIntentContract | UnsupportedStandingIntentContract;

export type Candidate = HotelCandidate | AppointmentCandidate;
export type { CandidateDisplay } from "./verticals/types";

export interface RunEvent {
  id: string;
  stage: "observe" | "qualify" | "authorize" | "execute" | "reconcile" | "verify" | "stop";
  title: string;
  detail: string;
  tone: "working" | "pass" | "blocked" | "unknown";
}

export interface RunReceipt {
  runId: string;
  intentId: string;
  status: "simulated_success" | "blocked" | "unknown_reconciled" | "prepared_live" | "succeeded_live" | "unknown_live";
  provider: string;
  mode: RunMode;
  selected: Candidate | null;
  chargedAmount: number;
  providerReference: string | null;
  grantDigest: string | null;
  liveBoundary?: string | null;
  finalSubmissionAllowed?: boolean;
  committedAmount?: number;
  logicalEffectId?: string | null;
  effectStatus?: string | null;
  dispatchAttempts?: number;
  shadowExtraction?: { attempts: number; disagreements: number; errors: number };
  outcomeEvidence?: {
    providerPath: string | null;
    state: string | null;
    reasons: string[];
    facts: Record<string, unknown>;
  } | null;
  preferenceSummary?: {
    satisfied: string[];
    unsatisfied: string[];
    unverifiable: string[];
  };
  proof: string[];
  explanation: string;
}

export interface AutonomousRun {
  id: string;
  contract: StandingIntentContract;
  mode: RunMode;
  fault: FaultScenario;
  candidates: Candidate[];
  events: RunEvent[];
  receipt: RunReceipt;
}

export interface ProviderCapabilityAdapter {
  readonly provider: string;
  readonly capability: string;
  observe(contract: StandingIntentContract, fault: FaultScenario): Candidate[];
  execute(contract: StandingIntentContract, candidates: Candidate[], mode: RunMode, fault: FaultScenario): AutonomousRun;
}

export interface CapabilityOption {
  key: `${string}/${string}`;
  provider: string;
  capability: string;
  label: string;
  promotionLevel: PromotionLevel;
  example: string;
}

export interface CapabilityArtifact {
  readonly provider: string;
  readonly capability: string;
  readonly label: string;
  readonly vertical: string;
  readonly promotionLevel: PromotionLevel;
  readonly interpretationSchema: InterpretationSchema;
  compileInterpretation(originalIntent: string, fields: Record<string, unknown>): StandingIntentContract;
  readonly example: string;
  detect(originalIntent: string): boolean;
  compile(originalIntent: string): StandingIntentContract;
  readonly adapter: ProviderCapabilityAdapter;
}

const capabilityArtifacts = new Map<string, CapabilityArtifact>();

function adapterKey(provider: string, capability: string) {
  return `${provider.toLowerCase()}/${capability}` as `${string}/${string}`;
}

function optionFor(artifact: CapabilityArtifact): CapabilityOption {
  return {
    key: adapterKey(artifact.provider, artifact.capability),
    provider: artifact.provider,
    capability: artifact.capability,
    label: artifact.label,
    promotionLevel: artifact.promotionLevel,
    example: artifact.example,
  };
}

export function registerCapabilityArtifact(artifact: CapabilityArtifact) {
  const provider = artifact.provider.toLowerCase();
  const key = adapterKey(provider, artifact.capability);
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(provider)) throw new Error("Capability provider must be an exact lowercase domain.");
  if (!/^[a-z][a-z0-9_.-]+\.v\d+$/.test(artifact.capability)) throw new Error("Capability must be a versioned identifier.");
  if (!artifact.label.trim() || !artifact.example.trim()) throw new Error("Capability label and example are required.");
  if (!artifact.vertical.trim() || artifact.interpretationSchema.kind !== artifact.vertical) throw new Error("Capability vertical and interpretation schema must match.");
  if (artifact.adapter.provider !== provider || artifact.adapter.capability !== artifact.capability) throw new Error(`Adapter identity does not match ${key}.`);
  if (capabilityArtifacts.has(key)) throw new Error(`Duplicate capability artifact ${key}.`);
  capabilityArtifacts.set(key, Object.freeze({ ...artifact, provider }));
}

function compileWithArtifact(artifact: CapabilityArtifact, originalIntent: string) {
  const contract = artifact.compile(originalIntent);
  if (contract.provider !== artifact.provider || contract.capability !== artifact.capability) {
    throw new Error(`Compiler identity does not match ${adapterKey(artifact.provider, artifact.capability)}.`);
  }
  return contract;
}

export function compileInterpretedIntent(
  originalIntent: string,
  interpretation: MindIntentInterpretation,
  preferred: CapabilityChoice = "auto",
): StandingIntentContract {
  const normalized = originalIntent.trim();
  const artifact = preferred === "auto"
    ? Array.from(capabilityArtifacts.values()).find((candidate) => candidate.vertical === interpretation.kind && candidate.detect(normalized))
    : capabilityArtifacts.get(preferred);
  if (!artifact || artifact.vertical !== interpretation.kind) return compileStandingIntent(normalized, preferred);
  const fields = artifact.interpretationSchema.parse(interpretation.fields);
  const contract = artifact.compileInterpretation(normalized, fields);
  if (contract.provider !== artifact.provider || contract.capability !== artifact.capability) {
    throw new Error(`Interpretation compiler identity does not match ${adapterKey(artifact.provider, artifact.capability)}.`);
  }
  return contract;
}

function unsupportedIntent(originalIntent: string): UnsupportedStandingIntentContract {
  const normalized = originalIntent.trim();
  const domain = explicitDomain(normalized);
  const provider = domain ?? "unresolved website";
  const material = JSON.stringify({ normalized, provider, capability: "unresolved" });
  return {
    id: `int_${hash(material + ":intent")}`,
    kind: "unsupported",
    provider,
    capability: "unresolved",
    authority: "complete_best_match",
    stopAfterSuccess: true,
    originalIntent: normalized,
    digest: `rehearsal-fnv1a32:${hash(material)}`,
    ready: false,
    validationErrors: [`${provider} has no verified capability adapter for this intent. It remains quarantined instead of receiving browser authority.`],
    preferences: [],
    unhandled: [],
    display: {
      meta: "Quarantined",
      title: provider,
      subtitle: "No verified provider-capability match",
      constraints: [
        { label: "Observation", value: "Not activated" },
        { label: "External effects", value: "Denied" },
      ],
      authority: "None",
    },
  };
}

export function listCapabilityOptions() {
  return Array.from(capabilityArtifacts.values(), optionFor);
}

export function compileStandingIntent(originalIntent: string, preferred: CapabilityChoice = "auto"): StandingIntentContract {
  const normalized = originalIntent.trim();
  if (preferred !== "auto") {
    const preferredArtifact = capabilityArtifacts.get(preferred);
    return preferredArtifact ? compileWithArtifact(preferredArtifact, normalized) : unsupportedIntent(normalized);
  }
  const detected = Array.from(capabilityArtifacts.values()).find((artifact) => artifact.detect(normalized));
  if (detected) return compileWithArtifact(detected, normalized);
  return unsupportedIntent(normalized);
}

export function capabilityFor(contract: StandingIntentContract) {
  const artifact = capabilityArtifacts.get(adapterKey(contract.provider, contract.capability));
  return artifact ? optionFor(artifact) : null;
}

export function candidateDisplay(candidate: Candidate): CandidateDisplay {
  return candidate.kind === "appointment" ? schedulingCandidateDisplay(candidate) : lodgingCandidateDisplay(candidate);
}

function preferenceNarration(contract: StandingIntentContract): string {
  const total = contract.preferences.length;
  if (!total) return "No soft preferences stated.";
  const unverifiable = contract.preferences.filter((preference) => preference.taxonomyId === null).length;
  const ignored = contract.unhandled.length;
  const parts = [`${total} soft preference${total === 1 ? "" : "s"} rank the survivors without gating any effect`];
  if (unverifiable) parts.push(`${unverifiable} unverifiable in rehearsal`);
  if (ignored) parts.push(`${ignored} clause${ignored === 1 ? "" : "s"} could not be evaluated and ${ignored === 1 ? "was" : "were"} ignored`);
  return `${parts.join("; ")}.`;
}

function preferenceSummaryFor(selected: Candidate): RunReceipt["preferenceSummary"] {
  const results = selected.preferenceResults;
  if (!results?.length) return undefined;
  return {
    satisfied: results.filter((result) => result.status === "satisfied").map((result) => result.text),
    unsatisfied: results.filter((result) => result.status === "unsatisfied").map((result) => result.text),
    unverifiable: results.filter((result) => result.status === "unverifiable").map((result) => result.text),
  };
}

function makeBlockedRun(contract: StandingIntentContract, mode: RunMode, fault: FaultScenario, candidates: Candidate[], events: RunEvent[], explanation: string, proof = ["zero consequential provider effects"]): AutonomousRun {
  const runId = `run_${hash(contract.digest + fault + Date.now())}`;
  return { id: runId, contract, mode, fault, candidates, events, receipt: {
    runId, intentId: contract.id, status: "blocked", provider: contract.provider, mode, selected: null, chargedAmount: 0, providerReference: null, grantDigest: null, proof, explanation,
  }};
}

const bookingDemoAdapter: ProviderCapabilityAdapter = {
  provider: LODGING_PROVIDER_ID,
  capability: LODGING_CAPABILITY_ID,
  observe(contract, fault) {
    if (contract.kind !== "hotel") throw new Error("Booking adapter received a non-hotel contract.");
    if (fault === "schema_drift") return [];
    const area = contract.area ?? `${contract.destination} Central`;
    const base = [
      { id: "bkg-801", name: "Kintsugi House Shinjuku", area, stars: 4, rating: 9.1, reviewCount: 1842, nightlyPrice: 16400, breakfastIncluded: true, freeCancellation: true, paymentTiming: "pay_at_property" as const, room: "Quiet king room", amenities: ["balcony", "quiet", "wifi"] },
      { id: "bkg-802", name: "The Lantern Tokyo", area, stars: 5, rating: 8.9, reviewCount: 941, nightlyPrice: 19750, breakfastIncluded: true, freeCancellation: true, paymentTiming: "before_arrival" as const, room: "City-view queen", amenities: ["balcony", "pool", "view", "wifi"] },
      { id: "bkg-803", name: "Shinjuku Field Hotel", area, stars: 4, rating: 8.7, reviewCount: 2910, nightlyPrice: 15100, breakfastIncluded: false, freeCancellation: true, paymentTiming: "pay_at_property" as const, room: "Superior double", amenities: ["parking", "wifi", "gym_spa"] },
      // bkg-804 publishes no amenity evidence — amenity preferences stay "unverifiable" against it.
      { id: "bkg-804", name: "Mori Stay East", area: `${contract.destination} East`, stars: 4, rating: 8.4, reviewCount: 620, nightlyPrice: 13200, breakfastIncluded: true, freeCancellation: false, paymentTiming: "unknown" as const, room: "Standard twin" },
    ];
    const drift = fault === "price_drift" ? 2600 : 0;
    const observed = base.map((item, index) => evaluateHotel(contract, {
      ...item,
      nightlyPrice: item.nightlyPrice + (index === 0 ? drift : 0),
      totalPrice: (item.nightlyPrice + (index === 0 ? drift : 0)) * contract.nights * contract.rooms,
      kind: "hotel",
    }));
    return fault === "duplicate_event" ? [...observed, { ...observed[0] }] : observed;
  },
  execute(contract, candidates, mode, fault) {
    if (contract.kind !== "hotel") throw new Error("Booking adapter received a non-hotel contract.");
    if (mode !== "rehearsal") throw new Error("Live Booking execution must use the promoted browser bridge.");
    const deduped = Array.from(new Map(candidates.map((candidate) => [candidate.id, candidate])).values());
    const eligible = deduped.filter((candidate): candidate is HotelCandidate => candidate.kind !== "appointment" && candidate.eligible).sort((a, b) => b.score - a.score);
    const selected = eligible[0] ?? null;
    const events: RunEvent[] = [
      { id: "e1", stage: "observe", title: "Provider state observed", detail: `${deduped.length} unique lodging options normalized from ${candidates.length} observations.`, tone: "pass" },
      { id: "e2", stage: "qualify", title: "Hard constraints evaluated", detail: `${eligible.length} of ${deduped.length} options satisfy every price, quality, location, breakfast, free-cancellation, and pay-at-property constraint; ${deduped.length - eligible.length} rejected. ${preferenceNarration(contract)}`, tone: eligible.length ? "pass" : "blocked" },
    ];
    if (fault === "schema_drift") {
      events.push({ id: "e3", stage: "stop", title: "Adapter paused", detail: "Expected price and cancellation fields were absent. No action was attempted.", tone: "blocked" });
      return makeBlockedRun(contract, mode, fault, deduped, events, "The capability failed closed because provider semantics drifted.");
    }
    if (fault === "revoked") {
      events.push({ id: "e3", stage: "authorize", title: "Activation revoked", detail: "The final execution gate reloaded intent state and denied dispatch.", tone: "blocked" });
      return makeBlockedRun(contract, mode, fault, deduped, events, "Revocation won the race before execution.", ["grant not issued", "zero consequential provider effects"]);
    }
    if (!selected) {
      events.push({ id: "e3", stage: "stop", title: "No safe match", detail: "The agent stopped instead of relaxing or substituting a hard requirement.", tone: "blocked" });
      return makeBlockedRun(contract, mode, fault, deduped, events, "No candidate satisfied the exact contract.");
    }
    const runId = `run_${hash(contract.digest + fault + Date.now())}`;
    const grantDigest = `grant_${hash(contract.digest + selected.id + selected.totalPrice)}`;
    events.push(
      { id: "e3", stage: "authorize", title: "One-effect grant issued", detail: `Bound to ${selected.name}, INR ${selected.totalPrice.toLocaleString("en-IN")}, one room, one use.`, tone: "pass" },
      { id: "e4", stage: "execute", title: "Reservation simulated", detail: `Selected ${selected.room}; no add-ons or substitutions.`, tone: "pass" },
    );
    if (fault === "commit_timeout") {
      events.push(
        { id: "e5", stage: "reconcile", title: "Outcome unknown — reconciling", detail: "The provider response timed out after possible commitment. A second booking was not dispatched.", tone: "unknown" },
        { id: "e6", stage: "verify", title: "Original effect verified", detail: "Provider lookup found the reservation under the original logical effect.", tone: "pass" },
      );
    } else {
      events.push({ id: "e5", stage: "verify", title: "Provider proof accepted", detail: "Reservation reference, property, dates, room, and all-in amount match the grant.", tone: "pass" });
    }
    const providerReference = `BDC-SIM-${hash(runId).toUpperCase()}`;
    return { id: runId, contract, mode, fault, candidates: deduped, events, receipt: {
      runId, intentId: contract.id, status: fault === "commit_timeout" ? "unknown_reconciled" : "simulated_success", provider: contract.provider, mode, selected,
      chargedAmount: 0, providerReference, grantDigest, preferenceSummary: preferenceSummaryFor(selected),
      proof: ["reservation reference", "confirmed provider state", "exact property and room", "exact dates and all-in amount"],
      explanation: "The full transaction path completed against a deterministic lodging rehearsal adapter; no real reservation or charge occurred.",
    }};
  },
};

const calendlyDemoAdapter: ProviderCapabilityAdapter = {
  provider: SCHEDULING_PROVIDER_ID,
  capability: SCHEDULING_CAPABILITY_ID,
  observe(contract, fault) {
    if (contract.kind !== "appointment") throw new Error("Scheduling adapter received a non-appointment contract.");
    if (fault === "schema_drift") return [];
    const requested = new Date(contract.requestedStart);
    const later = new Date(requested.getTime() + 30 * 60 * 1000).toISOString();
    const priceDrift = fault === "price_drift" ? 500 : 0;
    const base: Array<Omit<AppointmentCandidate, "eligible" | "rejectionReasons" | "score">> = [
      { id: "cal-301", kind: "appointment", name: `${contract.service} · Avery Chen`, hostName: "Avery Chen", startAt: contract.requestedStart, durationMinutes: contract.durationMinutes, timezone: "Asia/Kolkata", totalPrice: priceDrift, meetingType: "video" },
      { id: "cal-302", kind: "appointment", name: `${contract.service} · Morgan Lee`, hostName: "Morgan Lee", startAt: later, durationMinutes: contract.durationMinutes, timezone: "Asia/Kolkata", totalPrice: 0, meetingType: "video" },
      { id: "cal-303", kind: "appointment", name: `${contract.service} · Sam Rivera`, hostName: "Sam Rivera", startAt: contract.requestedStart, durationMinutes: contract.durationMinutes + 15, timezone: "Asia/Kolkata", totalPrice: 0, meetingType: "video" },
    ];
    const observed = base.map((candidate) => evaluateAppointment(contract, candidate));
    return fault === "duplicate_event" ? [...observed, { ...observed[0] }] : observed;
  },
  execute(contract, candidates, mode, fault) {
    if (contract.kind !== "appointment") throw new Error("Scheduling adapter received a non-appointment contract.");
    if (mode !== "rehearsal") throw new Error("This scheduling capability is rehearsal-only until a verified live adapter is promoted.");
    const deduped = Array.from(new Map(candidates.map((candidate) => [candidate.id, candidate])).values());
    const eligible = deduped.filter((candidate): candidate is AppointmentCandidate => candidate.kind === "appointment" && candidate.eligible).sort((a, b) => b.score - a.score);
    const selected = eligible[0] ?? null;
    const events: RunEvent[] = [
      { id: "e1", stage: "observe", title: "Provider state observed", detail: `${deduped.length} unique scheduling options normalized from ${candidates.length} observations.`, tone: "pass" },
      { id: "e2", stage: "qualify", title: "Hard constraints evaluated", detail: `${eligible.length} option${eligible.length === 1 ? "" : "s"} ${eligible.length === 1 ? "matches" : "match"} the exact time, duration, timezone, meeting type, and price ceiling. ${preferenceNarration(contract)}`, tone: eligible.length ? "pass" : "blocked" },
    ];
    if (fault === "schema_drift") {
      events.push({ id: "e3", stage: "stop", title: "Adapter paused", detail: "Expected slot identity and timezone fields were absent. No appointment was attempted.", tone: "blocked" });
      return makeBlockedRun(contract, mode, fault, deduped, events, "The scheduling capability failed closed because provider semantics drifted.");
    }
    if (fault === "revoked") {
      events.push({ id: "e3", stage: "authorize", title: "Activation revoked", detail: "The final execution gate reloaded intent state and denied dispatch.", tone: "blocked" });
      return makeBlockedRun(contract, mode, fault, deduped, events, "Revocation won the race before execution.", ["grant not issued", "zero consequential provider effects"]);
    }
    if (!selected) {
      events.push({ id: "e3", stage: "stop", title: "No exact slot", detail: "The agent stopped instead of changing time, duration, format, or price.", tone: "blocked" });
      return makeBlockedRun(contract, mode, fault, deduped, events, "No scheduling option satisfied the exact contract.");
    }
    const runId = `run_${hash(contract.digest + fault + Date.now())}`;
    const grantDigest = `grant_${hash(contract.digest + selected.id + selected.startAt)}`;
    events.push(
      { id: "e3", stage: "authorize", title: "One-effect grant issued", detail: `Bound to ${selected.hostName}, ${formatDateTime(selected.startAt)}, ${selected.durationMinutes} minutes, one use.`, tone: "pass" },
      { id: "e4", stage: "execute", title: "Appointment simulated", detail: "The exact slot was reserved without changing time, duration, format, or price.", tone: "pass" },
    );
    if (fault === "commit_timeout") {
      events.push(
        { id: "e5", stage: "reconcile", title: "Outcome unknown — reconciling", detail: "The provider response timed out after possible commitment. A second appointment was not dispatched.", tone: "unknown" },
        { id: "e6", stage: "verify", title: "Original effect verified", detail: "Provider lookup found the appointment under the original logical effect.", tone: "pass" },
      );
    } else {
      events.push({ id: "e5", stage: "verify", title: "Provider proof accepted", detail: "Event reference, exact start, duration, host, and meeting type match the grant.", tone: "pass" });
    }
    return { id: runId, contract, mode, fault, candidates: deduped, events, receipt: {
      runId, intentId: contract.id, status: fault === "commit_timeout" ? "unknown_reconciled" : "simulated_success", provider: contract.provider, mode, selected,
      chargedAmount: 0, providerReference: `CAL-SIM-${hash(runId).toUpperCase()}`, grantDigest, preferenceSummary: preferenceSummaryFor(selected),
      proof: ["event reference", "confirmed provider state", "exact start and duration", "exact host and meeting type"],
      explanation: "The full appointment effect path completed against a deterministic scheduling rehearsal adapter; no real event or charge occurred.",
    }};
  },
};

registerCapabilityArtifact({
  provider: bookingDemoAdapter.provider,
  capability: bookingDemoAdapter.capability,
  label: LODGING_CAPABILITY_LABEL,
  vertical: "lodging",
  promotionLevel: "supervised",
  interpretationSchema: lodgingInterpretationSchema,
  compileInterpretation: (originalIntent, fields) => compileHotelInterpretation(originalIntent, fields as LodgingInterpretationFields),
  example: LODGING_EXAMPLE,
  detect(originalIntent) {
    return isLodgingIntent(originalIntent);
  },
  compile: compileHotelIntent,
  adapter: bookingDemoAdapter,
});

registerCapabilityArtifact({
  provider: calendlyDemoAdapter.provider,
  capability: calendlyDemoAdapter.capability,
  label: SCHEDULING_CAPABILITY_LABEL,
  vertical: "scheduling",
  promotionLevel: "prepared",
  interpretationSchema: schedulingInterpretationSchema,
  compileInterpretation: (originalIntent, fields) => compileAppointmentInterpretation(originalIntent, fields as SchedulingInterpretationFields),
  example: SCHEDULING_EXAMPLE,
  detect(originalIntent) {
    return isSchedulingIntent(originalIntent);
  },
  compile: compileAppointmentIntent,
  adapter: calendlyDemoAdapter,
});

export function runAutonomously(contract: StandingIntentContract, mode: RunMode, fault: FaultScenario = "none") {
  if (!contract.ready) throw new Error(`Intent contract is incomplete: ${contract.validationErrors.join(" ")}`);
  const capability = capabilityFor(contract);
  if (!capability) throw new Error(`No verified provider capability for ${contract.provider}/${contract.capability}.`);
  if (mode === "live" && !promotionAllowsLive(capability.promotionLevel)) throw new Error(`${capability.label} is rehearsal-only until its live adapter is promoted.`);
  if (mode === "live") throw new Error(`${capability.label} live execution must use the promoted browser bridge.`);
  const adapter = capabilityArtifacts.get(adapterKey(contract.provider, contract.capability))?.adapter;
  if (!adapter) throw new Error(`No verified provider adapter for ${contract.provider}/${contract.capability}.`);
  return adapter.execute(contract, adapter.observe(contract, fault), mode, fault);
}
