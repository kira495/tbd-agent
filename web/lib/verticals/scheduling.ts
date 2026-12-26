import { SCHEDULING_CAPABILITY_ID, SCHEDULING_PROVIDER_ID, SCHEDULING_SERVICE_PATTERN } from "./provider-artifacts";
import {
  ConsumptionTracker, accountForResiduals, exactDateTime, explicitDomain, formatDateTime, formatMoney, hash, moneyValue,
} from "./intent-compilation";
import type {
  BaseCandidate, BaseStandingIntentContract, CandidateDisplay, InterpretationSchema, PreferenceTaxonomyEntry,
} from "./types";

export interface SchedulingInterpretationFields extends Record<string, unknown> {
  service: string;
  eventUrl: string;
  requestedStart: string;
  durationMinutes: number;
  timezone: string;
  maxTotal: number;
  freeOnly: boolean;
  meetingType: string;
  authorityRequested: boolean;
  preferences: string[];
  unhandled: string[];
  assumptions: string[];
}

const array = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

export const schedulingInterpretationSchema: InterpretationSchema<SchedulingInterpretationFields> = Object.freeze({
  kind: "scheduling",
  parse(input: unknown) {
    const fields = input && typeof input === "object" ? input as Record<string, unknown> : {};
    return {
      service: String(fields.service || "").trim(), requestedStart: String(fields.requestedStart || ""),
      eventUrl: exactCalendlyEventUrl(String(fields.eventUrl || "")),
      durationMinutes: Number(fields.durationMinutes) || 0, timezone: String(fields.timezone || ""),
      maxTotal: Number(fields.maxTotal) || 0, freeOnly: fields.freeOnly === true, meetingType: String(fields.meetingType || "video"),
      authorityRequested: fields.authorityRequested === true,
      preferences: array(fields.preferences), unhandled: array(fields.unhandled), assumptions: array(fields.assumptions),
    };
  },
});

export interface AppointmentStandingIntentContract extends BaseStandingIntentContract {
  kind: "appointment";
  service: string;
  eventUrl: string;
  requestedStart: string;
  durationMinutes: number;
  timezone: "Asia/Kolkata";
  currency: "INR";
  maxTotal: number;
  meetingType: "video";
}

export interface AppointmentCandidate extends BaseCandidate {
  kind: "appointment";
  hostName: string;
  startAt: string;
  durationMinutes: number;
  timezone: "Asia/Kolkata";
  totalPrice: number;
  meetingType: "video";
}

type UnevaluatedAppointment = Omit<AppointmentCandidate, "eligible" | "rejectionReasons" | "score">;
export const APPOINTMENT_PREFERENCE_TAXONOMY: PreferenceTaxonomyEntry<UnevaluatedAppointment>[] = [];

function exactCalendlyEventUrl(value: string) {
  try {
    const url = new URL(value);
    const allowedHost = url.hostname === SCHEDULING_PROVIDER_ID || url.hostname.endsWith(`.${SCHEDULING_PROVIDER_ID}`);
    const segments = url.pathname.split("/").filter(Boolean);
    if (url.protocol !== "https:" || !allowedHost || url.username || url.password || segments.length < 2) return "";
    url.hash = "";
    return url.href;
  } catch {
    return "";
  }
}

function eventUrlFromIntent(originalIntent: string, tracker: ConsumptionTracker) {
  const match = originalIntent.match(/https:\/\/[^\s<>()]+/i);
  if (!match) return "";
  const normalized = exactCalendlyEventUrl(match[0].replace(/[.,;!?]+$/, ""));
  if (normalized) tracker.consume(match);
  return normalized;
}

export function isSchedulingIntent(originalIntent: string) {
  const domain = explicitDomain(originalIntent);
  return domain ? domain === SCHEDULING_PROVIDER_ID : /\b(appointment|consultation|meeting|call)\b/i.test(originalIntent);
}

