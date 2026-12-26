import assert from "node:assert/strict";
import test from "node:test";

import { createAttendedProfileBroker } from "../attended-profile-broker.mjs";

const scope = {
  fields: ["name", "email"],
  origin: "https://calendly.com",
  purpose: "appointment.schedule.v1/attendee_details",
  action: "attendee.profile.disclose.v1",
};
const authorizationDigest = `sha256:${"a".repeat(64)}`;

test("attended profile broker reviews opaquely and releases exact values once", () => {
  const broker = createAttendedProfileBroker({ name: "Ada Fixture", email: "ada@example.test", ignored: "not released" }, { now: 1_000, ttlMs: 60_000 });
  const review = broker.review(scope);
  assert.deepEqual(review.fields, ["name", "email"]);
  assert.equal(JSON.stringify(review).includes("Ada Fixture"), false);
  assert.equal(JSON.stringify(review).includes("ada@example.test"), false);
  const released = broker.release({ ...scope, ...review, authorizationDigest }, 2_000);
  assert.deepEqual(released.values, { name: "Ada Fixture", email: "ada@example.test" });
  assert.equal(released.receipt.useCount, 1);
  assert.equal(JSON.stringify(released.receipt).includes("Ada Fixture"), false);
  assert.throws(() => broker.release({ ...scope, ...review, authorizationDigest }, 2_001), /already used/i);
});

test("attended profile broker rejects expiry and any purpose, origin, action, field, or handle drift", () => {
  const expired = createAttendedProfileBroker({ name: "Ada", email: "ada@example.test" }, { now: 1_000, ttlMs: 10_000 });
  const expiredReview = expired.review(scope);
  assert.throws(() => expired.release({ ...scope, ...expiredReview, authorizationDigest }, 11_000), /expired/i);

  for (const mutation of [
    { purpose: "other" },
    { origin: "https://example.com" },
    { action: "other.action.v1" },
    { fields: ["email", "name"] },
    { profileHandle: "profile:other" },
  ]) {
    const broker = createAttendedProfileBroker({ name: "Ada", email: "ada@example.test" }, { now: 1_000, ttlMs: 60_000 });
    const review = broker.review(scope);
    assert.throws(() => broker.release({ ...scope, ...review, ...mutation, authorizationDigest }, 2_000), /scope changed/i);
  }
});
