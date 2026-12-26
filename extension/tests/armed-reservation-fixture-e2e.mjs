import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { checkoutSnapshot } from "./helpers/snapshot-fixtures.mjs";
import { loadBookingLodgingCore } from "./helpers/lodging-core.mjs";

const require = createRequire(import.meta.url);
const playwrightPackage = process.env.WINDOW_PLAYWRIGHT_PACKAGE || "../../deploy/booking-api/node_modules/playwright";
const { chromium } = require(playwrightPackage);
const browserChannel = process.env.WINDOW_BROWSER_CHANNEL;
const browserExecutable = process.env.WINDOW_BROWSER_EXECUTABLE;
const temporary = await mkdtemp(join(tmpdir(), "window-armed-fixture-"));
const brokerToken = "armed-fixture-broker-token-0123456789";
const brokerPort = Number(process.env.WINDOW_ARMED_FIXTURE_BROKER_PORT || (18000 + (process.pid % 20000)));
let brokerProcess;
let browser;

const context = vm.createContext({ console, structuredClone, URL });
context.self = context;
context.globalThis = context;
for (const file of ["effect-core.js"]) {
  vm.runInContext(await readFile(new URL(`../lib/${file}`, import.meta.url), "utf8"), context, { filename: file });
}
const BookingCore = await loadBookingLodgingCore(context);
const EffectCore = context.WindowEffectCore;
const sha = (character) => `sha256:${character.repeat(64)}`;

const contract = {
  id: "intent-armed-fixture-001", provider: "booking.com", capability: "hotel.search_and_book.v1",
  destination: "Tokyo", area: "Shinjuku", checkIn: "2026-09-10", checkOut: "2026-09-11", nights: 1,
  adults: 1, rooms: 1, currency: "INR", maxNightly: 20000, maxTotal: 20000, minStars: 4, minRating: 8,
  requireBreakfast: false, requireFreeCancellation: true, requirePayAtProperty: true,
  authority: "complete_best_match", ready: true, validationErrors: [], digest: "fixture-intent-digest",
};

const guestHtml = `<!doctype html><html><head><title>Booking.com</title></head><body>
  <h1>Enter your details</h1><h2>Window Fixture Hotel</h2>
  <p>Total price INR 12,345</p>
  <p>Free cancellation until September 8, 2026. Cancel after that and a fee of INR 12,345 applies.</p>
  <p>No prepayment needed. Pay at the property.</p>
  <form action="https://secure.booking.com/book.html?fixture=final" method="post">
    <input name="firstname" autocomplete="given-name" />
    <input name="lastname" autocomplete="family-name" />
    <input name="email" type="email" autocomplete="email" />
    <select name="cc1" autocomplete="country"><option value="in">India</option></select>
    <select name="countryCode" aria-label="Select your country or region"><option value="in">India +91</option></select>
    <input name="phoneNumber" type="text" />
    <button type="submit">Next: Final details</button>
  </form>
</body></html>`;

const finalHtml = `<!doctype html><html><head><title>Booking.com: Final details</title></head><body>
  <h1>Review and complete your booking</h1><h2>Window Fixture Hotel</h2>
  <p>Total price INR 12,345</p>
  <p>Free cancellation until September 8, 2026. Cancel after that and a fee of INR 12,345 applies.</p>
  <p>No prepayment needed. Pay at the property.</p>
  <form id="final"><button type="submit">Complete booking</button></form>
  <script>window.__finalSubmitCount = 0; document.querySelector('#final').addEventListener('submit', (event) => { event.preventDefault(); window.__finalSubmitCount += 1; });</script>
</body></html>`;

function snapshot(page, stateHint = null) {
  return Promise.all([
    page.title(),
    page.locator("h1").first().innerText(),
    page.locator("body").innerText(),
  ]).then(async ([title, heading, bodyText]) => checkoutSnapshot({
    bodyText,
    fields: {
      givenName: await page.locator('[name="firstname"]').count() === 1,
      familyName: await page.locator('[name="lastname"]').count() === 1,
      email: await page.locator('[name="email"]').count() === 1,
      phone: await page.locator('[name="phone"], [name="phoneNumber"]').count() === 1,
      countryCode: await page.locator('[name="cc1"]').count() === 1,
    },
    continuationControlLabel: await page.getByRole("button", { name: "Next: Final details" }).innerText().catch(() => ""),
    finalControlLabel: await page.getByRole("button", { name: "Complete booking" }).innerText().catch(() => ""),
  }, { url: page.url(), title, heading, stateHint }));
}

