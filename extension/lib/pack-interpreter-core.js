(function installPackInterpreterCore(globalScope) {
  "use strict";

  function create(options = {}) {
    const pack = options.pack;
    const primitives = Object.freeze({ ...(options.primitives || {}) });
    if (!pack || typeof pack !== "object") throw new Error("A validated site pack is required.");

    function ruleFor(state, field = null) {
      return (pack.extraction || []).find((rule) => rule.state === state && (!field || rule.field === field)) || null;
    }

    function interpret(state, snapshot, context = {}, field = null) {
      const rule = ruleFor(state, field);
      if (!rule || !rule.primitive) throw new Error(`No deterministic extraction primitive is registered for ${state}.`);
      if (rule.authority_source !== "deterministic") throw new Error("Load-bearing facts must use deterministic extraction authority.");
      const primitive = primitives[rule.primitive];
      if (typeof primitive !== "function") throw new Error(`Unknown deterministic primitive: ${rule.primitive}.`);
      return primitive(snapshot, context, rule, pack.pattern_library || {});
    }

    return Object.freeze({ interpret, ruleFor });
  }

  globalScope.WindowPackInterpreterCore = Object.freeze({ create });
})(typeof self === "undefined" ? globalThis : self);
