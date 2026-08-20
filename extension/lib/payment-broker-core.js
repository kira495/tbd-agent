(function installPaymentBrokerScaffold(globalScope) {
  "use strict";

  const ACTION = "payment.instrument.resolve.v1";
  const BOUNDARY = "architecture_fixture_only";
  const EFFECT_CATEGORIES = Object.freeze(["reservation_payment", "deposit", "contingent_charge"]);

  function clean(value) {
    return String(value || "").trim();
  }

  function material(input = {}) {
    const currency = clean(input.currency).toUpperCase();
    if (!/^paybnd_[a-zA-Z0-9-]{16,96}$/.test(clean(input.instrumentBinding))) throw new Error("An opaque instrument binding is required.");
    if (!/^effect:[a-zA-Z0-9:._-]{8,160}$/.test(clean(input.effectId))) throw new Error("A stable logical payment effect is required.");
    if (!clean(input.intentId)) throw new Error("A payment intent id is required.");
    if (!Number.isSafeInteger(input.spendCeilingMinor) || input.spendCeilingMinor < 0) throw new Error("A non-negative minor-unit spend ceiling is required.");
    if (!/^[A-Z]{3}$/.test(currency)) throw new Error("A three-letter currency is required.");
    if (!EFFECT_CATEGORIES.includes(input.effectCategory)) throw new Error("The payment effect category is not reviewed.");
    if (!clean(input.reconciliationMethod)) throw new Error("A reconciliation hook is required.");
    return Object.freeze({
      action: ACTION,
      boundary: BOUNDARY,
      instrumentBinding: clean(input.instrumentBinding),
      intentId: clean(input.intentId),
      effectId: clean(input.effectId),
      spendCeilingMinor: input.spendCeilingMinor,
      currency,
      effectCategory: input.effectCategory,
      reconciliationMethod: clean(input.reconciliationMethod),
      manifestEnabled: false,
    });
  }

  function resolve(input) {
    material(input);
    throw new Error("Payment broker scaffold is architecture-only; manifest action is disabled and no instrument can resolve.");
  }

  function reconcile(input, observation = {}) {
    const contract = material(input);
    return Object.freeze({
      effectId: contract.effectId,
      status: "unknown",
      retryAllowed: false,
      hook: contract.reconciliationMethod,
      reason: clean(observation.reason) || "No enabled payment connector or authoritative proof exists.",
    });
  }

  globalScope.WindowPaymentBrokerScaffold = Object.freeze({
    ACTION,
    BOUNDARY,
    EFFECT_CATEGORIES,
    material,
    reconcile,
    resolve,
  });
})(typeof self === "undefined" ? globalThis : self);
