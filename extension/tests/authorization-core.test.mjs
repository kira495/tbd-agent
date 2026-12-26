import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../lib/authorization-core.js", import.meta.url), "utf8");
const context = vm.createContext({ console });
context.self = context;
context.globalThis = context;
vm.runInContext(source, context);
const Core = context.WindowAuthorizationCore.create({
  action: "provider.example/checkout.enter.v1",
  boundary: "checkout_navigation_only",
  currencies: ["INR"],
});

const input = {
  intentDigest: `sha256:${"1".repeat(64)}`,
  propertyId: "property-1",
  propertyName: "A Hotel",
  rateId: "rate-1",
  roomName: "King room",
  currency: "INR",
  totalPrice: 165005,
  checkIn: "2026-10-12",
  checkOut: "2026-10-15",
  adults: 2,
  rooms: 1,
  cancellationPolicy: "Free cancellation before October 10, 2026",
  profileHandle: "profile_1234",
};

test("binds an expiring checkout-navigation challenge to exact reviewed facts", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const challenge = Core.createChallenge(input, digest, "nonce-1", 1000);
  assert.equal(challenge.action, "provider.example/checkout.enter.v1");
  assert.equal(challenge.boundary, "checkout_navigation_only");
  assert.equal(challenge.summary.totalPrice, 165005);
  assert.equal(challenge.profileHandle, "profile_1234");
  assert.equal(Core.validateResponse(challenge, { accepted: true, digest, nonce: "nonce-1" }, digest, "profile_1234", 2000).valid, true);
});

test("rejects a currency outside the configured capability set", () => {
  assert.throws(() => Core.material({ ...input, currency: "USD" }), /allowed|currencies/i);
});

test("rejects price/rate drift, profile changes, expiry, reuse, and missing acceptance", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const challenge = Core.createChallenge(input, digest, "nonce-1", 0);
  assert.equal(Core.validateResponse(challenge, { accepted: true, digest, nonce: "nonce-1" }, `sha256:${"b".repeat(64)}`, "profile_1234", 1).valid, false);
  assert.equal(Core.validateResponse(challenge, { accepted: true, digest, nonce: "nonce-1" }, digest, "profile_changed", 1).valid, false);
  assert.equal(Core.validateResponse(challenge, { accepted: false, digest, nonce: "nonce-1" }, digest, "profile_1234", 1).valid, false);
  assert.equal(Core.validateResponse(challenge, { accepted: true, digest, nonce: "nonce-1" }, digest, "profile_1234", Core.CHALLENGE_TTL_MS + 1).valid, false);
  assert.equal(Core.validateResponse({ ...challenge, usedAt: new Date(1).toISOString() }, { accepted: true, digest, nonce: "nonce-1" }, digest, "profile_1234", 1).valid, false);
});
