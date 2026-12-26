(function installPackRecognize(globalScope) {
  "use strict";

  function pattern(source) {
    const value = String(source || "");
    if (!value || value.length > 300) throw new Error("Recognition patterns must be bounded.");
    return new RegExp(value, "i");
  }

  function predicateMatches(predicate, surface, patterns = {}) {
    if (predicate.kind === "selector_exists" || predicate.kind === "field_present") return surface.selectors?.includes(predicate.selector) === true;
    const expression = pattern(predicate.pattern || patterns[predicate.pattern_ref]);
    if (predicate.kind === "url_path") return expression.test(new URL(surface.url).pathname);
    if (predicate.kind === "title_matches") return expression.test(surface.title || "");
    if (predicate.kind === "text_matches") return expression.test(String(surface.text || "").slice(0, 50000));
    return false;
  }

  function recognize(recognizer, surface, patterns = {}) {
    const matchedPredicates = (recognizer?.predicates || []).map((predicate) => predicateMatches(predicate, surface, patterns));
    return { state: recognizer?.state || null, recognized: matchedPredicates.length > 0 && matchedPredicates.every(Boolean), matchedPredicates };
  }

  globalScope.WindowPackRecognize = Object.freeze({ predicateMatches, recognize });
})(typeof self === "undefined" ? globalThis : self);
