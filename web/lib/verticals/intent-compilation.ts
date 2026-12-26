import type { IntentPreference, PreferenceTaxonomyEntry, SupportedCurrency } from "./types";

const MONTHS: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};

export function hash(value: string) {
  let result = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    result ^= value.charCodeAt(index);
    result = Math.imul(result, 16777619);
  }
  return (result >>> 0).toString(16).padStart(8, "0");
}

export function formatMoney(value: number, currency: SupportedCurrency = "INR") {
  return new Intl.NumberFormat(currency === "INR" ? "en-IN" : "en-US", { style: "currency", currency, maximumFractionDigits: 0 }).format(value);
}

export function formatDate(value: string) {
  if (!value) return "Date required";
  return new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric" }).format(new Date(`${value}T00:00:00`));
}

export function formatDateTime(value: string) {
  if (!value) return "Date and time required";
  return new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" }).format(new Date(value));
}

export function explicitDomain(text: string) {
  return text.match(/(?:https?:\/\/)?(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,63})\b/i)?.[1]?.toLowerCase() ?? null;
}

export class ConsumptionTracker {
  readonly consumed: boolean[];
  constructor(readonly text: string) {
    this.consumed = new Array<boolean>(text.length).fill(false);
  }
  consume(match: RegExpMatchArray | null): RegExpMatchArray | null {
    if (match && match.index !== undefined) this.mark(match.index, match.index + match[0].length);
    return match;
  }
  mark(start: number, end: number) {
    for (let index = start; index < end && index < this.consumed.length; index += 1) this.consumed[index] = true;
  }
  consumePhrases(patterns: RegExp[]) {
    for (const pattern of patterns) {
      for (const match of this.text.matchAll(pattern)) {
        if (match.index !== undefined) this.mark(match.index, match.index + match[0].length);
      }
    }
  }
}

export function moneyValue(text: string, tracker?: ConsumptionTracker) {
  const match = text.match(/(?:₹|inr\s*)\s*([\d,]+)/i) ?? text.match(/(?:under|below|max(?:imum)?(?: of)?)\s*([\d,]+)/i);
  tracker?.consume(match);
  return match ? Number(match[1].replaceAll(",", "")) : null;
}

