(function installPageSnapshotCore(globalScope) {
  "use strict";

  const SCHEMA_VERSION = "1.0";
  const KINDS = new Set(["search", "property", "checkout", "reservation_result"]);
  const BODY_TEXT_LIMIT = 50000;

  function text(value, limit) {
    return String(value || "").slice(0, limit);
  }

  function clonePayload(input = {}) {
    const payload = structuredClone(input);
    if ("bodyText" in payload) payload.bodyText = text(payload.bodyText, BODY_TEXT_LIMIT);
    if (payload.fields && Object.values(payload.fields).some((value) => typeof value !== "boolean")) {
      throw new Error("Snapshot field presence must contain booleans, never input values.");
    }
    if (payload.recognition) {
      const keys = Object.keys(payload.recognition).sort();
      if (keys.length !== 2 || keys[0] !== "matchedPredicates" || keys[1] !== "selectors"
        || !Array.isArray(payload.recognition.selectors)
        || payload.recognition.selectors.length > 1000
        || payload.recognition.selectors.some((value) => typeof value !== "string" || !value || value.length > 1000)
        || new Set(payload.recognition.selectors).size !== payload.recognition.selectors.length
        || !Array.isArray(payload.recognition.matchedPredicates)
        || payload.recognition.matchedPredicates.length > 1000
        || payload.recognition.matchedPredicates.some((value) => typeof value !== "boolean")) {
        throw new Error("Snapshot recognition evidence must contain unique selector names and predicate booleans, never values.");
      }
    }
    return payload;
  }

  function recognitionEvidence(fragment) {
    const predicates = Array.from(fragment?.predicates || []);
    if (predicates.length > 1000) throw new Error("Snapshot recognition evidence exceeds the predicate limit.");
    const matches = predicates.map((predicate) => {
      if (predicate.kind === "selector_exists" || predicate.kind === "field_present") return Boolean(globalScope.document?.querySelector?.(predicate.selector));
      const source = String(predicate.pattern || "");
      if (!source || source.length > 300) throw new Error("Snapshot recognition patterns must be present and bounded.");
      const expression = new RegExp(source, "i");
      if (predicate.kind === "url_path") return expression.test(globalScope.location?.pathname || "");
      if (predicate.kind === "title_matches") return expression.test(globalScope.document?.title || "");
      if (predicate.kind === "text_matches") return expression.test((globalScope.document?.body?.innerText || "").slice(0, BODY_TEXT_LIMIT));
      return false;
    });
    return {
      selectors: Array.from(new Set(predicates
        .filter((predicate, index) => predicate.selector && matches[index])
        .map((predicate) => predicate.selector))),
      matchedPredicates: matches,
    };
  }

  function makeSnapshot(kind, payload = {}, metadata = {}) {
    if (!KINDS.has(kind)) throw new Error(`Unsupported snapshot kind: ${kind}.`);
    const capturedAt = metadata.capturedAt || new Date().toISOString();
    if (!Number.isFinite(Date.parse(capturedAt))) throw new Error("Snapshot capturedAt must be an ISO timestamp.");
    return {
      schemaVersion: SCHEMA_VERSION,
      kind,
      capturedAt,
      url: text(metadata.url, 4096),
      title: text(metadata.title, 500),
      heading: text(metadata.heading, 1000),
      stateHint: metadata.stateHint == null ? null : text(metadata.stateHint, 160),
      payload: clonePayload(payload),
    };
  }

  function fromDocument(kind, payload = {}, stateHint = null) {
    return makeSnapshot(kind, payload, {
      url: globalScope.location?.href || "",
      title: globalScope.document?.title || "",
      heading: globalScope.document?.querySelector?.("h1")?.textContent || "",
      stateHint,
    });
  }

  function payloadOf(snapshot, expectedKind = null) {
    if (!snapshot || typeof snapshot !== "object") return {};
    if (snapshot.schemaVersion !== SCHEMA_VERSION || !snapshot.payload) return snapshot;
    if (expectedKind && snapshot.kind !== expectedKind) throw new Error(`Expected ${expectedKind} snapshot, received ${snapshot.kind}.`);
    return {
      url: snapshot.url,
      title: snapshot.title,
      heading: snapshot.heading,
      stateHint: snapshot.stateHint,
      ...snapshot.payload,
    };
  }

  globalScope.WindowPageSnapshotCore = Object.freeze({
    BODY_TEXT_LIMIT,
    KINDS: Object.freeze(Array.from(KINDS)),
    SCHEMA_VERSION,
    fromDocument,
    makeSnapshot,
    payloadOf,
    recognitionEvidence,
  });
})(typeof self === "undefined" ? globalThis : self);
