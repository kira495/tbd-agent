import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import {
  checkoutSnapshot,
  propertySnapshot,
  reservationResultSnapshot,
  searchSnapshot,
} from "./helpers/snapshot-fixtures.mjs";
import { loadBookingLodgingCore } from "./helpers/lodging-core.mjs";

const context = vm.createContext({ URL, TextEncoder, console });
context.self = context;
context.globalThis = context;
const Core = await loadBookingLodgingCore(context);

const contract = {
  id: "int_live_test",
  provider: "booking.com",
  capability: "hotel.search_and_book.v1",
  destination: "Tokyo",
  area: "Shinjuku",
  checkIn: "2026-10-12",
  checkOut: "2026-10-15",
  nights: 3,
  adults: 2,
  rooms: 1,
  currency: "INR",
  maxNightly: 60000,
  maxTotal: 180000,
  minStars: 4,
  minRating: 8.5,
  requireBreakfast: true,
  requireFreeCancellation: true,
  requirePayAtProperty: true,
  authority: "complete_best_match",
  ready: true,
  validationErrors: [],
  digest: "test-digest",
};

test("builds a bounded Booking search URL", () => {
  const url = new URL(Core.buildSearchUrl(contract));
  assert.equal(url.origin, "https://www.booking.com");
  assert.equal(url.searchParams.get("ss"), "Tokyo");
  assert.equal(url.searchParams.get("checkin"), "2026-10-12");
  assert.match(url.searchParams.get("nflt"), /fc=2/);
  assert.match(url.searchParams.get("nflt"), /mealplan=1/);
  assert.match(url.searchParams.get("nflt"), /class=4/);
  assert.match(url.searchParams.get("nflt"), /di=3054/);
});

test("preserves an explicit USD budget through search and price proof", () => {
  const usdContract = { ...contract, currency: "USD", maxNightly: 50, maxTotal: 50, area: null, minStars: 3, minRating: 0, requireBreakfast: false };
  const url = new URL(Core.buildSearchUrl(usdContract));
  assert.equal(url.searchParams.get("selected_currency"), "USD");
  const candidate = Core.parseSearchCardSnapshot({
    text: "Free cancellation No prepayment Pay at the property 900 reviews",
    title: "Riga Central Hotel",
    href: "https://www.booking.com/hotel/lv/riga-central.html",
    starLabel: "3 out of 5",
    reviewText: "Scored 8.4 900 reviews",
    address: "Riga, Latvia",
    priceText: "US$ 42",
    taxText: "Includes taxes and fees",
    roomText: "Double Room",
  }, usdContract);
  assert.equal(candidate.totalPrice, 42);
  assert.equal(candidate.eligible, true);
});

test("accepts only a fully proven all-in live candidate", () => {
  const candidate = Core.parseSearchCardSnapshot({
    text: "Hyatt Regency Tokyo Breakfast included Free cancellation No prepayment Pay at the property 1,862 reviews",
    title: "Hyatt Regency Tokyo",
    href: "https://www.booking.com/hotel/jp/hyatt-regency-tokyo.html",
    starLabel: "4 out of 5",
    reviewText: "Scored 8.9 8.9 Excellent 1,862 reviews",
    address: "Shinjuku Ward, Tokyo (Shinjuku Area)",
    priceText: "₹ 130,439",
    taxText: "+₹ 34,566 taxes and fees",
    roomText: "King Room - High Floor",
  }, contract);
  assert.equal(candidate.totalPrice, 165005);
  assert.equal(candidate.nightlyPrice, 55002);
  assert.equal(candidate.eligible, true);
  assert.equal(candidate.paymentTiming, "pay_at_property");
  assert.deepEqual(Array.from(candidate.rejectionReasons), []);
});