try {
  brokerProcess = spawn("python3", ["-m", "tbd_agent.guest_broker_service"], {
    cwd: new URL("../../", import.meta.url).pathname,
    env: {
      ...process.env,
      PYTHONPATH: "src",
      WINDOW_LOCAL_BROKER_TOKEN: brokerToken,
      WINDOW_ALLOW_PLACEHOLDER_PROFILE: "1",
      WINDOW_AGENT_MAILBOX: "agent-mailbox@example.com",
      WINDOW_LOCAL_BROKER_STATE_DIR: join(temporary, "broker-state"),
      WINDOW_LOCAL_BROKER_PORT: String(brokerPort),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${brokerPort}/healthz`)).ok) break;
    } catch { /* starting */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (attempt === 49) throw new Error("Fixture guest broker did not start.");
  }

  browser = await chromium.launch({
    headless: true,
    ...(browserExecutable ? { executablePath: browserExecutable } : browserChannel ? { channel: browserChannel } : {}),
  });
  const page = await browser.newPage();
  let interceptedProviderRequests = 0;
  await page.route("https://secure.booking.com/**", async (route) => {
    interceptedProviderRequests += 1;
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: route.request().method() === "POST" ? finalHtml : guestHtml,
    });
  });

  const candidate = BookingCore.parseSearchCardSnapshot({
    text: "Window Fixture Hotel Free cancellation No prepayment Pay at the property 900 reviews",
    title: "Window Fixture Hotel",
    href: "https://www.booking.com/hotel/jp/window-fixture.html",
    starLabel: "4 out of 5", reviewText: "Scored 9.1 900 reviews", address: "Shinjuku, Tokyo",
    priceText: "INR 12,345", taxText: "Includes taxes and fees", roomText: "Double Room",
  }, contract);
  assert.equal(candidate.eligible, true);
  const rate = BookingCore.parseRateSnapshot({
    rateId: "fixture-rate-001", roomName: "Double Room", optionText: "1 (INR 12,345)",
    policyText: "Max. people: 1 Includes taxes and fees Free cancellation No prepayment Pay at the property",
  }, contract);
  assert.equal(rate.eligible, true);
  assert.equal(rate.paymentTiming, "pay_at_property");

  let checkoutEffect = EffectCore.createEffect({
    logicalEffectId: "effect:run-armed-fixture:guest_checkout.enter.v1",
    provider: "booking.com", capability: contract.capability, action: "guest_checkout.enter.v1",
    boundary: "checkout_navigation_only", requestDigest: sha("a"), grantDigest: sha("b"), maxAttempts: 1,
  });
  checkoutEffect = EffectCore.transition(checkoutEffect, { type: "COMMIT_CHECKPOINT", checkpointDigest: sha("c") });
  await page.goto("https://secure.booking.com/book.html?fixture=guest", { waitUntil: "domcontentloaded" });
  const guest = BookingCore.parseGuestDetailsSnapshot(await snapshot(page), contract, candidate, rate);
  assert.equal(guest.recognized, true);
  checkoutEffect = EffectCore.transition(checkoutEffect, { type: "PROVIDER_SUCCESS", providerReference: "checkout:https://secure.booking.com/book.html", proofDigest: sha("d") });

  const brokerResponse = await fetch(`http://127.0.0.1:${brokerPort}/guest-disclosure`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${brokerToken}` },
    body: JSON.stringify({
      runId: "run-armed-fixture", intentId: contract.id,
      effectId: "effect:run-armed-fixture:guest_profile.disclose.v1", placeholder: true,
    }),
  });
  assert.equal(brokerResponse.status, 200);
  const release = await brokerResponse.json();
  assert.equal(release.placeholder, true);
  assert.equal(release.finalSubmissionAllowed, false);
  assert.equal(release.receipt.items.length, 5);
  assert.ok(release.receipt.items.every((item) => item.binding_id && item.reason));
  assert.match(release.receipt.items.find((item) => item.field_name === "email").source, /email_alias:plus/);
  await page.locator('[name="firstname"]').fill(release.fields.givenName);
  await page.locator('[name="lastname"]').fill(release.fields.familyName);
  await page.locator('[name="email"]').fill(release.fields.email);
  await page.locator('[name="phoneNumber"]').fill(release.fields.phone.replace(/^\+91/, ""));
  await page.locator('[name="cc1"]').selectOption(release.fields.countryCode.toLowerCase());
  await page.locator('[name="countryCode"]').selectOption(release.fields.countryCode.toLowerCase());
  await page.getByRole("button", { name: "Next: Final details" }).click();
  await page.waitForLoadState("domcontentloaded");

  const finalReview = BookingCore.parseFinalReviewSnapshot(await snapshot(page, "final_review"), contract, candidate, rate);
  assert.equal(finalReview.recognized, true);
  assert.equal(finalReview.evidence.finalControlPresent, true);
  assert.equal(await page.evaluate(() => window.__finalSubmitCount), 0);
  assert.equal(EffectCore.receipt(checkoutEffect).dispatchAttempts, 1);
  assert.equal(interceptedProviderRequests, 2);

  process.stdout.write(JSON.stringify({
    status: "armed",
    searchCandidateEligible: true,
    qualifyingRate: { freeCancellation: rate.freeCancellation, paymentTiming: rate.paymentTiming },
    guestDetailsRecognized: guest.recognized,
    navigationDispatchAttempts: EffectCore.receipt(checkoutEffect).dispatchAttempts,
    purposeBoundDisclosureItems: release.receipt.items.length,
    placeholderClaims: release.placeholder,
    emailAliasScheme: "plus",
    finalControlRecognized: finalReview.evidence.finalControlPresent,
    finalControlPressed: false,
    reservationSubmitted: false,
    chargedAmount: 0,
    interceptedProviderRequests,
    realProviderRequests: 0,
  }, null, 2));
} finally {
  if (browser) await browser.close();
  if (brokerProcess && brokerProcess.exitCode === null) {
    brokerProcess.kill("SIGTERM");
    await Promise.race([
      new Promise((resolve) => brokerProcess.once("exit", resolve)),
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
  }
  await rm(temporary, { recursive: true, force: true });
}