export function dateRange(text: string, tracker?: ConsumptionTracker) {
  const lowered = text.toLowerCase();
  const range = lowered.match(/(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2})(?:st|nd|rd|th)?\s+(?:to|through|until|-)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(20\d{2}))?/);
  tracker?.consume(range);
  if (!range) return null;
  const month = MONTHS[range[1]];
  const now = new Date();
  const inferredYear = month > now.getMonth() + 1 || (month === now.getMonth() + 1 && Number(range[2]) >= now.getDate()) ? now.getFullYear() : now.getFullYear() + 1;
  const year = range[4] ? Number(range[4]) : inferredYear;
  const start = Number(range[2]);
  const end = Number(range[3]);
  if (start < 1 || end <= start || end > 31) return null;
  const iso = (day: number) => `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return { checkIn: iso(start), checkOut: iso(end), nights: Math.max(1, end - start) };
}

export function exactDateTime(text: string, tracker?: ConsumptionTracker) {
  const lowered = text.toLowerCase();
  const match = lowered.match(/(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(20\d{2}))?\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)/);
  tracker?.consume(match);
  if (!match) return null;
  const month = MONTHS[match[1]];
  const now = new Date();
  const day = Number(match[2]);
  const year = match[3] ? Number(match[3]) : (month > now.getMonth() + 1 || (month === now.getMonth() + 1 && day >= now.getDate()) ? now.getFullYear() : now.getFullYear() + 1);
  let hour = Number(match[4]) % 12;
  if (match[6] === "pm") hour += 12;
  const minute = Number(match[5] || 0);
  if (day < 1 || day > 31 || minute > 59) return null;
  const utc = Date.UTC(year, month - 1, day, hour - 5, minute - 30);
  return new Date(utc).toISOString();
}

export function location(text: string, tracker?: ConsumptionTracker) {
  const destinationMatch = text.match(/(?:hotel|stay|room|accommodation)\s+in\s+([A-Za-z ]+?)(?=\s+(?:near|for|from|on|under|below|with|that)|[,.])/i)
    ?? text.match(/\bin\s+([A-Za-z ]+?)(?=\s+(?:near|for|from|on|under|below|with|that)|[,.])/i);
  const areaMatch = text.match(/\bnear\s+([A-Za-z ]+?)(?=\s+(?:for|from|on|under|below|with|that)|[,.])/i);
  tracker?.consume(destinationMatch);
  tracker?.consume(areaMatch);
  return { destination: destinationMatch?.[1]?.trim() ?? null, area: areaMatch?.[1]?.trim() ?? null };
}

const STOPWORDS = new Set([
  "a", "an", "the", "me", "my", "i", "it", "its", "is", "are", "am", "be", "been",
  "must", "should", "would", "could", "can", "and", "or", "with", "that", "this",
  "for", "of", "to", "in", "on", "at", "near", "from", "by", "choose", "please",
  "want", "wants", "need", "needs", "like", "get", "one", "per", "night", "nights",
  "guest", "included", "include", "stay", "hotel", "room", "rooms", "option",
  "options", "match", "best", "exact", "also", "really", "very", "just", "some", "any",
]);

const RECOGNIZED_PHRASES: RegExp[] = [
  /\b(?:book|reserve|complete|execute|schedule)\b/gi,
  /\bchoose\s+the\s+(?:best|exact)\s+match\b/gi,
  /\b(?:under|below|max(?:imum)?(?:\s+of)?|at\s+most)\b/gi,
  /\bper\s+night\b/gi,
  /₹\s*[\d,]+|\binr\b/gi,
  /\bfree\b/gi,
  /(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,63}\b/gi,
];

const WISH_MARKER = /\b(?:prefer(?:ably)?|ideally|if\s+possible|would\s+be\s+nice|nice\s+to\s+have|bonus(?:\s+if)?)\b/i;

interface IntentClause { text: string; start: number }

function splitClauses(text: string): IntentClause[] {
  const clauses: IntentClause[] = [];
  let start = 0;
  for (const match of text.matchAll(/[,.;]/g)) {
    if (match.index === undefined) continue;
    const segment = text.slice(start, match.index);
    if (segment.trim()) clauses.push({ text: segment, start });
    start = match.index + match[0].length;
  }
  const tail = text.slice(start);
  if (tail.trim()) clauses.push({ text: tail, start });
  return clauses;
}

function residualTokens(tracker: ConsumptionTracker, clause: IntentClause): string[] {
  const tokens: string[] = [];
  for (const match of clause.text.matchAll(/\d+(?:\.\d+)?|[A-Za-z][A-Za-z'-]*/g)) {
    if (match.index === undefined) continue;
    const word = match[0];
    const start = clause.start + match.index;
    let covered = 0;
    for (let index = 0; index < word.length; index += 1) if (tracker.consumed[start + index]) covered += 1;
    if (covered / word.length > 0.5 || STOPWORDS.has(word.toLowerCase())) continue;
    tokens.push(word);
  }
  return tokens;
}

export function accountForResiduals<TCandidate>(tracker: ConsumptionTracker, taxonomy: PreferenceTaxonomyEntry<TCandidate>[]) {
  tracker.consumePhrases(RECOGNIZED_PHRASES);
  const preferences: IntentPreference[] = [];
  const unhandled: string[] = [];
  const seen = new Set<string>();
  for (const clause of splitClauses(tracker.text)) {
    for (const entry of taxonomy) {
      const match = clause.text.match(entry.aliases);
      if (match && match.index !== undefined) {
        tracker.mark(clause.start + match.index, clause.start + match.index + match[0].length);
        if (!seen.has(entry.id)) {
          seen.add(entry.id);
          preferences.push({ id: entry.id, text: match[0].trim(), taxonomyId: entry.id });
        }
      }
    }
    const wish = clause.text.match(WISH_MARKER);
    if (wish && wish.index !== undefined) tracker.mark(clause.start + wish.index, clause.start + wish.index + wish[0].length);
    const residual = residualTokens(tracker, clause);
    if (!residual.length) continue;
    const text = residual.join(" ");
    if (wish) {
      const id = `free_text:${hash(text.toLowerCase())}`;
      if (!seen.has(id)) {
        seen.add(id);
        preferences.push({ id, text, taxonomyId: null });
      }
    } else {
      unhandled.push(text);
    }
  }
  return { preferences, unhandled };
}
