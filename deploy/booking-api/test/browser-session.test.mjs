import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright";

import { runHostedSession } from "../browser-session.mjs";
import { encryptJson, initialRun, sha256 } from "../lib.mjs";

const searchHtml = `<!doctype html><html><body><main><h1>Tokyo: 1 properties found</h1>
<article data-testid="property-card"><a data-testid="title-link" href="https://www.booking.com/hotel/jp/window-fixture.html"><span data-testid="title">Window Fixture Hotel</span></a><button aria-label="4 out of 5"><span data-testid="rating-stars">4 stars</span></button><div data-testid="review-score">9.1 Wonderful 1,234 reviews</div><span data-testid="address-link">Shinjuku Area, Tokyo</span><div>Deluxe King Room</div><div>Breakfast included</div><div>Free cancellation</div><div>No prepayment needed · Pay at the property</div><span data-testid="price-and-discounted-price">₹ 150,000</span><span data-testid="taxes-and-charges">Includes taxes and fees</span></article>
</main></body></html>`;

const propertyHtml = `<!doctype html><html><head><style>.u-hidden{display:none}</style></head><body><h2>Window Fixture Hotel</h2><table><tbody><tr data-block-id="fixture-rate"><td><div id="room">Deluxe King Room</div></td><td>Max. people: 2 · Price includes taxes and fees · Breakfast included · Free cancellation before October 10, 2026 · No prepayment</td><td><select data-testid="select-room-trigger" data-block-id="fixture-rate" aria-describedby="room"><option value="0">0</option><option value="1">1 (₹ 150,000)</option></select></td></tr><tr class="u-hidden" data-block-id="hidden-decoy-rate"><td></td><td></td><td><select data-testid="select-room-trigger" data-block-id="hidden-decoy-rate" aria-describedby="room"><option value="0">0</option><option value="1">1 (₹ 10,000)</option></select></td></tr></tbody></table><form action="https://www.booking.com/book.html" method="get"><button class="js-reservation-button" type="submit">I'll reserve</button></form></body></html>`;

const propertyWithoutReserveHtml = propertyHtml.replace(/<form[\s\S]*?<\/form>/, "");

const navigationOnlySearchHtml = `<!doctype html><html><head><title>Booking.com | Hotels</title></head><body><nav><a href="https://www.booking.com/hotel/index.en-gb.html">Hotels</a></nav><main><h1>Something went wrong</h1><p>Please reload the page.</p></main></body></html>`;

const redirectedHomepageHtml = `<!doctype html><html><head><title>Booking.com | Official site</title></head><body><nav><a href="https://www.booking.com/hotel/lv/example.html">Featured hotel</a></nav><main><h1>Find your next stay</h1></main></body></html>`;

const checkoutHtml = `<!doctype html><html><head><title>Booking.com: Your details</title></head><body><h1>Your details</h1><h2>Window Fixture Hotel</h2><p>Deluxe King Room</p><p>Total price INR 150,000</p><p>Free cancellation until October 10, 2026. Cancel after that and a fee of INR 75,000 applies.</p><p>No prepayment needed. Pay at the property.</p><form action="https://www.booking.com/book.html" method="post"><input name="firstname" autocomplete="given-name"><input name="lastname" autocomplete="family-name"><input name="email" type="email" autocomplete="email"><select name="cc1" autocomplete="country"><option value="in">India</option></select><select name="countryCode"><option value="in">IN +91</option></select><input name="phoneNumber"><button type="submit">Next: Final details</button></form></body></html>`;
const checkoutDriftHtml = checkoutHtml.replace('<input name="lastname" autocomplete="family-name">', "");

const finalHtml = `<!doctype html><html><head><title>Booking.com: Final details</title></head><body><h1>Review and complete your booking</h1><h2>Window Fixture Hotel</h2><p>Deluxe King Room</p><p>Total price INR 150,000</p><p>Free cancellation until October 10, 2026. Cancel after that and a fee of INR 75,000 applies.</p><p>No prepayment needed. Pay at the property.</p><form id="final"><button type="submit">Complete booking</button></form><script>document.querySelector('#final').addEventListener('submit',event=>{event.preventDefault();document.title='Booking.com: Confirmation';document.body.innerHTML='<h1>Your booking is confirmed</h1><h2>Window Fixture Hotel</h2><p>Total price INR 150,000</p><strong data-testid="confirmation-number">Booking reference: BDC-HOSTED-001</strong>'})</script></body></html>`;

