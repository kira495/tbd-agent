import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const context = vm.createContext({ console, structuredClone });
context.self = context;
context.globalThis = context;
vm.runInContext(await readFile(new URL("../lib/principal-action-core.js", import.meta.url), "utf8"), context);
const Core = context.WindowPrincipalActionCore.create({ ttlMs: 60_000 });
const digest = `sha256:${"a".repeat(64)}`;

test("consumes one exact generic principal-action challenge", () => {
  const challenge = Core.createChallenge({ action: "appointment.schedule.submit.v1", boundary: "single_final_submit", profileHandle: "profile-1", summary: { event: "fixture" } }, digest, "nonce-1", 1000);
  const response = { accepted: true, digest, nonce: "nonce-1" };
  assert.equal(Core.validateResponse(challenge, response, digest, "profile-1", 2000).valid, true);
  const used = Core.consume(challenge, response, digest, "profile-1", 2000);
  assert.ok(used.usedAt);
  assert.equal(Core.validateResponse(used, response, digest, "profile-1", 2001).valid, false);
  assert.equal(Core.validateResponse(challenge, response, digest, "profile-1", 2001).valid, false);
});

test("rejects drift, expiry, wrong profile, nonce, and implicit acceptance", () => {
  const challenge = Core.createChallenge({ action: "attendee.profile.disclose.v1", boundary: "attendee_fields_only", profileHandle: "profile-1" }, digest, "nonce-2", 0);
  assert.equal(Core.validateResponse(challenge, { accepted: true, digest, nonce: "nonce-2" }, `sha256:${"b".repeat(64)}`, "profile-1", 1).valid, false);
  assert.equal(Core.validateResponse(challenge, { accepted: true, digest, nonce: "wrong" }, digest, "profile-1", 1).valid, false);
  assert.equal(Core.validateResponse(challenge, { accepted: true, digest, nonce: "nonce-2" }, digest, "profile-2", 1).valid, false);
  assert.equal(Core.validateResponse(challenge, { accepted: false, digest, nonce: "nonce-2" }, digest, "profile-1", 1).valid, false);
  assert.equal(Core.validateResponse(challenge, { accepted: true, digest, nonce: "nonce-2" }, digest, "profile-1", 60_001).valid, false);
});
