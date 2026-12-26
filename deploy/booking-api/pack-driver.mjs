import "../../packs/runtime/recognize.js";
import "../../packs/runtime/extract.js";
import "../../packs/runtime/cross-check.js";
import "../../packs/runtime/step-engine.js";
import "../../extension/lib/site-pack-core.js";
import { sanitizeSnapshot } from "../../services/extraction-broker/sanitize.mjs";

const Recognize = globalThis.WindowPackRecognize;
const Extract = globalThis.WindowPackExtract;
const CrossCheck = globalThis.WindowPackCrossCheck;
const StepEngine = globalThis.WindowPackStepEngine;

export function createPackDriver({ pack, page }) {
  const engine = StepEngine.create(pack);

  async function locatorFor(binding, options = {}) {
    let candidates = page.locator(binding.control.selector).filter({ hasText: new RegExp(pack.pattern_library[binding.control.label_pattern_ref], "i") });
    let locator = candidates.first();
    if (options.matchAttribute) {
      const attribute = pack.vertical_config?.attributes?.[options.matchAttribute];
      if (!attribute) throw new Error(`Pack attribute is unavailable: ${options.matchAttribute}.`);
      locator = null;
      for (let index = 0; index < await candidates.count(); index += 1) {
        const candidate = candidates.nth(index);
        if (await candidate.getAttribute(attribute) === String(options.matchValue) && await candidate.isVisible().catch(() => false)) {
          locator = candidate;
          break;
        }
      }
    }
    return locator;
  }

  async function surfaceFor(recognizer, extraction = []) {
    const selectors = Array.from(new Set([
      ...(recognizer.predicates || []).map((predicate) => predicate.selector).filter(Boolean),
      ...extraction.map((rule) => rule.selector).filter(Boolean),
    ]));
    const present = [];
    const values = {};
    for (const selector of selectors) {
      const locator = page.locator(selector);
      const count = await locator.count();
      if (count) present.push(selector);
      values[selector] = [];
      for (let index = 0; index < Math.min(count, 50); index += 1) values[selector].push(await locator.nth(index).innerText().catch(() => ""));
    }
    return { url: page.url(), title: await page.title(), text: (await page.locator("body").innerText()).slice(0, 50000), selectors: present, values };
  }

  function snapshotFor(recognizer, result) {
    const url = new URL(result.surface.url);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    const fields = Object.fromEntries((recognizer.predicates || [])
      .filter((predicate) => predicate.selector)
      .map((predicate) => [predicate.selector, result.surface.selectors.includes(predicate.selector)]));
    const recognizedSelectors = Array.from(new Set((recognizer.predicates || [])
      .filter((predicate) => predicate.selector && result.surface.selectors.includes(predicate.selector))
      .map((predicate) => predicate.selector)));
    return sanitizeSnapshot({
      schemaVersion: "1.0",
      kind: recognizer.snapshot_kind,
      capturedAt: new Date().toISOString(),
      url: url.href,
      title: result.surface.title,
      heading: "",
      stateHint: recognizer.state,
      payload: {
        bodyText: result.surface.text,
        fields,
        recognition: { selectors: recognizedSelectors, matchedPredicates: result.matchedPredicates },
      },
    });
  }

  return Object.freeze({
    buildUrl(templateId, contract, context = {}) { return globalThis.WindowSitePackCore.buildUrl(pack, templateId, contract, context); },
    step(stage) { return engine.step(stage); },
    async recognize(state) {
      const recognizer = pack.state_recognizers.find((candidate) => candidate.state === state);
      if (!recognizer) throw new Error(`Unknown pack state: ${state}.`);
      const extraction = pack.extraction.filter((rule) => rule.state === state);
      const surface = await surfaceFor(recognizer, extraction);
      const result = Recognize.recognize(recognizer, surface, pack.pattern_library);
      return { ...result, facts: result.recognized ? Extract.extract(extraction, surface, pack.pattern_library) : {}, surface };
    },
    async observeStage(stage) {
      const step = engine.step(stage);
      if (step.command !== "WINDOW_OBSERVE_STATE") throw new Error(`Hosted pack stage ${stage} is not an observation step.`);
      const result = await this.recognize(step.expected_state);
      const recognizer = pack.state_recognizers.find((candidate) => candidate.state === step.expected_state);
      return { ...result, step, snapshotEnvelope: snapshotFor(recognizer, result) };
    },
    async requireStage(stage) {
      const observation = await this.observeStage(stage);
      if (observation.recognized) return observation;
      const error = new Error(`The hosted pack did not recognize ${observation.step.expected_state} at stage ${stage}.`);
      error.stageObservation = observation;
      throw error;
    },
    async assertNotBlocked() {
      const text = (await page.locator("body").innerText()).slice(0, 50000);
      const match = (pack.blocked_page_patterns || []).find((value) => new RegExp(value, "i").test(text));
      if (match) throw new Error("Provider block pattern was recognized.");
    },
    async rejectOverlays() {
      for (const source of pack.driver?.dismiss_control_patterns || []) {
        const button = page.getByRole("button", { name: new RegExp(source, "i") }).first();
        if (await button.isVisible().catch(() => false)) {
          await button.click({ timeout: 3000 }).catch(() => {});
          break;
        }
      }
    },
    async controlVisible(actionId, options = {}) {
      const action = pack.actions.find((candidate) => candidate.id === actionId);
      const binding = pack.action_bindings.find((candidate) => candidate.action_id === actionId);
      if (!action?.enabled || !binding) return false;
      const locator = await locatorFor(binding, options);
      return Boolean(locator && await locator.isVisible().catch(() => false));
    },
    async execute(actionId, facts, context, options = {}) {
      const reviewed = engine.action(actionId, options);
      const verification = CrossCheck.verify(reviewed.checks, facts, context);
      if (!verification.valid) throw new Error(`Pack cross-check failed: ${verification.failures.join(", ")}.`);
      const locator = await locatorFor(reviewed.binding, options);
      if (!locator) throw new Error("The exact pack-bound control is unavailable.");
      if (!await locator.isVisible()) throw new Error("The exact pack-bound control is unavailable.");
      if (reviewed.binding.control.element_type === "select") {
        if (options.selectValue === undefined) throw new Error("A reviewed select binding requires an exact option value.");
        await locator.selectOption(String(options.selectValue));
        if (await locator.inputValue() !== String(options.selectValue)) throw new Error("The exact pack-bound option was not selected.");
      } else {
        await locator.click();
      }
      return reviewed.action;
    },
  });
}

export async function runPackHostedSession(options) {
  const pack = options.pack;
  if (!pack?.vertical) throw new Error("A verified site pack is required for hosted execution.");
  const verticalSession = options.verticalSessions?.[pack.vertical];
  if (typeof verticalSession !== "function") throw new Error(`No hosted vertical session is registered for ${pack.vertical}.`);
  const packDriverFactory = ({ page }) => createPackDriver({ pack, page });
  return verticalSession({ ...options, packDriverFactory });
}
