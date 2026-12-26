(function installPackStepEngine(globalScope) {
  "use strict";

  function create(pack) {
    if (!pack || typeof pack !== "object") throw new Error("A site pack is required.");
    const steps = new Map((pack.step_graph || []).map((step) => [step.stage, step]));
    const actions = new Map((pack.actions || []).map((action) => [action.id, action]));
    const bindings = new Map((pack.action_bindings || []).map((binding) => [binding.action_id, binding]));
    const checks = new Map((pack.cross_checks || []).map((check) => [check.id, check]));
    return Object.freeze({
      step(stage) {
        const step = steps.get(stage);
        if (!step) throw new Error(`Unknown pack stage: ${stage}.`);
        return step;
      },
      action(actionId, options = {}) {
        const action = actions.get(actionId);
        const promotionCandidate = action?.enabled === false
          && options.promotionCandidate === true
          && pack.promotion?.level === "prepared"
          && action.requires_confirmation === true
          && action.effect_class === "contractual_commitment"
          && (pack.guards || []).includes("user_presence_required")
          && (pack.guards || []).includes("stop_before_submit");
        if (!action?.enabled && !promotionCandidate) throw new Error(`Pack action is disabled: ${actionId}.`);
        if (action.requires_confirmation && options.confirmed !== true) throw new Error(`Pack action requires exact confirmation: ${actionId}.`);
        const binding = bindings.get(actionId);
        if (!binding && action.effect_class !== "observation") throw new Error(`Pack action has no binding: ${actionId}.`);
        return { action, binding, checks: (binding?.cross_checks || []).map((id) => checks.get(id)).filter(Boolean), promotionCandidate };
      },
    });
  }

  globalScope.WindowPackStepEngine = Object.freeze({ create });
})(typeof self === "undefined" ? globalThis : self);