function contract() {
  return {
    id: "intent_hosted_fixture",
    kind: "hotel",
    provider: "booking.com",
    capability: "hotel.search_and_book.v1",
    originalIntent: "fixture",
    digest: sha256("fixture-intent"),
    ready: true,
    validationErrors: [],
    preferences: [],
    unhandled: [],
    display: { meta: "3 nights", title: "Tokyo · Shinjuku", subtitle: "12 Oct — 15 Oct", constraints: [], authority: "Complete best match" },
    authority: "complete_best_match",
    stopAfterSuccess: true,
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
  };
}

test("hosted browser session preserves all three gates and submits once", { timeout: 60000 }, async (context) => {
  if (!process.env.WINDOW_TEST_BROWSER_EXECUTABLE) {
    context.skip("WINDOW_TEST_BROWSER_EXECUTABLE is required for the browser integration proof.");
    return;
  }
  const dataKey = randomBytes(32).toString("base64");
  const runId = "live_hosted_fixture";
  const document = {
    id: runId,
    state: "queued",
    profileHandle: "profile_1234567890abcdef1234567890abcdef",
    profileCipher: encryptJson({ givenName: "Ada", familyName: "Lovelace", phone: "+919876543210", countryCode: "IN" }, dataKey),
    profileUsesRemaining: 1,
    run: initialRun(runId, contract()),
  };
  const transitions = [];
  const store = {
    async get() { return document; },
    async transition(_id, expected, next, updater) {
      if (!expected.includes(document.state)) return null;
      updater(document);
      document.state = next;
      transitions.push(next);
      if (next === "prepared") document.state = "checkout_authorized";
      if (next === "checkout_ready") document.state = "disclosure_authorized";
      if (next === "armed") document.state = "reservation_authorized";
      return document;
    },
    async block(_id, detail) { document.state = "blocked"; document.blockDetail = detail; return document; },
    async unknown(_id, detail) { document.state = "unknown"; document.unknownDetail = detail; return document; },
    async mintAlias() { return { bindingId: "mailbnd_fixture", alias: "agent+fixture@example.com" }; },
    async releaseProfile() {
      const profileCipher = document.profileCipher;
      document.profileCipher = null;
      document.profileUsesRemaining = 0;
      document.state = "disclosing";
      return { profileCipher, receiptDigest: sha256("fixture-profile-release") };
    },
    async releaseLock() {},
  };
  let requests = 0;
  let observedUserAgent = "";
  const recordedStages = [];
  await runHostedSession({
    runId,
    store,
    dataEncryptionKey: dataKey,
    fixtureRecorder: { enabled: true, async record(record) { recordedStages.push(record.stage); } },
    launchBrowser: (options) => chromium.launch({ ...options, executablePath: process.env.WINDOW_TEST_BROWSER_EXECUTABLE }),
    setupPage: async (page) => {
      await page.route(/https:\/\/(?:[^/]+\.)?booking\.com\/.*/i, async (route) => {
        requests += 1;
        const request = route.request();
        observedUserAgent ||= request.headers()["user-agent"] || "";
        const url = new URL(request.url());
        const body = url.pathname === "/searchresults.html" ? searchHtml
          : url.pathname === "/hotel/jp/window-fixture.html" ? propertyHtml
            : url.pathname === "/book.html" ? (request.method() === "POST" ? finalHtml : checkoutHtml)
              : "<!doctype html><title>Unknown fixture</title>";
        await route.fulfill({ status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body });
      });
    },
  });
  assert.equal(document.state, "succeeded", document.blockDetail ?? document.unknownDetail);
  assert.equal(document.run.receipt.status, "succeeded_live");
  assert.equal(document.run.receipt.providerReference, "BDC-HOSTED-001");
  assert.equal(document.run.receipt.dispatchAttempts, 1);
  assert.equal(document.profileUsesRemaining, 0);
  assert.equal(document.profileCipher, null);
  assert.equal(document.selectedRate.rateId, "fixture-rate");
  assert.equal(document.selectedRate.totalPrice, 150000);
  assert.deepEqual(transitions, ["searching", "searching", "prepared", "checkout_navigating", "checkout_ready", "arming", "armed", "reservation_submitting", "succeeded"]);
  assert.ok(requests >= 4);
  assert.match(observedUserAgent, /\bChrome\/\d+/);
  assert.doesNotMatch(observedUserAgent, /HeadlessChrome/i);
  assert.ok(["search_results", "property_rates", "guest_details", "final_review", "reservation_revalidating", "reservation_result"]
    .every((stage) => recordedStages.includes(stage)), recordedStages);
});

