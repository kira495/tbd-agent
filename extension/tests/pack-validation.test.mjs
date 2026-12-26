import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { loadBookingLodgingCore } from "./helpers/lodging-core.mjs";

const require = createRequire(import.meta.url);
const Ajv = require("../../web/node_modules/ajv");
const schema = JSON.parse(await readFile(new URL("../../packs/schemas/site-pack.schema.json", import.meta.url), "utf8"));
const packRoot = new URL("../../packs/", import.meta.url);
const packPaths = [];
for (const provider of await readdir(packRoot, { withFileTypes: true })) {
  if (!provider.isDirectory() || provider.name === "schemas") continue;
  for (const capability of await readdir(new URL(`${provider.name}/`, packRoot), { withFileTypes: true })) {
    if (capability.isDirectory()) packPaths.push(new URL(`${provider.name}/${capability.name}/pack.json`, packRoot));
  }
}

const context = vm.createContext({ console, structuredClone, URL });
context.self = context;
context.globalThis = context;
for (const file of ["site-pack-core.js", "capability-runtime.js"]) {
  vm.runInContext(await readFile(new URL(`../lib/${file}`, import.meta.url), "utf8"), context, { filename: file });
}
for (const file of ["cross-check.js", "step-engine.js"]) {
  vm.runInContext(await readFile(new URL(`../../packs/runtime/${file}`, import.meta.url), "utf8"), context, { filename: file });
}
vm.runInContext(await readFile(new URL("../packs/booking.js", import.meta.url), "utf8"), context, { filename: "booking.js" });
vm.runInContext(await readFile(new URL("../packs/calendly.js", import.meta.url), "utf8"), context, { filename: "calendly.js" });
const Lodging = await loadBookingLodgingCore(context);
const plain = (value) => JSON.parse(JSON.stringify(value));
const bookingPackPath = packPaths.find((path) => path.pathname.includes("/booking.com/"));
const calendlyPackPath = packPaths.find((path) => path.pathname.includes("/calendly.com/"));

test("every checked-in pack passes schema, semantic, and runtime validation", async () => {
  const ajv = new Ajv({ allErrors: true, strict: false });
  const validate = ajv.compile(schema);
  assert.ok(packPaths.length >= 1);
  for (const path of packPaths) {
    const pack = JSON.parse(await readFile(path, "utf8"));
    assert.equal(validate(pack), true, `${path.pathname}: ${ajv.errorsText(validate.errors)}`);
    context.WindowSitePackCore.validateSemantics(pack);
    const manifest = context.WindowSitePackCore.toManifest(pack, { interpreter: "legacy_adapter" });
    assert.doesNotThrow(() => context.WindowCapabilityRuntime.validateManifest(manifest));
  }
});

test("the extension projection is generated exactly from the checked-in Booking pack", async () => {
  const pack = JSON.parse(await readFile(bookingPackPath, "utf8"));
  const expected = context.WindowSitePackCore.toManifest(pack, {
    interpreter: "legacy_adapter",
    packPath: "packs/booking.com/hotel.search_and_book.v1/pack.json",
  });
  assert.deepEqual(plain(context.WindowBookingPack), pack);
  assert.deepEqual(plain(context.WindowBookingCapabilityManifest), plain(expected));
});

test("the extension projection is generated exactly from the checked-in Calendly pack", async () => {
  const pack = JSON.parse(await readFile(calendlyPackPath, "utf8"));
  const expected = context.WindowSitePackCore.toManifest(pack, {
    interpreter: "generic",
    packPath: "packs/calendly.com/appointment.schedule.v1/pack.json",
  });
  assert.deepEqual(plain(context.WindowCalendlyPack), pack);
  assert.deepEqual(plain(context.WindowCalendlyCapabilityManifest), plain(expected));
});

test("pack replay attestations bind a prior release to the current release without changing promotion level", async () => {
  const pack = JSON.parse(await readFile(bookingPackPath, "utf8"));
  pack.promotion.replay_attestations = [{
    from_adapter_version: "1.1.0",
    adapter_version: pack.adapter_version,
    promotion_level: pack.promotion.level,
    failing_snapshot_digest: `sha256:${"a".repeat(64)}`,
    report_digest: `sha256:${"b".repeat(64)}`,
  }];
  const manifest = context.WindowSitePackCore.toManifest(pack, { interpreter: "generic" });
  assert.deepEqual(plain(manifest.replayAttestations), [{
    fromAdapterVersion: "1.1.0",
    adapterVersion: pack.adapter_version,
    promotionLevel: pack.promotion.level,
    failingSnapshotDigest: `sha256:${"a".repeat(64)}`,
    reportDigest: `sha256:${"b".repeat(64)}`,
  }]);
  assert.doesNotThrow(() => context.WindowCapabilityRuntime.validateManifest(manifest));

  const sameVersion = structuredClone(pack);
  sameVersion.promotion.replay_attestations[0].from_adapter_version = pack.adapter_version;
  assert.throws(() => context.WindowSitePackCore.validateSemantics(sameVersion), /version change/i);
  const elevated = structuredClone(pack);
  elevated.promotion.replay_attestations[0].promotion_level = "serviced";
  assert.throws(() => context.WindowSitePackCore.validateSemantics(elevated), /retained promotion level/i);
});

