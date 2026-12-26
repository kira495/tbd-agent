import assert from "node:assert/strict";
import test from "node:test";
import { createExtractionClient } from "../extractor.mjs";
import { responseSchemaFor } from "../schemas.mjs";

const snapshot = {
  schemaVersion: "1.0", kind: "property", capturedAt: "2026-08-22T12:00:00.000Z",
  url: "https://provider.example/hotel/example", title: "Example", heading: "Rates", stateHint: "property_rates",
  payload: { bodyText: "King room INR 150,000 Free cancellation No prepayment" },
};

test("mocked Vertex contract uses strict schema, temperature zero, and reports disagreements", async () => {
  let requestBody;
  const client = createExtractionClient({
    project: "test-project", tokenProvider: async () => "test-token", disagreementLog: null,
    fetchImpl: async (_url, request) => {
      requestBody = JSON.parse(request.body);
      return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify({
        state: "property_rates", recognized: true,
        facts: { rateId: "rate-1", roomName: "King room", totalPrice: 151000, nightlyPrice: 50333, priceComplete: true, freeCancellation: true, paymentTiming: "pay_at_property", eligible: true, rejectionReasons: [] },
      }) }] } }] }) };
    },
  });
  const result = await client.shadow({ snapshot, vertical: "lodging", state: "property_rates", deterministicFacts: { rateId: "rate-1", totalPrice: 150000 } });
  assert.equal(requestBody.generationConfig.temperature, 0);
  assert.deepEqual(requestBody.generationConfig.responseSchema, responseSchemaFor("lodging", "property_rates"));
  assert.equal(result.status, "shadow");
  assert.ok(result.disagreements.some((item) => item.field === "totalPrice"));
});

test("a dead broker deterministically falls back without changing facts", async () => {
  const deterministicFacts = { rateId: "rate-1", totalPrice: 150000, eligible: true };
  const client = createExtractionClient({
    project: "test-project", tokenProvider: async () => "test-token", disagreementLog: null,
    fetchImpl: async () => { throw new Error("broker down"); },
  });
  const result = await client.shadow({ snapshot, vertical: "lodging", state: "property_rates", deterministicFacts });
  assert.equal(result.status, "fallback");
  assert.deepEqual(result.facts, deterministicFacts);
  assert.deepEqual(result.disagreements, []);
});
