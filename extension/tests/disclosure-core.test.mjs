import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../lib/disclosure-core.js", import.meta.url), "utf8");
const context = vm.createContext({ console });
context.self = context;
context.globalThis = context;
vm.runInContext(source, context);
const Core = context.WindowDisclosureCore;
const digest = (character) => `sha256:${character.repeat(64)}`;
const material = {
  effectDigest: digest("a"), providerOrigin: "https://www.booking.com", purpose: "booking.com/hotel.search_and_book.v1",
  profileHandle: "profile_12345678-1234-1234-1234-123456789abc", fields: ["givenName", "familyName", "email", "phone", "countryCode"],
};
const profile = {
  handleId: "12345678-1234-1234-1234-123456789abc", purpose: material.purpose, allowedOrigin: material.providerOrigin, usesRemaining: 1,
  profile: { givenName: "Ada", familyName: "Lovelace", email: "ada@example.com", phone: "+919876543210", countryCode: "IN" },
};

test("releases only reviewed fields once to the exact purpose, origin, effect, and random handle", () => {
  const grant = Core.createGrant(material, digest("b"), 0);
  const result = Core.release(grant, profile, material, 1);
  assert.deepEqual(Object.keys(result.released).sort(), [...Core.ALLOWED_FIELDS].sort());
  assert.equal(result.released.email, "ada@example.com");
  assert.equal(result.grant.usesRemaining, 0);
  assert.equal(result.profileRecord.usesRemaining, 0);
  assert.throws(() => Core.release(result.grant, result.profileRecord, material, 2), /exhausted/);
});

test("rejects field, origin, effect, handle, and expiry drift", () => {
  const grant = Core.createGrant(material, digest("b"), 0);
  assert.throws(() => Core.release(grant, profile, { ...material, fields: ["email"] }, 1), /fields changed/);
  assert.throws(() => Core.release(grant, profile, { ...material, providerOrigin: "https://evil.example" }, 1), /restricted/);
  assert.throws(() => Core.release(grant, profile, { ...material, effectDigest: digest("c") }, 1), /effectDigest changed/);
  assert.throws(() => Core.release(grant, { ...profile, handleId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" }, material, 1), /missing, changed, or already consumed/);
  assert.throws(() => Core.release(grant, profile, material, Core.GRANT_TTL_MS + 1), /expired/);
});
