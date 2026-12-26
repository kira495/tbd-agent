(function installPackCrossCheck(globalScope) {
  "use strict";

  function atPath(value, path) {
    return String(path || "").split(".").filter(Boolean).reduce((current, key) => current?.[key], value);
  }

  function equal(kind, actual, expected) {
    if (kind === "money") return Number.isFinite(Number(actual)) && Number(actual) === Number(expected);
    if (kind === "field_set") return JSON.stringify(Array.from(actual || []).sort()) === JSON.stringify(Array.from(expected || []).sort());
    return String(actual ?? "").trim() === String(expected ?? "").trim();
  }

  function normalized(value) {
    return String(value || "").toLowerCase().replace(/[.,]/g, " ").replace(/\s+/g, " ").trim();
  }

  function containsPhrase(text, phrase) {
    const escaped = String(phrase).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i").test(text);
  }

  function datetimeVisible(actual, expected, timezone) {
    const date = new Date(expected);
    if (!Number.isFinite(date.getTime()) || !timezone) return false;
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
      timeZone: timezone, year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true,
    }).formatToParts(date).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
    const text = normalized(actual);
    const month = normalized(parts.month).slice(0, 3);
    const dateVisible = text.includes(month) && new RegExp(`\\b${Number(parts.day)}\\b`).test(text) && text.includes(parts.year);
    const hour12 = Number(parts.hour);
    const minute = String(parts.minute).padStart(2, "0");
    const period = normalized(parts.dayPeriod);
    const hour24 = (hour12 % 12) + (period === "pm" ? 12 : 0);
    const timeVisible = new RegExp(`\\b${hour12}(?::${minute})?\\s*${period}\\b`, "i").test(text)
      || new RegExp(`\\b${String(hour24).padStart(2, "0")}:${minute}\\b`).test(text);
    return dateVisible && timeVisible;
  }

  function timezoneVisible(actual, timezone, referenceTime) {
    const date = new Date(referenceTime);
    if (!timezone || !Number.isFinite(date.getTime())) return false;
    const candidates = new Set([normalized(timezone)]);
    for (const timeZoneName of ["long", "short", "longGeneric", "shortGeneric"]) {
      try {
        const part = new Intl.DateTimeFormat("en-US", { timeZone: timezone, timeZoneName })
          .formatToParts(date).find((item) => item.type === "timeZoneName");
        if (part?.value) candidates.add(normalized(part.value));
      } catch {
        return false;
      }
    }
    const text = normalized(actual);
    return Array.from(candidates).some((candidate) => candidate.length >= 2 && containsPhrase(text, candidate));
  }

  function durationVisible(actual, expected) {
    const minutes = Number(expected);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 24 * 60) return false;
    const text = normalized(actual);
    return new RegExp(`\\b${minutes}\\s*(?:min|mins|minute|minutes)\\b`, "i").test(text);
  }

  function verify(checks, facts, context) {
    const failures = [];
    for (const check of checks || []) {
      const actual = atPath(facts, check.fact);
      const expected = atPath(context, check.contract_field || check.contractField);
      const hasExpectedValue = Object.prototype.hasOwnProperty.call(check, "expected_value")
        || Object.prototype.hasOwnProperty.call(check, "expectedValue");
      const expectedValueMatches = !hasExpectedValue
        || equal("identity", expected, check.expected_value ?? check.expectedValue);
      const valid = check.kind === "pattern"
        ? expectedValueMatches && new RegExp(context?.patternLibrary?.[check.pattern_ref || check.patternRef] || "(?!)", "i").test(String(actual || ""))
        : check.kind === "datetime_visible"
          ? datetimeVisible(actual, expected, atPath(context, check.timezone_field || check.timezoneField))
          : check.kind === "timezone_visible"
            ? timezoneVisible(actual, expected, atPath(context, check.datetime_field || check.datetimeField))
            : check.kind === "duration_visible"
              ? durationVisible(actual, expected)
          : equal(check.kind, actual, expected);
      if (!valid) failures.push(check.id);
    }
    return { valid: failures.length === 0, failures };
  }

  globalScope.WindowPackCrossCheck = Object.freeze({ atPath, verify });
})(typeof self === "undefined" ? globalThis : self);
