import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../lib/disclosure-core.js", import.meta.url), "utf8");
const context = vm.createContext({ console, URL });
context.self = context;
context.globalThis = context;
vm.runInContext(source, context);
const Core = context.WindowDisclosureCore.create({
  action: "profile.disclose.v1",
  boundary: "guest_fields_only",
  origin: "https://provider.example",
  purpose: "provider.example/task.execute.v1/guest_details",
  profilePurpose: "provider.example/task.execute.v1",
  fields: ["givenName", "familyName", "email", "phone", "countryCode"],
});
const digest = (character) => `sha256:${character.repeat(64)}`;
const material = {
  effectDigest: digest("a"), providerOrigin: "https://provider.example", purpose: "provider.example/task.execute.v1/guest_details",
  profileHandle: "profile_12345678-1234-1234-1234-123456789abc", fields: ["givenName", "familyName", "email", "phone", "countryCode"],
};
const profile = {
  handleId: "12345678-1234-1234-1234-123456789abc", purpose: "provider.example/task.execute.v1", allowedOrigin: material.providerOrigin, usesRemaining: 1,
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

test("validates the broker release and its per-field receipt in the configured core", () => {
  const fields = Object.fromEntries(Core.ALLOWED_FIELDS.map((field) => [field, `opaque:${field}`]));
  const receipt = {
    run_id: "run-1", intent_id: "intent-1", effect_id: "effect-1", origin: Core.ALLOWED_ORIGIN, placeholder: true,
    items: Core.ALLOWED_FIELDS.map((field) => ({ field_name: field, purpose: Core.PURPOSE, binding_id: `binding-${field}`, reason: "fixture" })),
  };
  const release = { fields, placeholder: true, finalSubmissionAllowed: false, receipt };
  assert.equal(Core.validateBrokerRelease(release, { runId: "run-1", intentId: "intent-1", effectId: "effect-1", placeholder: true }), release);
  assert.throws(() => Core.validateBrokerRelease({ ...release, receipt: { ...receipt, origin: "https://other.example" } }, { runId: "run-1", intentId: "intent-1", effectId: "effect-1", placeholder: true }), /scope/);
});

test("rejects field, origin, effect, handle, and expiry drift", () => {
  const grant = Core.createGrant(material, digest("b"), 0);
  assert.throws(() => Core.release(grant, profile, { ...material, fields: ["email"] }, 1), /fields changed/);
  assert.throws(() => Core.release(grant, profile, { ...material, providerOrigin: "https://evil.example" }, 1), /restricted/);
  assert.throws(() => Core.release(grant, profile, { ...material, effectDigest: digest("c") }, 1), /effectDigest changed/);
  assert.throws(() => Core.release(grant, { ...profile, handleId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" }, material, 1), /missing, changed, or already consumed/);
  assert.throws(() => Core.release(grant, profile, material, Core.GRANT_TTL_MS + 1), /expired/);
});
