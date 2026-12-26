import assert from "node:assert/strict";
import test from "node:test";

import { normalizeInterpretation } from "../intent-compiler.mjs";

test("deterministically preserves the exact Riga prompt semantics", () => {
  const result = normalizeInterpretation({
    kind: "hotel",
    destination: "Riga",
    area: "nice locality",
    checkIn: "2026-09-02",
    checkOut: "2026-09-03",
    adults: 1,
    rooms: 1,
    currency: "USD",
    maxNightly: 50,
    minStars: 3,
    minRating: 0,
    breakfast: "unspecified",
    freeCancellation: "required",
    payAtProperty: "required",
    authorityRequested: true,
    preferences: ["balcony"],
    unhandled: [],
    assumptions: [],
  }, "book a hotel in Riga below $50 with free cancellation and no advance pre payment ideally for one adult, nice locality, balcony if possible and at least 3 star");

  assert.equal(result.kind, "lodging");
  assert.equal(result.fields.area, "");
  assert.equal(result.fields.payAtProperty, "preferred");
  assert.deepEqual(result.fields.preferences, ["balcony", "nice locality"]);
  assert.match(result.fields.assumptions.join(" "), /rooms to 1/i);
});

test("normalizes scheduling fields and rejects an off-origin event URL", () => {
  const result = normalizeInterpretation({
    kind: "appointment",
    service: "Product consultation",
    eventUrl: "https://calendly.com/window-test/product-consultation#details",
    requestedStart: "2026-10-20T09:30:00.000Z",
    durationMinutes: 30,
    timezone: "Asia/Kolkata",
    maxTotal: 0,
    freeOnly: true,
    meetingType: "video",
    authorityRequested: true,
    preferences: [],
    unhandled: [],
    assumptions: [],
  });
  assert.equal(result.kind, "scheduling");
  assert.equal(result.fields.eventUrl, "https://calendly.com/window-test/product-consultation");
  assert.equal(result.fields.requestedStart, "2026-10-20T09:30:00.000Z");
  assert.equal(result.fields.freeOnly, true);
  assert.equal(normalizeInterpretation({ kind: "appointment", eventUrl: "https://evil.example/window-test/product-consultation" }).fields.eventUrl, "");
});
