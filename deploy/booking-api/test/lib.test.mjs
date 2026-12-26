import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import {
  decryptJson,
  encryptJson,
  newChallenge,
  stableJson,
  validateChallenge,
  validateContract,
  validateProfile,
} from "../lib.mjs";
import { bookingContractPolicy as capabilityPolicy, bookingExecutionPolicy } from "../capability-policy.mjs";

const contract = {
  id: "intent_1",
  digest: "sha256:fixture-contract",
  kind: "hotel",
  provider: "booking.com",
  capability: "hotel.search_and_book.v1",
  ready: true,
  validationErrors: [],
  destination: "Tokyo",
  checkIn: "2026-10-12",
  checkOut: "2026-10-15",
  nights: 3,
  adults: 2,
  rooms: 1,
  currency: "INR",
  maxNightly: 60000,
  maxTotal: 180000,
  minStars: 4,
  minRating: 8.5,
  requireBreakfast: false,
  requireFreeCancellation: true,
  requirePayAtProperty: true,
  authority: "complete_best_match",
  stopAfterSuccess: true,
};

test("validates the promoted fail-closed hotel contract", () => {
  assert.deepEqual(capabilityPolicy.currencies, ["INR"]);
  assert.equal(bookingExecutionPolicy.purpose, "booking.com/hotel.search_and_book.v1/guest_details");
  assert.deepEqual(bookingExecutionPolicy.fields, ["givenName", "familyName", "email", "phone", "countryCode"]);
  assert.equal(bookingExecutionPolicy.reservationAction.id, "hotel.reservation.submit.v1");
  assert.deepEqual(validateContract(contract, capabilityPolicy), []);
  assert.match(validateContract({ ...contract, requirePayAtProperty: false }, capabilityPolicy).join(" "), /pay at property/i);
  assert.match(validateContract({ ...contract, currency: "USD" }, capabilityPolicy).join(" "), /requires one of: INR/i);
  assert.match(validateContract({ ...contract, nights: 2 }, capabilityPolicy).join(" "), /date range and night count/i);
  assert.match(validateContract({ ...contract, stopAfterSuccess: false }, capabilityPolicy).join(" "), /stop after one verified success/i);
});

test("normalizes the exact hosted profile fields", () => {
  const result = validateProfile({ givenName: "Ada", familyName: "Lovelace", phone: "+919876543210", countryCode: "in" });
  assert.deepEqual(result.errors, []);
  assert.equal(result.profile.countryCode, "IN");
  assert.equal(validateProfile({ ...result.profile, phone: "9876543210" }).errors.length, 1);
});

test("encrypts profile data with authenticated encryption", () => {
  const key = randomBytes(32).toString("base64");
  const profile = { givenName: "Ada", familyName: "Lovelace", phone: "+919876543210", countryCode: "IN" };
  const envelope = encryptJson(profile, key);
  assert.notEqual(envelope.ciphertext, JSON.stringify(profile));
  assert.deepEqual(decryptJson(envelope, key), profile);
  assert.throws(() => decryptJson({ ...envelope, ciphertext: envelope.ciphertext.slice(1) }, key));
});

test("binds and consumes exact short-lived confirmation material", () => {
  const material = { summary: { propertyName: "Window Hotel", totalPrice: 120000 }, effect: "one" };
  const challenge = newChallenge({ action: "hotel.reservation.submit.v1", boundary: "single_final_submit", material, profileHandle: "profile_1234567890abcdef", ttlMs: 60000 });
  assert.deepEqual(validateChallenge(challenge, { accepted: true, digest: challenge.digest, nonce: challenge.nonce }, { action: challenge.action, boundary: challenge.boundary }), []);
  assert.match(validateChallenge(challenge, { accepted: true, digest: challenge.digest, nonce: "wrong" }, { action: challenge.action, boundary: challenge.boundary }).join(" "), /nonce/i);
});

test("stable JSON is independent of object insertion order", () => {
  assert.equal(stableJson({ b: 2, a: { d: 4, c: 3 } }), stableJson({ a: { c: 3, d: 4 }, b: 2 }));
});
