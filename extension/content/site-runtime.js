(function installSiteRuntime() {
  "use strict";

  const SnapshotCore = self.WindowPageSnapshotCore;
  const stoppedRuns = new Set();
  const forwardWatchers = new Map();

  function boundedPattern(source) {
    const value = String(source || "");
    if (!value || value.length > 300) throw new Error("A bounded recognition pattern is required.");
    return new RegExp(value, "i");
  }

  function originAllowed(patterns, value) {
    try {
      const url = new URL(value);
      if (url.protocol !== "https:") return false;
      return (patterns || []).some((pattern) => {
        const hostname = String(pattern).slice("https://".length);
        if (hostname.startsWith("*.")) {
          const suffix = hostname.slice(2);
          return url.hostname === suffix || url.hostname.endsWith(`.${suffix}`);
        }
        return url.hostname === hostname;
      });
    } catch {
      return false;
    }
  }

  function recognize(fragment) {
    const predicates = Array.from(fragment?.predicates || []);
    if (!predicates.length) return { recognized: false, reasons: ["No state predicates were supplied."] };
    const evidence = SnapshotCore.recognitionEvidence(fragment);
    const failed = predicates.filter((_predicate, index) => !evidence.matchedPredicates[index]);
    return {
      recognized: failed.length === 0,
      reasons: failed.map((predicate) => `Predicate failed: ${predicate.kind}`),
      evidence,
    };
  }

  function extractionValue(rule, element) {
    if (rule.source === "attribute") return element?.getAttribute(rule.attribute || "") || "";
    return element?.innerText || element?.textContent || "";
  }

  function extract(fragment) {
    const facts = {};
    for (const rule of fragment?.extraction || []) {
      const elements = Array.from(document.querySelectorAll(rule.selector)).slice(0, rule.maxItems || 50);
      const values = elements.map((element) => extractionValue(rule, element)).map((value) => String(value).trim());
      const patternSource = fragment.patternLibrary?.[rule.patternRef];
      const pattern = patternSource ? boundedPattern(patternSource) : null;
      const parsed = pattern
        ? values.map((value) => value.match(pattern)?.[rule.group || 0] || "").filter(Boolean)
        : values.filter(Boolean);
      facts[rule.field] = rule.multiple ? parsed : parsed[0] || "";
    }
    return facts;
  }

  function snapshotFor(fragment, facts, state, recognitionEvidence) {
    return SnapshotCore.fromDocument(fragment.snapshotKind || "checkout", {
      bodyText: (document.body?.innerText || "").slice(0, 50000),
      facts,
      recognition: recognitionEvidence,
    }, state);
  }

  function observationFor(message) {
    const steps = Array.from(message.stepGraph || []);
    const currentIndex = steps.findIndex((step) => step.stage === message.step.stage);
    const candidates = steps.slice(currentIndex, currentIndex + 2);
    for (const step of candidates) {
      const fragment = message.packFragments?.[step.expectedState] || (step.expectedState === message.step.expectedState ? message.packFragment : null);
      if (!fragment || !originAllowed(fragment.allowedOrigins, location.href)) continue;
      const recognition = recognize(fragment);
      if (recognition.recognized) return { step, fragment, recognition };
    }
    const fragment = message.packFragment;
    return { step: message.step, fragment, recognition: recognize(fragment) };
  }

  async function sendObservation(message, observation) {
    const { step, fragment, recognition } = observation;
    const facts = recognition.recognized ? extract(fragment) : {};
    await chrome.runtime.sendMessage({
      type: "WINDOW_STATE_RESULT",
      payload: {
        runId: message.runId,
        state: step.expectedState,
        recognized: recognition.recognized,
        reason: recognition.reasons.join("; "),
        facts,
        snapshot: snapshotFor(fragment, facts, step.expectedState, recognition.evidence),
      },
    });
  }

  function watchForward(message) {
    forwardWatchers.get(message.runId)?.disconnect();
    const steps = Array.from(message.stepGraph || []);
    const currentIndex = steps.findIndex((step) => step.stage === message.step.stage);
    const nextStep = steps[currentIndex + 1];
    const fragment = nextStep ? message.packFragments?.[nextStep.expectedState] : null;
    if (!fragment) return;
    const observer = new MutationObserver(async () => {
      if (stoppedRuns.has(message.runId)) return;
      const recognition = recognize(fragment);
      if (!recognition.recognized) return;
      observer.disconnect();
      forwardWatchers.delete(message.runId);
      await sendObservation(message, { step: nextStep, fragment, recognition });
    });
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
    forwardWatchers.set(message.runId, observer);
  }

  async function observe(message) {
    const fragment = message.packFragment;
    if (!originAllowed(fragment?.allowedOrigins, location.href)) throw new Error("The provider page is outside the pack origin scope.");
    const observation = observationFor(message);
    await sendObservation(message, observation);
    if (observation.recognition.recognized && observation.step.stage === message.step.stage) watchForward(message);
  }

  function controlFor(binding) {
    const candidates = Array.from(document.querySelectorAll(binding?.control?.selector || ""));
    const labelPattern = boundedPattern(binding?.control?.labelPattern || ".+");
    const elementType = String(binding?.control?.elementType || "").toLowerCase();
    return candidates.find((element) => {
      const label = String(element.innerText || element.textContent || element.value || "").trim();
      return (!elementType || element.tagName.toLowerCase() === elementType) && labelPattern.test(label);
    }) || null;
  }

  function verifyCrossChecks(binding, context) {
    for (const check of binding?.crossChecks || []) {
      const element = document.querySelector(check.selector);
      const actual = String(element?.innerText || element?.textContent || "").trim();
      const expected = String(context?.[check.contextField] ?? "");
      if (!expected || !actual.includes(expected)) throw new Error(`Cross-check failed: ${check.contextField}.`);
    }
  }

  async function execute(message) {
    const fragment = message.packFragment;
    if (!originAllowed(fragment?.allowedOrigins, location.href)) throw new Error("The provider page is outside the pack origin scope.");
    const binding = fragment?.binding;
    const before = recognize(fragment);
    if (!before.recognized) throw new Error(`State drifted before execution: ${before.reasons.join("; ")}`);
    verifyCrossChecks(binding, message);
    const control = controlFor(binding);
    if (!control) throw new Error("The exact bound control is no longer present.");
    if (binding.operation !== "click") throw new Error("The generic runtime only executes reviewed click bindings.");
    control.click();
    await chrome.runtime.sendMessage({
      type: "WINDOW_STATE_RESULT",
      payload: { runId: message.runId, state: binding.state, recognized: true, facts: { executedAction: binding.actionId } },
    });
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message?.type) return;
    if (message.type === "WINDOW_RUN_STOP") {
      stoppedRuns.add(message.runId);
      forwardWatchers.get(message.runId)?.disconnect();
      forwardWatchers.delete(message.runId);
      sendResponse({ stopped: true });
      return;
    }
    if (stoppedRuns.has(message.runId) || message.packFragment?.interpreter !== "generic") return;
    const operation = message.type === "WINDOW_OBSERVE_STATE"
      ? observe(message)
      : message.type === "WINDOW_EXECUTE_STEP"
        ? execute(message)
        : null;
    if (!operation) return;
    operation.catch((error) => chrome.runtime.sendMessage({
      type: "WINDOW_PROVIDER_ERROR",
      payload: { runId: message.runId, message: error.message },
    }));
    sendResponse({ accepted: true });
  });

  setTimeout(() => chrome.runtime.sendMessage({ type: "WINDOW_PAGE_READY", payload: { url: location.href } }), 0);
})();