test("consequential pack recognition drift pauses the hosted capability with the failing snapshot", { timeout: 60000 }, async (context) => {
  if (!process.env.WINDOW_TEST_BROWSER_EXECUTABLE) {
    context.skip("WINDOW_TEST_BROWSER_EXECUTABLE is required for the browser integration proof.");
    return;
  }
  const dataKey = randomBytes(32).toString("base64");
  const runId = "live_hosted_pack_drift_fixture";
  const document = {
    id: runId,
    state: "queued",
    profileHandle: "profile_1234567890abcdef1234567890abcdef",
    profileCipher: encryptJson({ givenName: "Ada", familyName: "Lovelace", phone: "+919876543210", countryCode: "IN" }, dataKey),
    profileUsesRemaining: 1,
    run: initialRun(runId, contract()),
  };
  let pause = null;
  let profileReleases = 0;
  const store = {
    async get() { return document; },
    async transition(_id, expected, next, updater) {
      if (!expected.includes(document.state)) return null;
      updater(document);
      document.state = next;
      if (next === "prepared") document.state = "checkout_authorized";
      return document;
    },
    async block(_id, detail) { document.state = "blocked"; document.blockDetail = detail; return document; },
    async unknown(_id, detail) { document.state = "unknown"; document.unknownDetail = detail; return document; },
    async pauseCapability(key, bundle) { pause = { key, ...structuredClone(bundle) }; },
    async mintAlias() { throw new Error("Profile disclosure must not be reached after pack drift."); },
    async releaseProfile() { profileReleases += 1; throw new Error("Profile disclosure must not be reached after pack drift."); },
    async releaseLock() {},
  };
  await runHostedSession({
    runId,
    store,
    dataEncryptionKey: dataKey,
    launchBrowser: (options) => chromium.launch({ ...options, executablePath: process.env.WINDOW_TEST_BROWSER_EXECUTABLE }),
    setupPage: async (page) => {
      await page.route(/https:\/\/(?:[^/]+\.)?booking\.com\/.*/i, async (route) => {
        const url = new URL(route.request().url());
        const body = url.pathname === "/searchresults.html" ? searchHtml
          : url.pathname === "/hotel/jp/window-fixture.html" ? propertyHtml
            : url.pathname === "/book.html" ? checkoutDriftHtml
              : "<!doctype html><title>Unknown fixture</title>";
        await route.fulfill({ status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body });
      });
    },
  });
  assert.equal(document.state, "blocked");
  assert.equal(profileReleases, 0);
  assert.equal(pause.key, "booking.com/hotel.search_and_book.v1");
  assert.equal(pause.stage, "checkout_navigating");
  assert.equal(pause.failingSnapshot.kind, "checkout");
  assert.equal(pause.failingSnapshot.url, "https://www.booking.com/book.html");
  assert.equal(pause.failingSnapshot.payload.fields.familyName, false);
  assert.equal(JSON.stringify(pause.failingSnapshot).includes("Ada"), false);
});

test("hosted browser session retains candidates and reports preparation failures honestly", { timeout: 60000 }, async (context) => {
  if (!process.env.WINDOW_TEST_BROWSER_EXECUTABLE) {
    context.skip("WINDOW_TEST_BROWSER_EXECUTABLE is required for the browser integration proof.");
    return;
  }
  const dataKey = randomBytes(32).toString("base64");
  const runId = "live_hosted_failure_fixture";
  const document = {
    id: runId,
    state: "queued",
    profileHandle: "profile_1234567890abcdef1234567890abcdef",
    profileCipher: encryptJson({ givenName: "Ada", familyName: "Lovelace", phone: "+919876543210", countryCode: "IN" }, dataKey),
    run: initialRun(runId, contract()),
  };
  const store = {
    async get() { return document; },
    async transition(_id, expected, next, updater) {
      if (!expected.includes(document.state)) return null;
      updater(document);
      document.state = next;
      return document;
    },
    async block(_id, detail) { document.state = "blocked"; document.blockDetail = detail; return document; },
    async unknown(_id, detail) { document.state = "unknown"; document.unknownDetail = detail; return document; },
    async mintAlias() { return { bindingId: "mailbnd_fixture", alias: "agent+fixture@example.com" }; },
    async releaseLock() {},
  };
  await runHostedSession({
    runId,
    store,
    dataEncryptionKey: dataKey,
    launchBrowser: (options) => chromium.launch({ ...options, executablePath: process.env.WINDOW_TEST_BROWSER_EXECUTABLE }),
    setupPage: async (page) => {
      await page.route(/https:\/\/(?:[^/]+\.)?booking\.com\/.*/i, async (route) => {
        const url = new URL(route.request().url());
        const body = url.pathname === "/searchresults.html" ? searchHtml
          : url.pathname === "/hotel/jp/window-fixture.html" ? propertyWithoutReserveHtml
            : "<!doctype html><title>Unknown fixture</title>";
        await route.fulfill({ status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body });
      });
    },
  });
  assert.equal(document.state, "blocked");
  assert.match(document.blockDetail, /provider-automation failure, not proof that no rooms are available/i);
  assert.equal(document.run.candidates.length, 1);
  assert.equal(document.run.candidates[0].preparationOutcome, "room_selection_failed");
  assert.match(document.run.candidates[0].preparationDetail, /pre-checkout control/i);
  assert.equal(document.run.preparationAttempts.length, 1);
  assert.ok(document.run.events.some((item) => item.title === "Live inventory normalized"));
  assert.ok(document.run.events.some((item) => item.title === "Exact-room verification did not complete"));
});

