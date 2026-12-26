import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createFixtureRecorder, sanitizeFixtureRecord } from "../fixture-recorder.mjs";

function input() {
  return {
    provider: "booking.com", capability: "hotel.search_and_book.v1", runId: "run-fixture", stage: "guest_details",
    snapshotEnvelope: {
      schemaVersion: "1.0", kind: "checkout", capturedAt: "2026-08-22T00:00:00Z",
      url: "https://www.booking.com/book.html", title: "Guest", heading: "Ada ada@example.com",
      stateHint: "guest_details", payload: { bodyText: "Call +91 98765 43210", values: { email: "ada@example.com" } },
    },
    parseResult: { recognized: true, contact: "ada@example.com" },
  };
}

test("hosted recorder writes a sanitized local JSONL mirror", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "window-fixture-recorder-"));
  const recorder = createFixtureRecorder({ enabled: true, localDirectory: directory });
  await recorder.record(input());
  const encoded = await readFile(path.join(directory, "run-fixture.jsonl"), "utf8");
  assert.doesNotMatch(encoded, /ada@example\.com|98765 43210/);
  assert.match(encoded, /redacted-email/);
  assert.doesNotMatch(encoded, /"values"/);
});

test("hosted recorder mirrors one sanitized object to GCS JSON upload", async () => {
  const requests = [];
  const recorder = createFixtureRecorder({
    enabled: true, bucket: "fixture-bucket", tokenProvider: async () => "fixture-token",
    fetchImpl: async (url, options) => { requests.push({ url, options }); return { ok: true, status: 200 }; },
  });
  await recorder.record(input());
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /storage\.googleapis\.com\/upload\/storage\/v1\/b\/fixture-bucket\/o/);
  assert.equal(requests[0].options.headers.authorization, "Bearer fixture-token");
  assert.doesNotMatch(requests[0].options.body, /ada@example\.com|98765 43210/);
});

test("recorder rejects non-canonical snapshots", () => {
  assert.throws(() => sanitizeFixtureRecord({ ...input(), snapshotEnvelope: { kind: "checkout" } }), /canonical snapshot/i);
});
