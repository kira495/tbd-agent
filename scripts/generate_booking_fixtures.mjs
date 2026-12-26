import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { checkoutSnapshot, propertySnapshot, reservationResultSnapshot, searchSnapshot } from "../extension/tests/helpers/snapshot-fixtures.mjs";

const context = vm.createContext({ console, URL });
context.self = context;
context.globalThis = context;
vm.runInContext(await readFile(new URL("../extension/lib/verticals/lodging-core.js", import.meta.url), "utf8"), context);
const pack = JSON.parse(await readFile(new URL("../packs/booking.com/hotel.search_and_book.v1/pack.json", import.meta.url), "utf8"));
const Core = context.WindowLodgingCore.create({
  provider: pack.provider, capability: pack.capability, currencies: pack.limits.currencies,
  allowedOrigins: pack.scope.allowed_origins, maxRooms: pack.limits.max_rooms, maxNights: pack.limits.max_nights,
  checkoutPath: pack.vertical_config.checkout_path, requiredFields: pack.vertical_config.required_fields, patterns: pack.vertical_config.patterns,
});
const contract = {
  provider: pack.provider, capability: pack.capability, ready: true, validationErrors: [], destination: "Tokyo", area: "Shinjuku",
  checkIn: "2026-10-12", checkOut: "2026-10-15", nights: 3, adults: 2, rooms: 1, currency: "INR",
  maxNightly: 60000, maxTotal: 180000, minStars: 4, minRating: 8.5, requireBreakfast: true,
  requireFreeCancellation: true, requirePayAtProperty: true, authority: "complete_best_match",
};
const selected = { id: "property-1", name: "Window Fixture Hotel" };
const rate = { rateId: "rate-1", roomName: "Deluxe King Room", totalPrice: 150000 };
const cases = [
  ["search-card", "search_results", searchSnapshot({
    text: "Breakfast included Free cancellation No prepayment Shinjuku 9.1 1,200 reviews", title: "Window Fixture Hotel",
    href: "https://www.booking.com/hotel/jp/window-fixture.html", starLabel: "4 out of 5", reviewText: "9.1 1,200 reviews",
    address: "Shinjuku, Tokyo", priceText: "Current price Rs. 145,000", taxText: "+ Rs. 5,000 taxes and fees", roomText: "Deluxe King Room",
  }, { url: "https://www.booking.com/searchresults.html", title: "Tokyo properties" }), (snapshot) => Core.parseSearchCardSnapshot(snapshot, contract)],
  ["property-rate", "property_rates", propertySnapshot({
    rateId: "rate-1", roomName: "Deluxe King Room", optionText: "1 room · Rs. 150,000",
    policyText: "Breakfast included\nFree cancellation\nNo prepayment needed\nIncludes taxes and fees",
  }, { url: "https://www.booking.com/hotel/jp/window-fixture.html", title: "Window Fixture Hotel" }), (snapshot) => Core.parseRateSnapshot(snapshot, contract)],
  ["guest-details", "guest_details", checkoutSnapshot({
    bodyText: "Window Fixture Hotel Total price INR 150,000 Free cancellation until October 10. No prepayment needed. Pay at the property.",
    fields: { givenName: true, familyName: true, email: true, phone: true, countryCode: true }, continuationControlLabel: "Next: Final details", finalControlLabel: "",
  }, { url: "https://www.booking.com/book.html", title: "Your details", heading: "Enter your details", stateHint: "guest_details" }), (snapshot) => Core.parseCheckoutSnapshot(snapshot, contract, selected, rate)],
  ["final-review", "final_review", checkoutSnapshot({
    bodyText: "Window Fixture Hotel Total price INR 150,000 Free cancellation until October 10. No prepayment needed. Pay at the property.",
    fields: { givenName: true, familyName: true, email: true, phone: true, countryCode: true }, continuationControlLabel: "", finalControlLabel: "Complete booking",
  }, { url: "https://www.booking.com/book.html?stage=final", title: "Final details", heading: "Review your booking", stateHint: "final_review" }), (snapshot) => Core.parseFinalReviewSnapshot(snapshot, contract, selected, rate)],
  ["reservation-result", "reservation_result", reservationResultSnapshot({
    bodyText: "Your booking is confirmed Window Fixture Hotel INR 150,000", providerReference: "BDC-FIXTURE-001",
  }, { url: "https://www.booking.com/confirmation.html", title: "Booking confirmed", heading: "Reservation is confirmed" }), (snapshot) => Core.parseReservationResultSnapshot(snapshot, contract, selected, rate)],
];
const fixtures = cases.map(([name, expectedState, snapshot, parse]) => ({
  name, expected_state: expectedState,
  matched_predicates: pack.state_recognizers.find((item) => item.state === expectedState).predicates.map((predicate, index) => `${expectedState}:${predicate.kind}:${index}`),
  snapshot, expected_facts: JSON.parse(JSON.stringify(parse(snapshot))),
  expect_actionable: expectedState === "search_results" || expectedState === "property_rates" ? parse(snapshot).eligible === true : parse(snapshot).recognized === true,
}));
console.log(JSON.stringify({ schemaVersion: "1.0", provider: pack.provider, capability: pack.capability, contract, selected, rate, fixtures }, null, 2));