test("generic hotel navigation links are never treated as live property cards", { timeout: 60000 }, async (context) => {
  if (!process.env.WINDOW_TEST_BROWSER_EXECUTABLE) {
    context.skip("WINDOW_TEST_BROWSER_EXECUTABLE is required for the browser integration proof.");
    return;
  }
  const dataKey = randomBytes(32).toString("base64");
  const runId = "live_hosted_navigation_fixture";
  const document = {
    id: runId,
    state: "queued",
    profileHandle: "profile_1234567890abcdef1234567890abcdef",
    profileCipher: encryptJson({ givenName: "Ada", familyName: "Lovelace", phone: "+919876543210", countryCode: "IN" }, dataKey),
    run: initialRun(runId, contract()),
  };
  const store = {
    async get() { return document; },
    async transition(_id, expected, next, updater) {
      if (!expected.includes(document.state)) return null;
      updater(document);
      document.state = next;
      return document;
    },
    async block(_id, detail) { document.state = "blocked"; document.blockDetail = detail; return document; },
    async unknown(_id, detail) { document.state = "unknown"; document.unknownDetail = detail; return document; },
    async mintAlias() { return { bindingId: "mailbnd_fixture", alias: "agent+fixture@example.com" }; },
    async releaseLock() {},
  };
  await runHostedSession({
    runId,
    store,
    dataEncryptionKey: dataKey,
    launchBrowser: (options) => chromium.launch({ ...options, executablePath: process.env.WINDOW_TEST_BROWSER_EXECUTABLE }),
    setupPage: async (page) => {
      await page.route(/https:\/\/(?:[^/]+\.)?booking\.com\/.*/i, async (route) => {
        await route.fulfill({ status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: navigationOnlySearchHtml });
      });
    },
  });
  assert.equal(document.state, "blocked");
  assert.match(document.blockDetail, /provider error/i);
  assert.deepEqual(document.run.candidates, []);
});

test("a provider homepage redirect is reported as access failure, not no availability", { timeout: 60000 }, async (context) => {
  if (!process.env.WINDOW_TEST_BROWSER_EXECUTABLE) {
    context.skip("WINDOW_TEST_BROWSER_EXECUTABLE is required for the browser integration proof.");
    return;
  }
  const dataKey = randomBytes(32).toString("base64");
  const runId = "live_hosted_redirect_fixture";
  const document = {
    id: runId,
    state: "queued",
    profileHandle: "profile_1234567890abcdef1234567890abcdef",
    profileCipher: encryptJson({ givenName: "Ada", familyName: "Lovelace", phone: "+919876543210", countryCode: "IN" }, dataKey),
    run: initialRun(runId, contract()),
  };
  const store = {
    async get() { return document; },
    async transition(_id, expected, next, updater) {
      if (!expected.includes(document.state)) return null;
      updater(document);
      document.state = next;
      return document;
    },
    async block(_id, detail) { document.state = "blocked"; document.blockDetail = detail; return document; },
    async unknown(_id, detail) { document.state = "unknown"; document.unknownDetail = detail; return document; },
    async mintAlias() { return { bindingId: "mailbnd_fixture", alias: "agent+fixture@example.com" }; },
    async releaseLock() {},
  };
  await runHostedSession({
    runId,
    store,
    dataEncryptionKey: dataKey,
    launchBrowser: (options) => chromium.launch({ ...options, executablePath: process.env.WINDOW_TEST_BROWSER_EXECUTABLE }),
    setupPage: async (page) => {
      await page.route(/https:\/\/(?:[^/]+\.)?booking\.com\/.*/i, async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/searchresults.html") {
          await route.fulfill({ status: 302, headers: { location: "https://www.booking.com/index.en-gb.html" }, body: "" });
          return;
        }
        await route.fulfill({ status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: redirectedHomepageHtml });
      });
    },
  });
  assert.equal(document.state, "blocked");
  assert.match(document.blockDetail, /provider-access restriction, not proof that no rooms are available/i);
  assert.deepEqual(document.run.candidates, []);
});
