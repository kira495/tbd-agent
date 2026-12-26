import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  checkoutSnapshot,
  propertySnapshot,
  reservationResultSnapshot,
  searchSnapshot,
} from "./helpers/snapshot-fixtures.mjs";

const require = createRequire(import.meta.url);
const Ajv = require("../../web/node_modules/ajv");
const schema = JSON.parse(await readFile(new URL("../../packs/schemas/page-snapshot.schema.json", import.meta.url), "utf8"));
const validate = new Ajv({ allErrors: true, strict: false }).compile(schema);

const fixtures = [
  searchSnapshot({ title: "Fixture Hotel", href: "https://www.booking.com/hotel/in/fixture.html", text: "INR 100" }),
  propertySnapshot({ rateId: "rate-1", roomName: "Room", optionText: "1 (INR 100)", policyText: "Includes taxes" }),
  checkoutSnapshot({
    fields: { givenName: true, familyName: true, email: true, phone: true, countryCode: true },
    bodyText: "Fixture Hotel · Total INR 100",
    continuationControlLabel: "Next",
    finalControlLabel: "",
  }, { url: "https://www.booking.com/book.html", stateHint: "guest_details" }),
  reservationResultSnapshot({ bodyText: "Booking is confirmed · INR 100", providerReference: "FIXTURE-123" }),
];

test("all shared snapshot fixture builders validate against the canonical schema", () => {
  for (const fixture of fixtures) {
    assert.equal(validate(fixture), true, JSON.stringify(validate.errors));
    assert.deepEqual(Object.keys(fixture).sort(), ["capturedAt", "heading", "kind", "payload", "schemaVersion", "stateHint", "title", "url"]);
  }
});

test("snapshot construction caps body text and forbids field values", () => {
  const capped = checkoutSnapshot({ bodyText: "x".repeat(60000), fields: { email: true } });
  assert.equal(capped.payload.bodyText.length, 50000);
  assert.throws(() => checkoutSnapshot({ fields: { email: "ada@example.com" } }), /booleans, never input values/i);
  assert.doesNotMatch(JSON.stringify(capped), /ada@example\.com/);
});

test("snapshot recognition evidence is structural, bounded, and schema-valid", () => {
  const recognition = {
    selectors: ["input[name='email']"],
    matchedPredicates: [true, true],
  };
  const snapshot = checkoutSnapshot({ bodyText: "Checkout", recognition });
  assert.equal(validate(snapshot), true, JSON.stringify(validate.errors));
  assert.deepEqual(snapshot.payload.recognition, recognition);
  assert.throws(() => checkoutSnapshot({ recognition: { ...recognition, values: { email: "ada@example.com" } } }), /never values/i);
  assert.throws(() => checkoutSnapshot({ recognition: { ...recognition, selectors: ["body", "body"] } }), /unique selector names/i);
  assert.throws(() => checkoutSnapshot({ recognition: { ...recognition, matchedPredicates: [true, "yes"] } }), /predicate booleans/i);
  assert.throws(() => checkoutSnapshot({ recognition: { ...recognition, selectors: Array(1001).fill(0).map((_value, index) => `#field-${index}`) } }), /predicate booleans/i);
});
