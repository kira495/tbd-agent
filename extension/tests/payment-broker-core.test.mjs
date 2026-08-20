import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../lib/payment-broker-core.js", import.meta.url), "utf8");
const context = vm.createContext({ console });
context.self = context;
context.globalThis = context;
vm.runInContext(source, context);
const Core = context.WindowPaymentBrokerScaffold;

const input = {
  instrumentBinding: "paybnd_12345678-1234-1234-1234-123456789abc",
  intentId: "intent-payment-fixture",
  effectId: "effect:payment:fixture-001",
  spendCeilingMinor: 15000000,
  currency: "INR",
  effectCategory: "reservation_payment",
  reconciliationMethod: "provider_reference_lookup",
};

test("defines an opaque intent-bounded payment contract and reconciliation hook", () => {
  const contract = Core.material(input);
  assert.equal(contract.manifestEnabled, false);
  assert.equal(contract.spendCeilingMinor, 15000000);
  assert.equal(contract.effectCategory, "reservation_payment");
  const reconciliation = Core.reconcile(input, { reason: "fixture connector is disabled" });
  assert.equal(reconciliation.status, "unknown");
  assert.equal(reconciliation.retryAllowed, false);
  assert.equal(reconciliation.hook, "provider_reference_lookup");
});

test("fails closed whenever instrument resolution is invoked", () => {
  assert.throws(() => Core.resolve(input), /architecture-only|disabled/i);
  assert.throws(() => Core.material({ ...input, spendCeilingMinor: -1 }), /spend ceiling/i);
  assert.throws(() => Core.material({ ...input, instrumentBinding: "4111111111111111" }), /opaque instrument/i);
});
