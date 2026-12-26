import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../lib/reservation-servicing-core.js", import.meta.url), "utf8");
const context = vm.createContext({ console });
context.self = context;
context.globalThis = context;
vm.runInContext(source, context);
const Core = context.WindowReservationServicingCore.create({
  action: "reservation.service.observe.v1",
  boundary: "exact_reservation_status",
  lookupMethod: "reference_lookup",
  currencies: ["INR"],
});
const digest = (character) => `sha256:${character.repeat(64)}`;
const input = {
  logicalEffectId: "effect:reservation-1", reservationProofDigest: digest("a"), termsDigest: digest("b"), providerReference: "BDC-123",
  accountHandle: "account_12345678-1234-1234-1234-123456789abc", propertyId: "property-1", rateId: "rate-1",
  checkIn: "2026-10-12", checkOut: "2026-10-15", currency: "INR", totalPrice: 150000,
  cancellationCutoff: "2026-10-10T18:00:00+09:00", maximumCancellationLiability: 75000,
  paymentTiming: "pay_at_property", serviceUntil: "2026-11-15T00:00:00.000Z",
};
const exact = {
  authoritative: true, providerReference: input.providerReference, propertyId: input.propertyId, rateId: input.rateId,
  checkIn: input.checkIn, checkOut: input.checkOut, currency: input.currency, totalPrice: input.totalPrice, proofDigest: digest("d"),
};

test("proves an exact active reservation and bounded cancellation exposure", () => {
  const plan = Core.createPlan(input, digest("c"), Date.parse("2026-08-20T20:00:00Z"));
  const active = Core.classify(plan, { ...exact, status: "active", currentCancellationLiability: 0 }, Date.parse("2026-09-01T00:00:00Z"));
  assert.equal(active.status, "active");
  assert.equal(active.canCancelWithoutPenalty, true);
  assert.equal(Core.classify(plan, { ...exact, status: "active", currentCancellationLiability: 80000 }, Date.parse("2026-10-11T00:00:00Z")).status, "ambiguous");
});

test("accepts exact cancellation and refund proof without authorizing cancellation", () => {
  const plan = Core.createPlan(input, digest("c"), Date.parse("2026-08-20T20:00:00Z"));
  const cancelled = Core.classify(plan, { ...exact, status: "cancelled", cancellationReference: "CAN-123", refundAmount: 25000, refundStatus: "pending" }, Date.parse("2026-10-09T00:00:00Z"));
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.cancellationReference, "CAN-123");
  assert.equal(cancelled.refundStatus, "pending");
});

test("fails closed on drift, raw identity, principal gates, and expired coverage", () => {
  const plan = Core.createPlan(input, digest("c"), Date.parse("2026-08-20T20:00:00Z"));
  assert.equal(Core.classify(plan, { ...exact, status: "active", totalPrice: 160000, currentCancellationLiability: 0 }, Date.parse("2026-09-01T00:00:00Z")).status, "ambiguous");
  assert.equal(Core.classify(plan, { challengeRequired: true }, Date.parse("2026-09-01T00:00:00Z")).status, "needs_principal");
  assert.equal(Core.classify(plan, {}, Date.parse("2026-09-01T00:00:00Z")).status, "pending");
  assert.throws(() => Core.classify(plan, { ...exact, email: "ada@example.com" }, Date.parse("2026-09-01T00:00:00Z")), /forbidden/);
  assert.equal(Core.classify(plan, exact, Date.parse("2026-11-16T00:00:00Z")).status, "coverage_ended");
});
