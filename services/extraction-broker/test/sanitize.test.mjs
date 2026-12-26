import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeSnapshot } from "../sanitize.mjs";

function snapshot(bodyText, payload = {}) {
  return {
    schemaVersion: "1.0", kind: "checkout", capturedAt: "2026-08-22T12:00:00.000Z",
    url: "https://provider.example/checkout", title: "Guest details", heading: "Enter guest details", stateHint: "guest_details",
    payload: { bodyText, fields: { givenName: true, email: true, phone: true }, ...payload },
  };
}

test("sanitizer enforces the snapshot envelope and drops input values", () => {
  const sanitized = sanitizeSnapshot(snapshot("Email ada@example.com Phone +91 98765 43210 Guest name: Ada Lovelace", {
    inputValues: { email: "ada@example.com" }, nested: { rawFields: { phone: "+919876543210" }, safe: "visible policy" },
  }));
  const encoded = JSON.stringify(sanitized);
  assert.doesNotMatch(encoded, /ada@example\.com|98765 43210|Ada Lovelace|inputValues|rawFields/);
  assert.match(encoded, /redacted-email|redacted-phone|redacted-name/);
  assert.deepEqual(sanitized.payload.fields, { givenName: true, email: true, phone: true });
  assert.equal(sanitized.payload.nested.safe, "visible policy");
  assert.throws(() => sanitizeSnapshot(snapshot("bad", { fields: { email: "ada@example.com" } })), /presence booleans/i);
});

test("a seeded PII corpus never survives sanitization", () => {
  const corpus = [
    "Contact grace.hopper@example.org for the booking",
    "Phone: +1 (415) 555-0134",
    "First name: Katherine Johnson",
    "Family name: O'Connor",
  ];
  for (const value of corpus) {
    const encoded = JSON.stringify(sanitizeSnapshot(snapshot(value)));
    assert.doesNotMatch(encoded, /grace\.hopper|415|Katherine Johnson|O'Connor/i);
  }
});
