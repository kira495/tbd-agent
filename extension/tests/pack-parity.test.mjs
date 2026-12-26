import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { checkoutSnapshot, propertySnapshot, reservationResultSnapshot, searchSnapshot } from "./helpers/snapshot-fixtures.mjs";

const context = vm.createContext({ console, URL });
context.self = context;
context.globalThis = context;
for (const file of ["verticals/lodging-core.js", "pack-interpreter-core.js"]) {
  vm.runInContext(await readFile(new URL(`../lib/${file}`, import.meta.url), "utf8"), context, { filename: file });
}
const pack = JSON.parse(await readFile(new URL("../../packs/booking.com/hotel.search_and_book.v1/pack.json", import.meta.url), "utf8"));
const Lodging = context.WindowLodgingCore.create({
  provider: pack.provider,
  capability: pack.capability,
  currencies: pack.limits.currencies,
  allowedOrigins: pack.scope.allowed_origins,
  maxRooms: pack.limits.max_rooms,
  maxNights: pack.limits.max_nights,
  checkoutPath: "/book.html",
  requiredFields: pack.disclosure.fields,
  patterns: {
    guestTitle: pack.pattern_library.guest_title,
    finalTitle: pack.pattern_library.final_title,
    continuationControl: pack.pattern_library.continue_control,
    finalControl: pack.pattern_library.final_control,
    confirmationText: pack.pattern_library.confirmation_text,
  },
});
const contract = {
  provider: "booking.com", capability: "hotel.search_and_book.v1", ready: true, validationErrors: [],
  destination: "Tokyo", area: "Shinjuku", checkIn: "2026-10-12", checkOut: "2026-10-15", nights: 3,
  adults: 2, rooms: 1, currency: "INR", maxNightly: 60000, maxTotal: 180000, minStars: 4, minRating: 8.5,
  requireBreakfast: true, requireFreeCancellation: true, requirePayAtProperty: true, authority: "complete_best_match",
};
const selected = { id: "property-1", name: "Window Fixture Hotel" };
const rate = { rateId: "rate-1", roomName: "Deluxe King Room", totalPrice: 150000 };
const Interpreter = context.WindowPackInterpreterCore.create({
  pack,
  primitives: {
    "lodging.search_card": (snapshot, input) => Lodging.parseSearchCardSnapshot(snapshot, input.contract),
    "lodging.rate_with_exclusions": (snapshot, input) => Lodging.parseRateSnapshot(snapshot, input.contract),
    "lodging.checkout_context": (snapshot, input) => Lodging.parseCheckoutSnapshot(snapshot, input.contract, input.selected, input.rate),
    "lodging.final_review": (snapshot, input) => Lodging.parseFinalReviewSnapshot(snapshot, input.contract, input.selected, input.rate),
    "lodging.reservation_result": (snapshot, input) => Lodging.parseReservationResultSnapshot(snapshot, input.contract, input.selected, input.rate),
  },
});

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

test("recorded search, rate, checkout, final, and reservation snapshots retain golden byte-equivalent facts", () => {
  const search = searchSnapshot({
    text: "Breakfast included Free cancellation No prepayment Shinjuku 9.1 1,200 reviews",
    title: "Window Fixture Hotel", href: "https://www.booking.com/hotel/jp/window-fixture.html",
    starLabel: "4 out of 5", reviewText: "9.1 1,200 reviews", address: "Shinjuku, Tokyo",
    priceText: "Current price Rs. 145,000", taxText: "+ Rs. 5,000 taxes and fees", roomText: "Deluxe King Room",
  });
  const property = propertySnapshot({
    rateId: "rate-1", roomName: "Deluxe King Room", optionText: "1 room · Rs. 150,000",
    policyText: "Breakfast included\nFree cancellation\nNo prepayment needed\nExcluded: 5% VAT, 2% service charge",
  });
  const guest = checkoutSnapshot({
    bodyText: "Window Fixture Hotel Total price INR 150,000 Free cancellation until October 10. No prepayment needed. Pay at the property.",
    fields: { givenName: true, familyName: true, email: true, phone: true, countryCode: true },
    continuationControlLabel: "Next: Final details", finalControlLabel: "",
  }, { url: "https://www.booking.com/book.html", title: "Your details", heading: "Enter your details", stateHint: "guest_details" });
  const final = checkoutSnapshot({
    bodyText: "Window Fixture Hotel Total price INR 150,000 Free cancellation until October 10. No prepayment needed. Pay at the property.",
    fields: { givenName: true, familyName: true, email: true, phone: true, countryCode: true },
    continuationControlLabel: "", finalControlLabel: "Complete booking",
  }, { url: "https://www.booking.com/book.html", title: "Final details", heading: "Review your booking", stateHint: "final_review" });
  const reservation = reservationResultSnapshot({
    bodyText: "Your booking is confirmed Window Fixture Hotel INR 150,000",
    providerReference: "BDC-FIXTURE-001",
  }, { url: "https://www.booking.com/confirmation.html", title: "Booking confirmed", heading: "Reservation is confirmed" });

  const cases = [
    ["search_results", search, { contract }, "ca69ec71ccacaf45131b028f19667ec3097a57f0e720d569e9a439d4889cba3a"],
    ["property_rates", property, { contract }, "6a779ca9f9c2193ad73c4c730df6401f520dc37c2218d891d63abab8c6dd296e"],
    ["guest_details", guest, { contract, selected, rate }, "6bf406db578052b8d1916462c56a64691acf2d443e7557a7b9c8f8f1375fb03b"],
    ["final_review", final, { contract, selected, rate }, "6651657311a8a73c19313240127f6412320a2ee319f1c10c69026acec8e24bc8"],
    ["reservation_result", reservation, { contract, selected, rate }, "055e24fb53dce56a7333b30a92cc5114f004d10d1360e9fca4e433abe3d0eac0"],
  ];
  for (const [state, snapshot, input, expectedHash] of cases) {
    const actualHash = createHash("sha256").update(JSON.stringify(plain(Interpreter.interpret(state, snapshot, input)))).digest("hex");
    assert.equal(actualHash, expectedHash, state);
  }
});