test("pack URL rules reproduce the legacy bounded search URL", async () => {
  const pack = JSON.parse(await readFile(bookingPackPath, "utf8"));
  const contract = {
    provider: "booking.com", capability: "hotel.search_and_book.v1", ready: true, validationErrors: [],
    destination: "Tokyo", area: "Shinjuku", checkIn: "2026-10-12", checkOut: "2026-10-15", nights: 3,
    adults: 2, rooms: 1, currency: "INR", maxNightly: 60000, maxTotal: 180000, minStars: 4, minRating: 8.5,
    requireBreakfast: true, requireFreeCancellation: true, requirePayAtProperty: true, authority: "complete_best_match",
  };
  const packed = context.WindowSitePackCore.buildUrl(pack, "search", contract, { offset: 25 });
  const legacy = Lodging.buildSearchUrl(contract, 25);
  assert.equal(packed, legacy);
});

test("Calendly opens only the exact contract-bound event URL", async () => {
  const pack = JSON.parse(await readFile(calendlyPackPath, "utf8"));
  const exact = context.WindowSitePackCore.buildUrl(pack, "event", {
    eventUrl: "https://calendly.com/window-test/product-consultation?month=2026-10#slot",
  });
  assert.equal(exact, "https://calendly.com/window-test/product-consultation?month=2026-10");
  assert.throws(() => context.WindowSitePackCore.buildUrl(pack, "event", {
    eventUrl: "https://evil.example/window-test/product-consultation",
  }), /outside the pack origin scope/i);
  assert.throws(() => context.WindowSitePackCore.buildUrl(pack, "event", {
    eventUrl: "https://calendly.com/events",
  }), /path does not match/i);
});

test("Calendly promotion cross-checks require the reviewed date, time, duration, timezone, and free price", async () => {
  const pack = JSON.parse(await readFile(calendlyPackPath, "utf8"));
  const checks = pack.cross_checks.filter((check) => ["slot_identity", "slot_duration", "slot_timezone", "slot_price"].includes(check.id));
  const contextData = {
    requestedStart: "2026-10-20T09:30:00.000Z",
    durationMinutes: 30,
    timezone: "Asia/Kolkata",
    maxTotal: 0,
    patternLibrary: pack.pattern_library,
  };
  assert.equal(context.WindowPackCrossCheck.verify(checks, {
    surfaceText: "October 20, 2026 at 3:00 PM · Asia/Kolkata · 30 minutes · Free",
  }, contextData).valid, true);
  assert.deepEqual(Array.from(context.WindowPackCrossCheck.verify(checks, {
    surfaceText: "October 21, 2026 at 4:00 PM · UTC · INR 500",
  }, contextData).failures), ["slot_identity", "slot_duration", "slot_timezone", "slot_price"]);
  assert.deepEqual(Array.from(context.WindowPackCrossCheck.verify(checks, {
    surfaceText: "October 20, 2026 at 3:00 PM · Asia/Kolkata · 30 minutes · Free",
  }, { ...contextData, maxTotal: 10 }).failures), ["slot_price"]);
});

test("only the attended prepared-promotion override can review the disabled final action", async () => {
  const pack = JSON.parse(await readFile(calendlyPackPath, "utf8"));
  const engine = context.WindowPackStepEngine.create(pack);
  const actionId = "appointment.schedule.submit.v1";
  assert.throws(() => engine.action(actionId, { confirmed: true }), /disabled/i);
  assert.throws(() => engine.action(actionId, { promotionCandidate: true }), /confirmation/i);
  const reviewed = engine.action(actionId, { promotionCandidate: true, confirmed: true });
  assert.equal(reviewed.promotionCandidate, true);
  const missingGuard = structuredClone(pack);
  missingGuard.guards = missingGuard.guards.filter((guard) => guard !== "stop_before_submit");
  assert.throws(() => context.WindowPackStepEngine.create(missingGuard).action(actionId, {
    promotionCandidate: true,
    confirmed: true,
  }), /disabled/i);
});

test("attended proof semantics bind declared states to one deterministic provider reference", async () => {
  const pack = JSON.parse(await readFile(calendlyPackPath, "utf8"));
  const missingDeclaration = structuredClone(pack);
  delete missingDeclaration.proof.attended;
  assert.throws(() => context.WindowSitePackCore.validateSemantics(missingDeclaration), /attended success proof/i);

  const wrongState = structuredClone(pack);
  wrongState.proof.attended.confirmed_state = "not_a_state";
  assert.throws(() => context.WindowSitePackCore.validateSemantics(wrongState), /not recognized/i);

  const missingReference = structuredClone(pack);
  missingReference.proof.attended.provider_reference_field = "missing";
  assert.throws(() => context.WindowSitePackCore.validateSemantics(missingReference), /exactly one declared provider-reference/i);

  const fallbackReference = structuredClone(pack);
  fallbackReference.extraction.find((rule) => rule.field === "confirmation").authority_source = "llm_fallback";
  assert.throws(() => context.WindowSitePackCore.validateSemantics(fallbackReference), /deterministic and pattern-bound/i);
});

test("rate exclusion math is replayable from schema-valid pack pattern references", async () => {
  const pack = JSON.parse(await readFile(bookingPackPath, "utf8"));
  const rule = pack.extraction.find((candidate) => candidate.primitive === "lodging.rate_with_exclusions");
  assert.equal(rule.pattern_ref, "localized_money");
  assert.ok(pack.pattern_library.percentage_exclusions);
  const contract = {
    rooms: 1, nights: 3, adults: 2, currency: "INR", maxNightly: 60000, maxTotal: 180000,
    requireBreakfast: true, requireFreeCancellation: true, requirePayAtProperty: true,
  };
  const rate = Lodging.parseRateSnapshot({
    rateId: "rate-exclusion", roomName: "King room", optionText: "1 room · Rs. 150,000",
    policyText: "Breakfast included\nFree cancellation\nNo prepayment needed\nExcluded: 5% VAT, 2% service charge",
  }, contract);
  assert.equal(rate.priceComplete, true);
  assert.equal(rate.totalPrice, 160500);
  assert.equal(rate.eligible, true);
});
