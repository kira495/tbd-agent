import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../lib/reservation-core.js", import.meta.url), "utf8");
const context = vm.createContext({ console });
context.self = context;
context.globalThis = context;
vm.runInContext(source, context);
const Core = context.WindowReservationCore.create({
  action: "reservation.submit.v1",
  boundary: "single_final_submit",
  currencies: ["INR"],
});
const digest = (character) => `sha256:${character.repeat(64)}`;
const input = {
  logicalEffectId: "effect:reservation-1", intentDigest: digest("a"), checkoutProofDigest: digest("b"), profileDisclosureDigest: digest("c"), termsDigest: digest("d"),
  propertyId: "property-1", propertyName: "A Hotel", rateId: "rate-1", roomName: "King room", checkIn: "2026-10-12", checkOut: "2026-10-15",
  currency: "INR", totalPrice: 165005, cancellationCutoff: "2026-10-10T18:00:00+09:00", cancellationLiability: 82503,
  paymentTiming: "pay_at_property", reconciliationMethod: "booking_account_reservations", profileHandle: "profile_12345678-1234-1234-1234-123456789abc",
};

test("binds final reservation authority to checkout proof, disclosure, terms, liability, and reconciliation", () => {
  const challenge = Core.createChallenge(input, digest("e"), "nonce-1", 0);
  assert.equal(challenge.action, "reservation.submit.v1");
  assert.equal(challenge.boundary, "single_final_submit");
  assert.equal(challenge.summary.totalPrice, 165005);
  assert.equal(challenge.summary.cancellationLiability, 82503);
  assert.equal(Core.validateResponse(challenge, { accepted: true, digest: digest("e"), nonce: "nonce-1" }, digest("e"), input.profileHandle, 1).valid, true);
});

test("rejects changed terms, profile, nonce, expiry, reuse, and implicit acceptance", () => {
  const challenge = Core.createChallenge(input, digest("e"), "nonce-1", 0);
  assert.equal(Core.validateResponse(challenge, { accepted: true, digest: digest("e"), nonce: "nonce-1" }, digest("f"), input.profileHandle, 1).valid, false);
  assert.equal(Core.validateResponse(challenge, { accepted: true, digest: digest("e"), nonce: "bad" }, digest("e"), input.profileHandle, 1).valid, false);
  assert.equal(Core.validateResponse(challenge, { accepted: false, digest: digest("e"), nonce: "nonce-1" }, digest("e"), input.profileHandle, 1).valid, false);
  assert.equal(Core.validateResponse(challenge, { accepted: true, digest: digest("e"), nonce: "nonce-1" }, digest("e"), "profile_changed", 1).valid, false);
  assert.equal(Core.validateResponse(challenge, { accepted: true, digest: digest("e"), nonce: "nonce-1" }, digest("e"), input.profileHandle, Core.CHALLENGE_TTL_MS + 1).valid, false);
  assert.equal(Core.validateResponse({ ...challenge, usedAt: new Date(1).toISOString() }, { accepted: true, digest: digest("e"), nonce: "nonce-1" }, digest("e"), input.profileHandle, 1).valid, false);
  assert.throws(() => Core.material({ ...input, reconciliationMethod: "" }), /missing reconciliationMethod/);
});
