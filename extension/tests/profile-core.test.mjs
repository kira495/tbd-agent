import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../lib/profile-core.js", import.meta.url), "utf8");
const context = vm.createContext({ console, URL });
context.self = context;
context.globalThis = context;
vm.runInContext(source, context);
const Core = context.WindowProfileCore.create({
  purpose: "provider.example/task.execute.v1",
  allowedOrigin: "https://provider.example",
});

test("creates a one-use purpose- and origin-bound session profile", () => {
  const now = Date.parse("2026-08-21T12:00:00Z");
  const record = Core.createRecord({
    givenName: "  Ada ",
    familyName: " Lovelace ",
    email: "ADA@EXAMPLE.COM",
    phone: "+91 98765 43210",
    countryCode: "in",
  }, now, "12345678-1234-1234-1234-123456789abc");
  assert.equal(record.purpose, "provider.example/task.execute.v1");
  assert.equal(record.allowedOrigin, "https://provider.example");
  assert.equal(record.usesRemaining, 1);
  assert.equal(record.profile.email, "ada@example.com");
  assert.equal(record.profile.phone, "+919876543210");
  assert.equal(record.profile.countryCode, "IN");
  assert.equal(Core.inspectRecord(record, now + 1000).ready, true);
});

test("rejects incomplete, expired, or already-consumed profiles", () => {
  assert.throws(() => Core.createRecord({ givenName: "Ada" }, 0, "12345678-1234-1234-1234-123456789abc"), /family name/i);
  const record = Core.createRecord({
    givenName: "Ada",
    familyName: "Lovelace",
    email: "ada@example.com",
    phone: "+919876543210",
    countryCode: "IN",
  }, 0, "12345678-1234-1234-1234-123456789abc");
  assert.equal(Core.inspectRecord(record, Core.PROFILE_TTL_MS + 1).ready, false);
  assert.match(Core.inspectRecord({ ...record, usesRemaining: 0 }, 1).reason, /no longer available/i);
});
