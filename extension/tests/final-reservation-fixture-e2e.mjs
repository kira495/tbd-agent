import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { checkoutSnapshot } from "./helpers/snapshot-fixtures.mjs";
import { loadBookingLodgingCore } from "./helpers/lodging-core.mjs";

const require = createRequire(import.meta.url);
const playwrightPackage = process.env.WINDOW_PLAYWRIGHT_PACKAGE || "../../deploy/booking-api/node_modules/playwright";
const { chromium } = require(playwrightPackage);
const digest = (character) => `sha256:${character.repeat(64)}`;

const coreContext = vm.createContext({ console, structuredClone, URL });
coreContext.self = coreContext;
coreContext.globalThis = coreContext;
for (const file of ["capability-runtime.js", "site-pack-core.js", "profile-core.js", "disclosure-core.js", "reservation-core.js", "reservation-reconciliation-core.js", "reservation-servicing-core.js", "effect-core.js"]) {
  const source = await readFile(new URL(`../lib/${file}`, import.meta.url), "utf8");
  vm.runInContext(source, coreContext, { filename: file });
}
vm.runInContext(await readFile(new URL("../packs/booking.js", import.meta.url), "utf8"), coreContext, { filename: "booking.js" });

const capability = coreContext.WindowCapabilityRuntime.validateManifest(coreContext.WindowBookingCapabilityManifest);
const actionFor = (effectClass) => capability.actions.find((action) => action.effectClass === effectClass);
const ProfileCore = coreContext.WindowProfileCore.create({ purpose: capability.purposes.profile, allowedOrigin: capability.disclosure.origin });
const DisclosureCore = coreContext.WindowDisclosureCore.create({
  action: actionFor("personal_data_disclosure").id,
  boundary: actionFor("personal_data_disclosure").boundary,
  origin: capability.disclosure.origin,
  purpose: capability.disclosure.purpose,
  profilePurpose: capability.purposes.profile,
  fields: capability.disclosure.fields,
});
const ReservationCore = coreContext.WindowReservationCore.create({
  action: actionFor("contractual_commitment").id,
  boundary: actionFor("contractual_commitment").boundary,
  currencies: capability.limits.currencies,
});
const ReconciliationCore = coreContext.WindowReservationReconciliationCore.create({
  action: actionFor("reconciliation_observation").id,
  boundary: actionFor("reconciliation_observation").boundary,
  method: capability.reconciliation.queryMethod,
  provider: capability.provider,
  capability: capability.capability,
  currencies: capability.limits.currencies,
});
const ServicingCore = coreContext.WindowReservationServicingCore.create({
  action: actionFor("servicing_observation").id,
  boundary: actionFor("servicing_observation").boundary,
  lookupMethod: capability.reconciliation.servicingMethod,
  currencies: capability.limits.currencies,
});
const EffectCore = coreContext.WindowEffectCore;
const BookingCore = await loadBookingLodgingCore(coreContext);

const checkoutHtml = `<!doctype html><html><head><meta charset="utf-8" /><title>Booking.com: Final details</title></head><body>
  <h1>Review and complete your booking</h1>
  <h2>Window Fixture Hotel</h2>
  <p>Deluxe King Room</p>
  <p>Total price INR 150,000</p>
  <p>Free cancellation until October 10, 2026. Cancel after that and a fee of INR 75,000 applies.</p>
  <p>No prepayment needed. Pay at the property.</p>
  <form id="final-booking-form">
    <input name="firstname" autocomplete="given-name" />
    <input name="lastname" autocomplete="family-name" />
    <input name="email" type="email" autocomplete="email" />
    <select name="cc1" autocomplete="country"><option value="IN">India</option></select>
    <input name="phone" type="tel" autocomplete="tel" />
    <button type="submit">Complete booking</button>
  </form>
  <script>
    window.__submitCount = 0;
    document.querySelector("#final-booking-form").addEventListener("submit", (event) => {
      event.preventDefault();
      window.__submitCount += 1;
      const form = new FormData(event.currentTarget);
      const complete = ["firstname", "lastname", "email", "phone"].every((field) => String(form.get(field) || "").trim()) && form.get("cc1") === "IN";
      if (!complete) return;
      document.body.innerHTML = '<h1>Your booking is confirmed</h1><p>Window Fixture Hotel · Deluxe King Room · INR 150,000</p><strong data-testid="confirmation-number">BDC-FIXTURE-001</strong>';
    });
  </script>
</body></html>`;

const contract = {
  provider: "booking.com", capability: "hotel.search_and_book.v1", ready: true, validationErrors: [],
  destination: "Tokyo", area: "Shinjuku", checkIn: "2026-10-12", checkOut: "2026-10-15", nights: 3,
  adults: 2, rooms: 1, currency: "INR", maxNightly: 60000, maxTotal: 180000, minStars: 4, minRating: 8.5,
  requireBreakfast: true, requireFreeCancellation: true, requirePayAtProperty: true, authority: "complete_best_match",
};
const selected = { id: "property-1", name: "Window Fixture Hotel" };
const rate = { rateId: "rate-1", roomName: "Deluxe King Room", totalPrice: 150000 };
const profileHandleId = "12345678-1234-1234-1234-123456789abc";
const profileRecord = ProfileCore.createRecord({
  givenName: "Ada", familyName: "Lovelace", email: "ada@example.com", phone: "+919876543210", countryCode: "IN",
}, 1000, profileHandleId);

