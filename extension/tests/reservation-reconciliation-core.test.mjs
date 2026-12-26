import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../lib/reservation-reconciliation-core.js", import.meta.url), "utf8");
const context = vm.createContext({ console });
context.self = context;
context.globalThis = context;
vm.runInContext(source, context);
const Core = context.WindowReservationReconciliationCore.create({
  action: "reservation.reconcile.v1",
  boundary: "exact_effect_lookup",
  method: "reference_lookup",
  provider: "provider.example",
  capability: "task.execute.v1",
  currencies: ["INR"],
});
const digest = (character) => `sha256:${character.repeat(64)}`;
const input = {
  logicalEffectId: "effect:reservation-1", requestDigest: digest("a"), provider: "provider.example", capability: "task.execute.v1",
  accountHandle: "account_12345678-1234-1234-1234-123456789abc", propertyId: "property-1", rateId: "rate-1",
  checkIn: "2026-10-12", checkOut: "2026-10-15", currency: "INR", totalPrice: 150000,
  submittedAt: "2026-08-20T20:00:00.000Z", nonCommitNotBefore: "2026-08-20T20:05:00.000Z",
};
const confirmed = {
  authoritative: true, status: "confirmed", logicalEffectId: input.logicalEffectId, providerReference: "BDC-123",
  propertyId: input.propertyId, rateId: input.rateId, checkIn: input.checkIn, checkOut: input.checkOut,
  currency: input.currency, totalPrice: input.totalPrice, proofDigest: digest("c"),
};

test("accepts only an authoritative confirmation matching the exact logical effect", () => {
  const query = Core.createQuery(input, digest("b"), Date.parse(input.submittedAt));
  const result = Core.classify(query, confirmed, Date.parse("2026-08-20T20:01:00.000Z"));
  assert.equal(result.status, "committed");
  assert.equal(result.providerReference, "BDC-123");
});

test("keeps mismatched, multiple, and unrecognized provider results ambiguous", () => {
  const query = Core.createQuery(input, digest("b"), Date.parse(input.submittedAt));
  assert.equal(Core.classify(query, { ...confirmed, totalPrice: 160000 }, Date.parse("2026-08-20T20:01:00.000Z")).status, "ambiguous");
  assert.equal(Core.classify(query, { authoritative: true, status: "multiple" }, Date.parse("2026-08-20T20:01:00.000Z")).status, "ambiguous");
  assert.equal(Core.classify(query, { authoritative: true, status: "mystery" }, Date.parse("2026-08-20T20:01:00.000Z")).status, "ambiguous");
});

test("requires a complete elapsed lookup window before proving non-commit", () => {
  const query = Core.createQuery(input, digest("b"), Date.parse(input.submittedAt));
  const notFound = { authoritative: true, status: "not_found", scopeLogicalEffectId: input.logicalEffectId, checkedThrough: "2026-08-20T20:05:00.000Z", proofDigest: digest("d") };
  assert.equal(Core.classify(query, notFound, Date.parse("2026-08-20T20:04:00.000Z")).status, "pending");
  assert.equal(Core.classify(query, { ...notFound, checkedThrough: "2026-08-20T20:04:59.000Z" }, Date.parse("2026-08-20T20:06:00.000Z")).status, "pending");
  assert.equal(Core.classify(query, notFound, Date.parse("2026-08-20T20:06:00.000Z")).status, "non_commit");
});

test("routes principal challenges and rejects raw identity or expired lookup authority", () => {
  const query = Core.createQuery(input, digest("b"), Date.parse(input.submittedAt));
  assert.equal(Core.classify(query, { challengeRequired: true }, Date.parse("2026-08-20T20:01:00.000Z")).status, "needs_principal");
  assert.throws(() => Core.createQuery({ ...input, email: "ada@example.com" }, digest("b"), 0), /forbidden/);
  assert.throws(() => Core.classify(query, { ...confirmed, phone: "+919876543210" }, Date.parse("2026-08-20T20:01:00.000Z")), /forbidden/);
  assert.equal(Core.classify(query, confirmed, Date.parse(query.expiresAt) + 1).status, "ambiguous");
});
