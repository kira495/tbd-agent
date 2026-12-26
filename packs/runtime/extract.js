(function installPackExtract(globalScope) {
  "use strict";

  function boundedPattern(source) {
    const value = String(source || "");
    if (!value || value.length > 300) throw new Error("Extraction patterns must be bounded.");
    return new RegExp(value, "i");
  }

  function extract(rules, surface, patterns = {}) {
    const facts = {};
    for (const rule of rules || []) {
      const values = Array.from(surface.values?.[rule.selector] || []).map((value) => String(value).trim()).slice(0, 50);
      const expression = rule.pattern_ref ? boundedPattern(patterns[rule.pattern_ref]) : null;
      const parsed = expression ? values.map((value) => value.match(expression)?.[1] || value.match(expression)?.[0] || "").filter(Boolean) : values.filter(Boolean);
      facts[rule.field] = rule.multiple ? parsed : parsed[0] || "";
    }
    return facts;
  }

  globalScope.WindowPackExtract = Object.freeze({ extract });
})(typeof self === "undefined" ? globalThis : self);
