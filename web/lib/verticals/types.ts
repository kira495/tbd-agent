export type PromotionLevel = "observed" | "prepared" | "supervised" | "bounded_autonomous" | "serviced" | "unsupported";
export type SupportedCurrency = "INR" | "USD";

export interface DisplayFact {
  label: string;
  value: string;
}

export interface ContractDisplay {
  meta: string;
  title: string;
  subtitle: string;
  constraints: DisplayFact[];
  authority: string;
}

export type PreferenceStatus = "satisfied" | "unsatisfied" | "unverifiable";

export interface IntentPreference {
  id: string;
  text: string;
  taxonomyId: string | null;
}

export interface PreferenceResult {
  id: string;
  text: string;
  status: PreferenceStatus;
}

export interface BaseStandingIntentContract {
  id: string;
  kind: string;
  provider: string;
  capability: string;
  originalIntent: string;
  digest: string;
  ready: boolean;
  validationErrors: string[];
  preferences: IntentPreference[];
  unhandled: string[];
  display: ContractDisplay;
  authority: "complete_best_match";
  stopAfterSuccess: true;
  interpretationAssumptions?: string[];
}

export interface BaseCandidate {
  id: string;
  name: string;
  score: number;
  eligible: boolean;
  rejectionReasons: string[];
  preferenceResults?: PreferenceResult[];
  preparationOutcome?: "no_exact_rate" | "property_observation_failed" | "room_selection_failed";
  preparationDetail?: string;
}

export interface CandidateDisplay {
  title: string;
  subtitle: string;
  value: string;
  unit: string;
}

export interface PreferenceTaxonomyEntry<TCandidate> {
  id: string;
  aliases: RegExp;
  check(candidate: TCandidate): boolean | null;
}

export interface InterpretationSchema<TFields extends Record<string, unknown> = Record<string, unknown>> {
  readonly kind: string;
  parse(fields: unknown): TFields;
}

export interface MindIntentInterpretation {
  kind: string;
  fields: Record<string, unknown>;
  interpreter?: { provider: string; model: string };
}

export function promotionAllowsLive(level: PromotionLevel) {
  return level === "prepared" || level === "supervised" || level === "bounded_autonomous" || level === "serviced";
}
