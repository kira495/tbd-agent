(function installRunLifecycleCore(globalScope) {
  "use strict";

  const STAGE_TAXONOMY = Object.freeze({
    search: Object.freeze({ terminal: false, liveBoundary: null }),
    property: Object.freeze({ terminal: false, liveBoundary: null }),
    preparing: Object.freeze({ terminal: false, liveBoundary: null }),
    prepared: Object.freeze({ terminal: true, liveBoundary: "property_rate_selected" }),
    checkout_navigating: Object.freeze({ terminal: false, liveBoundary: null }),
    checkout_ready: Object.freeze({ terminal: true, liveBoundary: "guest_checkout_ready" }),
    disclosing: Object.freeze({ terminal: false, liveBoundary: null }),
    final_review: Object.freeze({ terminal: false, liveBoundary: null }),
    armed: Object.freeze({ terminal: true, liveBoundary: "armed" }),
    reservation_revalidating: Object.freeze({ terminal: false, liveBoundary: null }),
    reservation_submitting: Object.freeze({ terminal: false, liveBoundary: null }),
    succeeded: Object.freeze({ terminal: true, liveBoundary: "reservation_confirmed" }),
    blocked: Object.freeze({ terminal: true, liveBoundary: null }),
    unknown: Object.freeze({ terminal: true, liveBoundary: null }),
    unknown_final: Object.freeze({ terminal: true, liveBoundary: null }),
    stopped: Object.freeze({ terminal: true, liveBoundary: null }),
  });
  const TERMINAL_STAGES = Object.freeze(Object.entries(STAGE_TAXONOMY)
    .filter(([, definition]) => definition.terminal)
    .map(([stage]) => stage));

  function definition(stage) {
    return STAGE_TAXONOMY[String(stage || "")] || Object.freeze({ terminal: false, liveBoundary: null });
  }

  function isTerminal(stage) {
    return definition(stage).terminal;
  }

  function liveBoundary(stage) {
    return definition(stage).liveBoundary;
  }

  function fallbackStatus(stage) {
    const value = String(stage || "");
    if (["unknown", "unknown_final"].includes(value)) return "unknown_live";
    if (value === "succeeded") return "succeeded_live";
    if (["prepared", "checkout_ready", "armed"].includes(value)) return "prepared_live";
    return "blocked";
  }

  globalScope.WindowRunLifecycleCore = Object.freeze({
    STAGE_TAXONOMY,
    TERMINAL_STAGES,
    fallbackStatus,
    isTerminal,
    liveBoundary,
  });
})(typeof self === "undefined" ? globalThis : self);