const browser = await chromium.launch({ headless: true });
let interceptedRequests = 0;
try {
  const page = await browser.newPage();
  await page.route("https://www.booking.com/**", async (route) => {
    interceptedRequests += 1;
    await route.fulfill({ status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: checkoutHtml });
  });
  await page.goto("https://www.booking.com/book.html?fixture=final", { waitUntil: "domcontentloaded" });

  const snapshot = async () => checkoutSnapshot({
    bodyText: await page.locator("body").innerText(),
    fields: {
      givenName: await page.locator('[name="firstname"]').count() === 1,
      familyName: await page.locator('[name="lastname"]').count() === 1,
      email: await page.locator('[name="email"]').count() === 1,
      phone: await page.locator('[name="phone"]').count() === 1,
      countryCode: await page.locator('[name="cc1"]').count() === 1,
    },
    finalControlLabel: await page.getByRole("button", { name: "Complete booking" }).innerText(),
  }, { url: page.url(), title: await page.title(), heading: await page.locator("h1").first().innerText(), stateHint: "final_review" });

  const checkoutBeforeDisclosure = BookingCore.parseCheckoutSnapshot(await snapshot(), contract, selected, rate);
  assert.deepEqual(Array.from(checkoutBeforeDisclosure.reasons), []);

  const disclosureMaterial = {
    effectDigest: digest("a"),
    providerOrigin: "https://www.booking.com",
    purpose: capability.disclosure.purpose,
    profileHandle: `profile_${profileHandleId}`,
    fields: ["givenName", "familyName", "email", "phone", "countryCode"],
  };
  const disclosureGrant = DisclosureCore.createGrant(disclosureMaterial, digest("b"), 1050);
  const disclosure = DisclosureCore.release(disclosureGrant, profileRecord, disclosureMaterial, 1100);
  assert.equal(disclosure.grant.usesRemaining, 0);
  assert.equal(disclosure.profileRecord.usesRemaining, 0);

  await page.locator('[name="firstname"]').fill(disclosure.released.givenName);
  await page.locator('[name="lastname"]').fill(disclosure.released.familyName);
  await page.locator('[name="email"]').fill(disclosure.released.email);
  await page.locator('[name="phone"]').fill(disclosure.released.phone);
  await page.locator('[name="cc1"]').selectOption(disclosure.released.countryCode);
  const checkoutAfterDisclosure = BookingCore.parseCheckoutSnapshot(await snapshot(), contract, selected, rate);
  assert.deepEqual(Array.from(checkoutAfterDisclosure.reasons), []);

  const finalMaterial = {
    logicalEffectId: "effect:fixture-final-reservation-1",
    intentDigest: digest("c"), checkoutProofDigest: digest("d"), profileDisclosureDigest: digest("e"), termsDigest: digest("f"),
    propertyId: selected.id, propertyName: selected.name, rateId: rate.rateId, roomName: rate.roomName,
    checkIn: contract.checkIn, checkOut: contract.checkOut, currency: contract.currency, totalPrice: rate.totalPrice,
    cancellationCutoff: "2026-10-10T18:00:00+09:00", cancellationLiability: 75000, paymentTiming: "pay_at_property",
    reconciliationMethod: "booking_reference_lookup", profileHandle: `profile_${profileHandleId}`,
  };
  const confirmationDigest = digest("7");
  const challenge = ReservationCore.createChallenge(finalMaterial, confirmationDigest, "fixture-final-nonce", 1200);
  const validation = ReservationCore.validateResponse(
    challenge,
    { accepted: true, digest: confirmationDigest, nonce: "fixture-final-nonce" },
    confirmationDigest,
    finalMaterial.profileHandle,
    1250,
  );
  assert.equal(validation.valid, true);

  let effect = EffectCore.createEffect({
    logicalEffectId: finalMaterial.logicalEffectId,
    provider: "booking.com",
    capability: "hotel.search_and_book.v1",
    action: ReservationCore.ACTION,
    boundary: ReservationCore.BOUNDARY,
    requestDigest: confirmationDigest,
    grantDigest: digest("8"),
    maxAttempts: 1,
  }, 1300);
  effect = EffectCore.transition(effect, { type: "COMMIT_CHECKPOINT", checkpointDigest: digest("9") }, 1350);
  await page.getByRole("button", { name: "Complete booking" }).click();
  await page.getByTestId("confirmation-number").waitFor({ state: "visible" });
  const providerReference = await page.getByTestId("confirmation-number").innerText();
  assert.equal(providerReference, "BDC-FIXTURE-001");
  const proofDigest = digest("0");
  effect = EffectCore.transition(effect, { type: "PROVIDER_SUCCESS", providerReference, proofDigest }, 1400);
  const receipt = EffectCore.receipt(effect);
  assert.equal(receipt.status, "succeeded");
  assert.equal(receipt.dispatchAttempts, 1);
  assert.equal(receipt.providerReference, "BDC-FIXTURE-001");
  assert.equal(await page.evaluate(() => window.__submitCount), 1);
  assert.equal(EffectCore.transition(effect, { type: "PROVIDER_SUCCESS", providerReference, proofDigest }, 1450), effect);
  assert.throws(() => EffectCore.transition(effect, { type: "COMMIT_CHECKPOINT", checkpointDigest: digest("1") }, 1500), /terminal/);

  let uncertainEffect = EffectCore.createEffect({
    logicalEffectId: "effect:fixture-final-reservation-unknown",
    provider: "booking.com",
    capability: "hotel.search_and_book.v1",
    action: ReservationCore.ACTION,
    boundary: ReservationCore.BOUNDARY,
    requestDigest: digest("2"),
    grantDigest: digest("3"),
    maxAttempts: 1,
  }, 1600);
  uncertainEffect = EffectCore.transition(uncertainEffect, { type: "COMMIT_CHECKPOINT", checkpointDigest: digest("4") }, 1650);
  uncertainEffect = EffectCore.transition(uncertainEffect, { type: "OUTCOME_UNCERTAIN", reason: "fixture response lost after commit" }, 1700);
  const submittedAt = "2026-08-20T20:00:00.000Z";
  const reconciliationQuery = ReconciliationCore.createQuery({
    logicalEffectId: uncertainEffect.logicalEffectId,
    requestDigest: uncertainEffect.requestDigest,
    provider: "booking.com",
    capability: "hotel.search_and_book.v1",
    accountHandle: "account_12345678-1234-1234-1234-123456789abc",
    propertyId: selected.id,
    rateId: rate.rateId,
    checkIn: contract.checkIn,
    checkOut: contract.checkOut,
    currency: contract.currency,
    totalPrice: rate.totalPrice,
    submittedAt,
    nonCommitNotBefore: "2026-08-20T20:05:00.000Z",
  }, digest("5"), Date.parse(submittedAt));
  const reconciled = ReconciliationCore.classify(reconciliationQuery, {
    authoritative: true,
    status: "confirmed",
    logicalEffectId: uncertainEffect.logicalEffectId,
    providerReference,
    propertyId: selected.id,
    rateId: rate.rateId,
    checkIn: contract.checkIn,
    checkOut: contract.checkOut,
    currency: contract.currency,
    totalPrice: rate.totalPrice,
    proofDigest,
  }, Date.parse("2026-08-20T20:01:00.000Z"));
  assert.equal(reconciled.status, "committed");
  uncertainEffect = EffectCore.transition(uncertainEffect, { type: "PROVIDER_SUCCESS", providerReference: reconciled.providerReference, proofDigest: reconciled.proofDigest }, 1750);
  assert.equal(EffectCore.receipt(uncertainEffect).dispatchAttempts, 1);
  assert.equal(EffectCore.receipt(uncertainEffect).status, "succeeded");

  const servicingPlan = ServicingCore.createPlan({
    logicalEffectId: finalMaterial.logicalEffectId,
    reservationProofDigest: proofDigest,
    termsDigest: finalMaterial.termsDigest,
    providerReference,
    accountHandle: "account_12345678-1234-1234-1234-123456789abc",
    propertyId: selected.id,
    rateId: rate.rateId,
    checkIn: contract.checkIn,
    checkOut: contract.checkOut,
    currency: contract.currency,
    totalPrice: rate.totalPrice,
    cancellationCutoff: finalMaterial.cancellationCutoff,
    maximumCancellationLiability: finalMaterial.cancellationLiability,
    paymentTiming: finalMaterial.paymentTiming,
    serviceUntil: "2026-11-15T00:00:00.000Z",
  }, digest("6"), Date.parse("2026-08-20T20:02:00.000Z"));
  const servicingResult = ServicingCore.classify(servicingPlan, {
    authoritative: true,
    status: "active",
    providerReference,
    propertyId: selected.id,
    rateId: rate.rateId,
    checkIn: contract.checkIn,
    checkOut: contract.checkOut,
    currency: contract.currency,
    totalPrice: rate.totalPrice,
    currentCancellationLiability: 0,
    proofDigest: digest("5"),
  }, Date.parse("2026-09-01T00:00:00.000Z"));
  assert.equal(servicingResult.status, "active");
  assert.equal(servicingResult.canCancelWithoutPenalty, true);
  assert.equal(await page.getByRole("button", { name: /cancel/i }).count(), 0);
  assert.equal(interceptedRequests, 1);

  process.stdout.write(JSON.stringify({
    status: receipt.status,
    boundary: ReservationCore.BOUNDARY,
    profileDisclosureUses: 1,
    finalDispatchAttempts: receipt.dispatchAttempts,
    ambiguousCommitReconciledWithoutRetry: true,
    servicingStatus: servicingResult.status,
    cancellationDispatched: false,
    providerReference: receipt.providerReference,
    interceptedProviderFixture: true,
    realProviderRequests: 0,
    productionManifestEnabled: false,
  }, null, 2));
} finally {
  await browser.close();
}
