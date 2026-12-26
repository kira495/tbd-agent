import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const context = vm.createContext({ console, URL });
context.self = context;
context.globalThis = context;
vm.runInContext(await readFile(new URL("../lib/verticals/scheduling-core.js", import.meta.url), "utf8"), context);
const pack = JSON.parse(await readFile(new URL("../../packs/calendly.com/appointment.schedule.v1/pack.json", import.meta.url), "utf8"));
const fixtures = JSON.parse(await readFile(new URL("../../packs/calendly.com/appointment.schedule.v1/fixtures/recorded.json", import.meta.url), "utf8"));
const core = context.WindowSchedulingCore.create({ allowedOrigins: pack.scope.allowed_origins, currency: pack.limits.currencies[0] });

test("scheduling vertical proves exact slot, timezone, and free price", () => {
  const slot = fixtures.fixtures.find((item) => item.expected_state === "slot_selection");
  assert.deepEqual(JSON.parse(JSON.stringify(core.parseSlotSnapshot(slot.snapshot, fixtures.contract))), slot.expected_facts);
  assert.equal(core.evaluateSlot(fixtures.contract, { ...slot.snapshot.payload, startAt: "2026-10-20T10:00:00.000Z" }).eligible, false);
  assert.equal(core.evaluateSlot(fixtures.contract, { ...slot.snapshot.payload, totalPrice: 1 }).eligible, false);
  assert.equal(core.originAllowed("https://calendly.com/events"), true);
  assert.equal(core.originAllowed("https://evil.example/events"), false);
});