test("fails closed on unknown taxes, member pricing, and bad origins", () => {
  const base = {
    text: "Breakfast included Free cancellation No prepayment 500 reviews",
    title: "Candidate",
    starLabel: "4 out of 5",
    reviewText: "Scored 9.0 500 reviews",
    address: "Shinjuku Area",
    priceText: "₹ 100,000",
    roomText: "Double Room",
  };
  const unknownTax = Core.parseSearchCardSnapshot({ ...base, href: "https://www.booking.com/hotel/jp/candidate.html", taxText: "Additional charges may apply" }, contract);
  const memberPrice = Core.parseSearchCardSnapshot({ ...base, href: "https://www.booking.com/hotel/jp/candidate.html", taxText: "Includes taxes and fees", text: `${base.text} Sign in for this members-only price` }, contract);
  const badOrigin = Core.parseSearchCardSnapshot({ ...base, href: "https://evil.example/hotel", taxText: "Includes taxes and fees" }, contract);
  assert.equal(unknownTax.eligible, false);
  assert.match(unknownTax.rejectionReasons.join(" "), /all-in price is not proven/);
  assert.equal(memberPrice.eligible, false);
  assert.match(memberPrice.rejectionReasons.join(" "), /sign-in entitlement/);
  assert.equal(badOrigin.eligible, false);
  assert.match(badOrigin.rejectionReasons.join(" "), /permitted provider origin/);
});

test("parses current Booking Rs. localization and quarantines incomplete search totals for property revalidation", () => {
  const localized = Core.parseSearchCardSnapshot({
    text: "8.9 Excellent 4,042 reviews",
    title: "ONE Tokyo",
    href: "https://www.booking.com/hotel/jp/one-tokyo.html",
    starLabel: "4 out of 5",
    reviewText: "Scored 8.9 4,042 reviews",
    address: "Tokyo",
    priceText: "Per night Rs. 11,932 Original price Rs. 43,231. Current price Rs. 35,795.",
    taxText: "Additional charges may apply",
    roomText: "Double Room",
  }, { ...contract, area: null, requireBreakfast: false, requireFreeCancellation: false, requirePayAtProperty: false });
  assert.equal(localized.totalPrice, 35795);
  assert.equal(localized.priceComplete, false);
  assert.match(localized.rejectionReasons.join(" "), /all-in price is not proven/);
  assert.equal(Core.rankCandidatesForRevalidation([localized])[0].name, "ONE Tokyo");
  const member = { ...localized, id: "member", memberPriceRequired: true };
  assert.equal(Core.rankCandidatesForRevalidation([member]).length, 0);
});

test("revalidates a room rate using exact taxes and policies", () => {
  const rate = Core.parseRateSnapshot({
    rateId: "26103132_327150164_2_1_0",
    roomName: "King Room - High Floor",
    optionText: "1 (₹ 130,439)",
    policyText: "Max. people: 2 +₹ 34,566 taxes and fees Wonderful breakfast included Free cancellation before October 10, 2026 Pay the property before arrival",
  }, contract);
  assert.equal(rate.totalPrice, 165005);
  assert.equal(rate.eligible, false);
  assert.equal(rate.paymentTiming, "before_arrival");
  assert.match(rate.rejectionReasons.join(" "), /advance payment/i);
});

test("revalidates localized Rs. room totals before any preparation grant", () => {
  const rate = Core.parseRateSnapshot({
    rateId: "localized-rate",
    roomName: "Double Room",
    optionText: "1 (Rs. 130,439)",
    policyText: "Max. people: 2 + Rs. 34,566 taxes and fees Breakfast included Free cancellation before October 10, 2026 No prepayment Pay at the property",
  }, contract);
  assert.equal(rate.totalPrice, 165005);
  assert.equal(rate.priceComplete, true);
  assert.equal(rate.eligible, true);
});

test("computes disclosed percentage exclusions before granting preparation", () => {
  const rate = Core.parseRateSnapshot({
    rateId: "43599852_374031577_2_1_0",
    roomName: "Prime Superior Twin Room / City View",
    optionText: "1 (Rs. 144,600)",
    policyText: [
      "Max. people: 2",
      "Included: 15 % Service charge",
      "Excluded: 10 % VAT",
      "Good breakfast included",
      "Free cancellation before October 10, 2026",
      "No prepayment. Pay at the property.",
    ].join("\n"),
  }, contract);

  assert.equal(rate.priceComplete, true);
  assert.equal(rate.totalPrice, 159060);
  assert.equal(rate.eligible, true);
});

test("accepts an exhaustive percentage-only exclusion disclosure", () => {
  const rate = Core.parseRateSnapshot({
    rateId: "915428701_418208766_0_1_0",
    roomName: "Double Room",
    optionText: "1 (Rs. 50,130)",
    policyText: "Max. people: 2\nPrice Rs. 50,130\nExcluded: 10 % VAT\nExceptional breakfast included\nFree cancellation",
  }, { ...contract, area: null, minStars: 0, minRating: 0, requireBreakfast: false, requireFreeCancellation: false, requirePayAtProperty: false, maxNightly: 200000, maxTotal: 600000 });

  assert.equal(rate.priceComplete, true);
  assert.equal(rate.totalPrice, 55143);
  assert.equal(rate.eligible, true);
});

