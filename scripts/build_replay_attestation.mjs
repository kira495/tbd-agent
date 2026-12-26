#!/usr/bin/env node
/** Build reviewed re-promotion material from a fixed pack and captured fixtures. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import vm from "node:vm";

import { promotionEvidenceRequirements, replayReport } from "../deploy/booking-api/replay-promotion.mjs";

const require = createRequire(import.meta.url);
const Ajv = require("../web/node_modules/ajv");
let replayContextPromise;
let schemaValidatorsPromise;

function digest(value) {
  const stableJson = (item) => {
    if (Array.isArray(item)) return `[${item.map(stableJson).join(",")}]`;
    if (item && typeof item === "object") return `{${Object.keys(item).sort().map((key) => `${JSON.stringify(key)}:${stableJson(item[key])}`).join(",")}}`;
    return JSON.stringify(item);
  };
  return `sha256:${createHash("sha256").update(stableJson(value)).digest("hex")}`;
}

async function replayContext() {
  if (!replayContextPromise) replayContextPromise = (async () => {
    const context = vm.createContext({ console, structuredClone, URL });
    context.self = context;
    context.globalThis = context;
    for (const path of [
      "../extension/lib/site-pack-core.js",
      "../extension/lib/verticals/lodging-core.js",
      "../extension/lib/verticals/scheduling-core.js",
      "../extension/lib/pack-interpreter-core.js",
      "../packs/runtime/recognize.js",
      "../packs/runtime/extract.js",
    ]) {
      vm.runInContext(await readFile(new URL(path, import.meta.url), "utf8"), context, { filename: path });
    }
    return context;
  })();
  return replayContextPromise;
}

async function schemaValidators() {
  if (!schemaValidatorsPromise) schemaValidatorsPromise = (async () => {
    const [packSchema, snapshotSchema] = await Promise.all([
      readFile(new URL("../packs/schemas/site-pack.schema.json", import.meta.url), "utf8"),
      readFile(new URL("../packs/schemas/page-snapshot.schema.json", import.meta.url), "utf8"),
    ]).then((values) => values.map(JSON.parse));
    const ajv = new Ajv({ allErrors: true, strict: false });
    return {
      ajv,
      pack: ajv.compile(packSchema),
      snapshot: ajv.compile(snapshotSchema),
    };
  })();
  return schemaValidatorsPromise;
}

function interpreterFor(context, pack) {
  if (pack.vertical === "lodging") {
    const core = context.WindowLodgingCore.create({
      provider: pack.provider,
      capability: pack.capability,
      currencies: pack.limits.currencies,
      allowedOrigins: pack.scope.allowed_origins,
      maxRooms: pack.limits.max_rooms,
      maxNights: pack.limits.max_nights,
      checkoutPath: pack.vertical_config.checkout_path,
      requiredFields: pack.vertical_config.required_fields,
      patterns: pack.vertical_config.patterns,
    });
    return context.WindowPackInterpreterCore.create({ pack, primitives: {
      "lodging.search_card": (snapshot, input) => core.parseSearchCardSnapshot(snapshot, input.contract),
      "lodging.rate_with_exclusions": (snapshot, input) => core.parseRateSnapshot(snapshot, input.contract),
      "lodging.checkout_context": (snapshot, input) => core.parseCheckoutSnapshot(snapshot, input.contract, input.selected, input.rate),
      "lodging.final_review": (snapshot, input) => core.parseFinalReviewSnapshot(snapshot, input.contract, input.selected, input.rate),
      "lodging.reservation_result": (snapshot, input) => core.parseReservationResultSnapshot(snapshot, input.contract, input.selected, input.rate),
    } });
  }
  if (pack.vertical === "scheduling") {
    const core = context.WindowSchedulingCore.create({
      allowedOrigins: pack.scope.allowed_origins,
      currency: pack.limits.currencies[0],
    });
    return context.WindowPackInterpreterCore.create({ pack, primitives: {
      "scheduling.event": (snapshot) => core.parseEventSnapshot(snapshot),
      "scheduling.slot": (snapshot, input) => core.parseSlotSnapshot(snapshot, input.contract),
      "scheduling.details": (snapshot, input) => core.parseDetailsSnapshot(snapshot, input.contract),
      "scheduling.confirmation": (snapshot, input) => core.parseConfirmationSnapshot(snapshot, input.contract),
    } });
  }
  return null;
}

function matchedPredicateNames(fixture, recognizer) {
  const expected = recognizer.predicates.map((predicate, index) => `${recognizer.state}:${predicate.kind}:${index}`);
  return isDeepStrictEqual(fixture.matched_predicates, expected);
}

function recognitionSurface(fixture, interpreter) {
  if (fixture.surface) return fixture.surface;
  if (!interpreter) return null;
  const evidence = fixture.snapshot?.payload?.recognition;
  if (!evidence) return null;
  return {
    url: fixture.snapshot.url,
    title: fixture.snapshot.title,
    text: fixture.snapshot.payload.bodyText || "",
    selectors: evidence.selectors,
    values: {},
  };
}

function snapshotRecognitionMatches(fixture, recognizer, recognition) {
  const evidence = fixture.snapshot?.payload?.recognition;
  if (!evidence) return true;
  const selectors = Array.from(new Set(recognizer.predicates
    .filter((predicate, index) => predicate.selector && recognition.matchedPredicates[index])
    .map((predicate) => predicate.selector)));
  return isDeepStrictEqual(evidence.matchedPredicates, recognition.matchedPredicates)
    && isDeepStrictEqual(evidence.selectors, selectors);
}

export async function replayFixtureBundle(pack, bundle) {
  const validators = await schemaValidators();
  if (!validators.pack(pack)) throw new Error(`fixed pack is not schema-valid: ${validators.ajv.errorsText(validators.pack.errors)}`);
  if (bundle?.provider !== pack.provider || bundle?.capability !== pack.capability) throw new Error("fixture bundle does not target the fixed pack capability");
  for (const fixture of bundle.fixtures || []) {
    if (!validators.snapshot(fixture.snapshot)) throw new Error(`${fixture.name || "fixture"} snapshot is not schema-valid: ${validators.ajv.errorsText(validators.snapshot.errors)}`);
  }
  const context = await replayContext();
  context.WindowSitePackCore.validateSemantics(pack);
  const interpreter = interpreterFor(context, pack);
  const results = [];
  for (const fixture of bundle.fixtures || []) {
    const recognizer = pack.state_recognizers.find((candidate) => candidate.state === fixture.expected_state);
    const surface = recognitionSurface(fixture, interpreter);
    let reason = null;
    if (!recognizer) reason = "recognizer_missing";
    else if (!matchedPredicateNames(fixture, recognizer)) reason = "predicate_evidence_incomplete";
    else if (!surface) reason = "recognition_surface_missing";
    let recognition = { recognized: false };
    if (!reason) recognition = context.WindowPackRecognize.recognize(recognizer, surface, pack.pattern_library);
    if (!reason && recognition.recognized !== true) reason = "recognition_failed";
    if (!reason && !snapshotRecognitionMatches(fixture, recognizer, recognition)) reason = "recognition_evidence_changed";
    let facts = null;
    if (!reason) {
      facts = interpreter
        ? interpreter.interpret(fixture.expected_state, fixture.snapshot, {
          contract: bundle.contract, selected: bundle.selected, rate: bundle.rate,
        })
        : context.WindowPackExtract.extract(
          pack.extraction.filter((rule) => rule.state === fixture.expected_state),
          surface,
          pack.pattern_library,
        );
      if (!isDeepStrictEqual(structuredClone(facts), fixture.expected_facts)) reason = "facts_changed";
    }
    if (!reason) {
      const actionable = interpreter
        ? ("eligible" in facts ? facts.eligible === true : facts.recognized === true)
        : recognition.recognized === true;
      if (actionable !== fixture.expect_actionable) reason = "actionability_changed";
    }
    results.push(Object.freeze({
      name: fixture.name,
      snapshotDigest: digest(fixture.snapshot),
      fixtureDigest: digest(fixture),
      passed: reason === null,
      ...(reason ? { reason } : {}),
    }));
  }
  return Object.freeze(results);
}

export async function buildReplayRelease({ pack, fixtureBundle, pause, evidence }) {
  const capabilityKey = `${pack.provider}/${pack.capability}`;
  assert.equal(pause?.status, "paused", "the source capability must be paused");
  assert.equal(pause?.key, capabilityKey, "the pause must target the fixed pack capability");
  assert.match(String(pause?.failingSnapshotDigest || ""), /^sha256:[a-f0-9]{64}$/, "the pause must contain a failing snapshot digest");
  assert.notEqual(pack.adapter_version, pause.adapterVersion, "the fixed pack must have a new adapter version");
  assert.equal(pack.promotion.level, pause.promotionLevel, "the fixed pack must retain the paused promotion level");
  const missing = promotionEvidenceRequirements(pause.promotionLevel).filter((name) => evidence?.[name] !== true);
  assert.deepEqual(missing, [], `promotion evidence is missing or failed: ${missing.join(", ")}`);

  const fixtures = await replayFixtureBundle(pack, fixtureBundle);
  assert.ok(fixtures.length, "at least one captured replay fixture is required");
  assert.equal(fixtures.every((fixture) => fixture.passed), true, "every captured fixture must replay green");
  assert.equal(fixtures.some((fixture) => fixture.snapshotDigest === pause.failingSnapshotDigest), true, "the replay must include the exact paused failing snapshot");

  const report = replayReport({
    capabilityKey,
    pausedAdapterVersion: pause.adapterVersion,
    adapterVersion: pack.adapter_version,
    promotionLevel: pause.promotionLevel,
    failingSnapshotDigest: pause.failingSnapshotDigest,
    fixtures,
    evidence,
  });
  const packAttestation = Object.freeze({
    from_adapter_version: pause.adapterVersion,
    adapter_version: pack.adapter_version,
    promotion_level: pause.promotionLevel,
    failing_snapshot_digest: pause.failingSnapshotDigest,
    report_digest: report.reportDigest,
  });
  return Object.freeze({ schemaVersion: "1.0", report, packAttestation });
}

function parseArguments(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    if (!key?.startsWith("--") || !argv[index + 1]) throw new Error("arguments must be --name value pairs");
    values[key.slice(2)] = argv[index + 1];
  }
  for (const name of ["pack", "fixtures", "pause", "evidence", "output"]) if (!values[name]) throw new Error(`--${name} is required`);
  return values;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const paths = parseArguments(process.argv.slice(2));
  const [pack, fixtureBundle, pause, evidence] = await Promise.all(
    [paths.pack, paths.fixtures, paths.pause, paths.evidence].map(async (path) => JSON.parse(await readFile(path, "utf8"))),
  );
  const release = await buildReplayRelease({ pack, fixtureBundle, pause, evidence });
  await writeFile(paths.output, `${JSON.stringify(release, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  console.log(JSON.stringify({ output: paths.output, reportDigest: release.report.reportDigest, packAttestation: release.packAttestation }, null, 2));
}
