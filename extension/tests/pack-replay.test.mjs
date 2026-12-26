import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const context = vm.createContext({ console, URL });
context.self = context;
context.globalThis = context;
for (const path of ["../lib/verticals/lodging-core.js", "../lib/verticals/scheduling-core.js", "../lib/pack-interpreter-core.js"]) {
  vm.runInContext(await readFile(new URL(path, import.meta.url), "utf8"), context, { filename: path });
}
for (const path of ["../../packs/runtime/recognize.js", "../../packs/runtime/extract.js"]) {
  vm.runInContext(await readFile(new URL(path, import.meta.url), "utf8"), context, { filename: path });
}

const packsRoot = new URL("../../packs/", import.meta.url);
const packDirectories = [];
for (const provider of await readdir(packsRoot, { withFileTypes: true })) {
  if (!provider.isDirectory() || provider.name === "schemas" || provider.name === "runtime") continue;
  for (const capability of await readdir(new URL(`${provider.name}/`, packsRoot), { withFileTypes: true })) {
    if (capability.isDirectory()) packDirectories.push(new URL(`${provider.name}/${capability.name}/`, packsRoot));
  }
}

const plain = (value) => JSON.parse(JSON.stringify(value));

test("every recorded pack fixture replays through recognizers, extraction, and vertical evaluation", async () => {
  let replayed = 0;
  const replayedProviders = new Set();
  for (const directory of packDirectories) {
    const pack = JSON.parse(await readFile(new URL("pack.json", directory), "utf8"));
    let fixtureFiles = [];
    try { fixtureFiles = (await readdir(new URL("fixtures/", directory))).filter((name) => name.endsWith(".json")); } catch { continue; }
    let interpreter;
    if (pack.vertical === "lodging") {
      const core = context.WindowLodgingCore.create({
        provider: pack.provider, capability: pack.capability, currencies: pack.limits.currencies,
        allowedOrigins: pack.scope.allowed_origins, maxRooms: pack.limits.max_rooms, maxNights: pack.limits.max_nights,
        checkoutPath: pack.vertical_config.checkout_path, requiredFields: pack.vertical_config.required_fields, patterns: pack.vertical_config.patterns,
      });
      interpreter = context.WindowPackInterpreterCore.create({ pack, primitives: {
        "lodging.search_card": (snapshot, input) => core.parseSearchCardSnapshot(snapshot, input.contract),
        "lodging.rate_with_exclusions": (snapshot, input) => core.parseRateSnapshot(snapshot, input.contract),
        "lodging.checkout_context": (snapshot, input) => core.parseCheckoutSnapshot(snapshot, input.contract, input.selected, input.rate),
        "lodging.final_review": (snapshot, input) => core.parseFinalReviewSnapshot(snapshot, input.contract, input.selected, input.rate),
        "lodging.reservation_result": (snapshot, input) => core.parseReservationResultSnapshot(snapshot, input.contract, input.selected, input.rate),
      }});
    } else if (pack.vertical === "scheduling") {
      const core = context.WindowSchedulingCore.create({ allowedOrigins: pack.scope.allowed_origins, currency: pack.limits.currencies[0] });
      interpreter = context.WindowPackInterpreterCore.create({ pack, primitives: {
        "scheduling.event": (snapshot) => core.parseEventSnapshot(snapshot),
        "scheduling.slot": (snapshot, input) => core.parseSlotSnapshot(snapshot, input.contract),
        "scheduling.details": (snapshot, input) => core.parseDetailsSnapshot(snapshot, input.contract),
        "scheduling.confirmation": (snapshot, input) => core.parseConfirmationSnapshot(snapshot, input.contract),
      }});
    }
    for (const name of fixtureFiles) {
      const bundle = JSON.parse(await readFile(new URL(`fixtures/${name}`, directory), "utf8"));
      for (const fixture of bundle.fixtures || []) {
        const recognizer = pack.state_recognizers.find((candidate) => candidate.state === fixture.expected_state);
        assert.ok(recognizer, `${pack.provider}/${fixture.name}: recognizer exists`);
        assert.deepEqual(fixture.matched_predicates, recognizer.predicates.map(
          (predicate, index) => `${recognizer.state}:${predicate.kind}:${index}`,
        ), `${fixture.name}: predicate evidence names are exact`);
        assert.ok(fixture.surface, `${fixture.name}: sanitized recognizer surface is required`);
        const recognition = plain(context.WindowPackRecognize.recognize(recognizer, fixture.surface, pack.pattern_library));
        assert.equal(recognition.recognized, true, `${fixture.name}: runtime recognizer remains stable`);
        assert.equal(recognition.matchedPredicates.every(Boolean), true, `${fixture.name}: every runtime predicate matched`);
        const facts = interpreter
          ? plain(interpreter.interpret(fixture.expected_state, fixture.snapshot, {
            contract: bundle.contract, selected: bundle.selected, rate: bundle.rate,
          }))
          : plain(context.WindowPackExtract.extract(
            pack.extraction.filter((rule) => rule.state === fixture.expected_state),
            fixture.surface,
            pack.pattern_library,
          ));
        assert.deepEqual(facts, fixture.expected_facts, `${fixture.name}: facts remain stable`);
        const actionable = interpreter ? ("eligible" in facts ? facts.eligible === true : facts.recognized === true) : recognition.recognized;
        assert.equal(actionable, fixture.expect_actionable, `${fixture.name}: actionability remains stable`);
        replayed += 1;
        replayedProviders.add(pack.provider);
      }
    }
  }
  assert.ok(replayed >= 10);
  assert.ok(replayedProviders.size >= 3);
});