test("fails closed on an exclusion that cannot be computed exactly", () => {
  const rate = Core.parseRateSnapshot({
    rateId: "rate-unknown-tax",
    roomName: "Twin Room",
    optionText: "1 (Rs. 119,775)",
    policyText: "Included: 15 % Service charge\nExcluded: city tax may apply\nBreakfast included\nFree cancellation\nNo prepayment",
  }, contract);

  assert.equal(rate.priceComplete, false);
  assert.match(rate.rejectionReasons.join(" "), /all-in price is not proven/i);
});

test("rejects incomplete or over-budget room rates", () => {
  const incomplete = Core.parseRateSnapshot({
    rateId: "rate-1",
    roomName: "Room",
    optionText: "1 (₹ 170,000)",
    policyText: "Max. people: 2 Breakfast included Free cancellation No prepayment Additional charges may apply",
  }, contract);
  const overBudget = Core.parseRateSnapshot({
    rateId: "rate-2",
    roomName: "Room",
    optionText: "1 (₹ 170,000)",
    policyText: "Max. people: 2 +₹ 30,000 taxes and fees Breakfast included Free cancellation No prepayment",
  }, contract);
  assert.equal(incomplete.eligible, false);
  assert.match(incomplete.rejectionReasons.join(" "), /all-in price is not proven/);
  assert.equal(overBudget.eligible, false);
  assert.match(overBudget.rejectionReasons.join(" "), /exceeds the hard ceiling/);
});

test("recognizes the real two-step guest-details boundary without requiring the later final control", () => {
  const selected = { name: "Hyatt Regency Tokyo" };
  const rate = { totalPrice: 165005 };
  const checkout = Core.parseCheckoutSnapshot({
    url: "https://www.booking.com/book.html?hotel_id=1",
    title: "Booking.com",
    heading: "Enter your details",
    fields: { givenName: true, familyName: true, email: true, phone: true, countryCode: true },
    bodyText: "Hyatt Regency Tokyo Total price INR 165,005 Free cancellation until October 10. Cancel after that and a fee of INR 82,503 applies. No prepayment needed. Pay at the property.",
    continuationControlLabel: "Next: Final details",
    finalControlLabel: "",
  }, contract, selected, rate);
  assert.equal(checkout.recognized, true);
  assert.equal(checkout.exactTotalVisible, true);
  assert.equal(checkout.url, "https://www.booking.com/book.html");
  assert.equal(checkout.evidence.requiredFieldsPresent, true);
  assert.equal(checkout.state, "guest_details");
  assert.equal(checkout.evidence.continuationControlPresent, true);
  assert.equal(checkout.evidence.finalControlPresent, false);
  assert.deepEqual(Array.from(checkout.evidence.fieldsPresent), ["givenName", "familyName", "email", "phone", "countryCode"]);
  assert.deepEqual(Array.from(checkout.evidence.reasons), []);
});

test("fails closed when checkout identity, total, liability, or guest fields drift", () => {
  const checkout = Core.parseCheckoutSnapshot({
    url: "https://evil.example/book.html",
    title: "Checkout",
    heading: "Checkout",
    fields: { givenName: true, email: true },
    bodyText: "Different Hotel Total price INR 180,000",
    continuationControlLabel: "",
    finalControlLabel: "",
  }, contract, { name: "Hyatt Regency Tokyo" }, { totalPrice: 165005 });
  assert.equal(checkout.recognized, false);
  assert.match(checkout.reasons.join(" "), /outside the permitted|missing|all-in total|property identity|cancellation|continuation|prepayment/i);
  assert.equal(checkout.evidence.providerPath, null);
  assert.equal(checkout.evidence.finalControlPresent, false);
  assert.equal("bodyText" in checkout.evidence, false);
});