function appointmentContract(
  originalIntent: string,
  values: {
    requestedStart: string; durationMinutes: number; maxTotal: number; timezoneReady: boolean;
    service: string; eventUrl: string; meetingType: string; authorityRequested: boolean; preferences: string[]; unhandled: string[]; assumptions?: string[];
  },
): AppointmentStandingIntentContract {
  const normalized = originalIntent.trim();
  const errors: string[] = [];
  if (!values.requestedStart) errors.push("Give one exact appointment date and time, for example ‘October 20, 2026 at 3 PM’.");
  if (!values.durationMinutes) errors.push("State the appointment duration in minutes.");
  if (!values.timezoneReady) errors.push("State the timezone (India time, IST, or Asia/Kolkata for this adapter).");
  if (values.maxTotal < 0) errors.push("Set a total price ceiling or say the appointment must be free.");
  if (values.meetingType.toLowerCase() !== "video") errors.push("Require the verified video meeting type.");
  if (!values.authorityRequested) errors.push("Explicitly authorize the agent to schedule or complete the appointment.");
  const preferences = values.preferences.map((text, index) => ({ id: `free_text:${hash(`${index}:${text.toLowerCase()}`)}`, text, taxonomyId: null }));
  const material = JSON.stringify({ normalized, ...values, preferences });
  const total = Math.max(0, values.maxTotal);
  return {
    id: `int_${hash(material + ":intent")}`, kind: "appointment", provider: SCHEDULING_PROVIDER_ID, capability: SCHEDULING_CAPABILITY_ID,
    service: values.service || "Appointment", eventUrl: values.eventUrl, requestedStart: values.requestedStart, durationMinutes: values.durationMinutes,
    timezone: "Asia/Kolkata", currency: "INR", maxTotal: total, meetingType: "video",
    authority: "complete_best_match", stopAfterSuccess: true, originalIntent: normalized,
    digest: `rehearsal-fnv1a32:${hash(material)}`, ready: errors.length === 0, validationErrors: errors,
    preferences, unhandled: values.unhandled, interpretationAssumptions: values.assumptions,
    display: {
      meta: `${values.durationMinutes || 0} minutes`, title: values.service || "Appointment",
      subtitle: `${formatDateTime(values.requestedStart)} · Asia/Kolkata · Video`,
      constraints: [
        { label: "Exact start", value: formatDateTime(values.requestedStart) },
        { label: "Duration", value: `${values.durationMinutes || 0} minutes` },
        { label: "Total ceiling", value: total === 0 ? "Free" : values.maxTotal > 0 ? formatMoney(values.maxTotal) : "Required" },
        { label: "Meeting type", value: "Video" }, { label: "Timezone", value: "Asia/Kolkata" },
      ], authority: "Schedule exact match",
    },
  };
}

export function compileAppointmentIntent(originalIntent: string): AppointmentStandingIntentContract {
  const normalized = originalIntent.trim();
  const tracker = new ConsumptionTracker(normalized);
  const eventUrl = eventUrlFromIntent(normalized, tracker);
  const requestedStart = exactDateTime(normalized, tracker);
  const durationMinutes = Number(tracker.consume(normalized.match(/(\d+)\s*(?:minutes?|mins?)\b/i))?.[1] ?? 0);
  const free = Boolean(tracker.consume(normalized.match(/\bfree\b/i)));
  const maxTotal = free ? 0 : (moneyValue(normalized, tracker) ?? -1);
  const timezoneReady = Boolean(tracker.consume(normalized.match(/\b(?:india time|ist|asia\/kolkata)\b/i)));
  const serviceMatch = tracker.consume(normalized.match(SCHEDULING_SERVICE_PATTERN));
  const service = serviceMatch?.[1]?.trim() || "Appointment";
  const authorityRequested = /\b(schedule|book|complete|execute)\b/i.test(normalized);
  const { preferences, unhandled } = accountForResiduals(tracker, APPOINTMENT_PREFERENCE_TAXONOMY);
  return appointmentContract(normalized, {
    requestedStart: requestedStart ?? "", durationMinutes, maxTotal, timezoneReady, service, eventUrl, meetingType: "video",
    authorityRequested, preferences: preferences.map((item) => item.text), unhandled,
  });
}

export function compileAppointmentInterpretation(originalIntent: string, interpretation: SchedulingInterpretationFields): AppointmentStandingIntentContract {
  return appointmentContract(originalIntent, {
    requestedStart: interpretation.requestedStart,
    durationMinutes: Number.isSafeInteger(interpretation.durationMinutes) ? interpretation.durationMinutes : 0,
    maxTotal: interpretation.freeOnly ? 0 : Number.isSafeInteger(interpretation.maxTotal) && interpretation.maxTotal > 0 ? interpretation.maxTotal : -1,
    timezoneReady: interpretation.timezone.toLowerCase() === "asia/kolkata",
    service: interpretation.service,
    eventUrl: exactCalendlyEventUrl(interpretation.eventUrl),
    meetingType: interpretation.meetingType,
    authorityRequested: interpretation.authorityRequested,
    preferences: interpretation.preferences,
    unhandled: interpretation.unhandled,
    assumptions: interpretation.assumptions,
  });
}

export function evaluateAppointment(contract: AppointmentStandingIntentContract, candidate: UnevaluatedAppointment): AppointmentCandidate {
  const reasons: string[] = [];
  if (candidate.startAt !== contract.requestedStart) reasons.push("start time differs from the exact requested slot");
  if (candidate.durationMinutes !== contract.durationMinutes) reasons.push("duration differs from the exact request");
  if (candidate.totalPrice > contract.maxTotal) reasons.push("price exceeds the hard total ceiling");
  if (candidate.timezone !== contract.timezone) reasons.push("timezone differs from the contract");
  if (candidate.meetingType !== contract.meetingType) reasons.push("meeting type differs from the contract");
  const preferenceResults = contract.preferences.map((preference) => ({ id: preference.id, text: preference.text, status: "unverifiable" as const }));
  return { ...candidate, eligible: reasons.length === 0, rejectionReasons: reasons, score: reasons.length ? 0 : 100, preferenceResults };
}

export function schedulingCandidateDisplay(candidate: AppointmentCandidate): CandidateDisplay {
  return {
    title: candidate.name,
    subtitle: `${formatDateTime(candidate.startAt)} · ${candidate.durationMinutes} min · ${candidate.meetingType}`,
    value: candidate.totalPrice === 0 ? "Free" : formatMoney(candidate.totalPrice),
    unit: "total",
  };
}
