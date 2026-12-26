import assert from "node:assert/strict";
import test from "node:test";

import { consumeHostedProfileRelease } from "../hosted-profile-release.mjs";

const digest = `sha256:${"a".repeat(64)}`;
const request = {
  challengeDigest: digest,
  profileHandle: "profile_exact",
  fields: ["givenName", "familyName", "email", "phone", "countryCode"],
  origin: "https://www.booking.com",
  purpose: "booking.com/hotel.search_and_book.v1",
};

function document() {
  return {
    state: "arming",
    profileHandle: "profile_exact",
    profileCipher: { v: 1, ciphertext: "opaque" },
    profileUsesRemaining: 1,
    disclosureMaterial: {
      action: "guest_profile.disclose.v1",
      boundary: "guest_fields_only",
      providerOrigin: request.origin,
      purpose: request.purpose,
      profileHandle: "profile_exact",
      fields: request.fields,
    },
    disclosureChallenge: {
      action: "guest_profile.disclose.v1",
      boundary: "guest_fields_only",
      digest,
      profileHandle: "profile_exact",
      usedAt: "2026-08-22T05:00:00.000Z",
      expiresAt: "2026-08-22T05:03:00.000Z",
    },
  };
}

test("hosted profile release consumes the encrypted envelope once and persists a value-free receipt", () => {
  const current = document();
  const release = consumeHostedProfileRelease(current, request, Date.parse("2026-08-22T05:01:00.000Z"));
  assert.deepEqual(release.profileCipher, { v: 1, ciphertext: "opaque" });
  assert.equal(release.receipt.useCount, 1);
  assert.match(release.receiptDigest, /^sha256:[a-f0-9]{64}$/);
  assert.equal(current.profileUsesRemaining, 0);
  assert.equal(current.profileCipher, null);
  assert.equal(current.state, "disclosing");
  assert.equal(JSON.stringify(current.profileReleaseReceipt).includes("ciphertext"), false);
  assert.throws(() => consumeHostedProfileRelease(current, request, Date.parse("2026-08-22T05:01:01.000Z")), /release boundary/i);
});

test("hosted profile release rejects state, expiry, and exact-scope drift", () => {
  for (const mutation of [
    { state: "disclosure_authorized" },
    { request: { challengeDigest: `sha256:${"b".repeat(64)}` } },
    { request: { profileHandle: "profile_other" } },
    { request: { fields: ["familyName", "givenName", "email", "phone", "countryCode"] } },
    { request: { origin: "https://example.com" } },
    { request: { purpose: "other" } },
  ]) {
    const current = { ...document(), ...(mutation.state ? { state: mutation.state } : {}) };
    assert.throws(
      () => consumeHostedProfileRelease(current, { ...request, ...(mutation.request || {}) }, Date.parse("2026-08-22T05:01:00.000Z")),
      /release boundary|scope does not match/i,
    );
  }
  assert.throws(
    () => consumeHostedProfileRelease(document(), request, Date.parse("2026-08-22T05:03:00.000Z")),
    /expired/i,
  );
});