test("recognizes the later final review only with exact liability, payment timing, and final control", () => {
  const checkout = Core.parseFinalReviewSnapshot({
    url: "https://secure.booking.com/book.html?hotel_id=1",
    title: "Booking.com: Final details",
    heading: "Review and complete your booking",
    fields: {},
    bodyText: "Hyatt Regency Tokyo Total price INR 165,005 Free cancellation until October 10. Cancel after that and a fee of INR 82,503 applies. No prepayment. Pay at the property.",
    finalControlLabel: "Complete booking",
  }, contract, { name: "Hyatt Regency Tokyo" }, { totalPrice: 165005 });
  assert.equal(checkout.recognized, true);
  assert.equal(checkout.state, "final_review");
  assert.equal(checkout.evidence.finalControlPresent, true);
  assert.match(checkout.cancellationPolicyText, /Free cancellation until October 10/i);
  assert.equal(checkout.cancellationCutoff, "October 10");
  assert.equal(checkout.maximumCancellationLiability, 165005);
});

test("accepts reservation success only with exact Booking proof", () => {
  const result = Core.parseReservationResultSnapshot({
    url: "https://secure.booking.com/confirmation.html?token=redacted",
    title: "Booking.com confirmation",
    heading: "Your booking is confirmed",
    bodyText: "Hyatt Regency Tokyo Total price INR 165,005",
    providerReference: "BDC-TEST-001",
  }, contract, { name: "Hyatt Regency Tokyo" }, { totalPrice: 165005 });
  assert.equal(result.recognized, true);
  assert.equal(result.providerPath, "https://secure.booking.com/confirmation.html");
  assert.equal(result.providerReference, "BDC-TEST-001");

  const drift = Core.parseReservationResultSnapshot({
    url: "https://secure.booking.com/confirmation.html",
    title: "Confirmation",
    heading: "Your booking is confirmed",
    bodyText: "Different Hotel Total price INR 170,000",
    providerReference: "BDC-TEST-002",
  }, contract, { name: "Hyatt Regency Tokyo" }, { totalPrice: 165005 });
  assert.equal(drift.recognized, false);
  assert.match(drift.reasons.join(" "), /property|amount/i);
});

test("snapshot envelopes preserve parser facts byte-for-byte", () => {
  const search = {
    text: "Fixture Hotel Breakfast included Free cancellation No prepayment Pay at the property 900 reviews",
    title: "Fixture Hotel",
    href: "https://www.booking.com/hotel/jp/fixture.html",
    starLabel: "4 out of 5",
    reviewText: "Scored 9.1 900 reviews",
    address: "Shinjuku Area",
    priceText: "INR 150,000",
    taxText: "Includes taxes and fees",
    roomText: "Deluxe Room",
  };
  assert.equal(
    JSON.stringify(Core.parseSearchCardSnapshot(search, contract)),
    JSON.stringify(Core.parseSearchCardSnapshot(searchSnapshot(search), contract)),
  );

  const property = {
    rateId: "fixture-rate",
    roomName: "Deluxe Room",
    optionText: "1 (INR 150,000)",
    policyText: "Max. people: 2 Includes taxes and fees Breakfast included Free cancellation No prepayment Pay at the property",
  };
  const rate = Core.parseRateSnapshot(property, contract);
  assert.equal(JSON.stringify(rate), JSON.stringify(Core.parseRateSnapshot(propertySnapshot(property), contract)));

  const selected = { id: "fixture", name: "Fixture Hotel" };
  const checkout = {
    bodyText: "Fixture Hotel Total price INR 150,000 Free cancellation until October 10, 2026. No prepayment. Pay at the property.",
    fields: { givenName: true, familyName: true, email: true, phone: true, countryCode: true },
    continuationControlLabel: "Next: Final details",
    finalControlLabel: "",
  };
  const checkoutMetadata = { url: "https://www.booking.com/book.html", title: "Your details", heading: "Your details", stateHint: "guest_details" };
  assert.equal(
    JSON.stringify(Core.parseCheckoutSnapshot({ ...checkout, ...checkoutMetadata }, contract, selected, rate)),
    JSON.stringify(Core.parseCheckoutSnapshot(checkoutSnapshot(checkout, checkoutMetadata), contract, selected, rate)),
  );

  const reservation = {
    bodyText: "Your booking is confirmed Fixture Hotel Total price INR 150,000",
    providerReference: "BOOKING-123",
  };
  const reservationMetadata = { url: "https://www.booking.com/confirmation", title: "Booking confirmation", heading: "Your booking is confirmed" };
  assert.equal(
    JSON.stringify(Core.parseReservationResultSnapshot({ ...reservation, ...reservationMetadata }, contract, selected, rate)),
    JSON.stringify(Core.parseReservationResultSnapshot(reservationResultSnapshot(reservation, reservationMetadata), contract, selected, rate)),
  );
});
