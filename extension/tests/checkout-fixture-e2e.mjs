import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";

const require = createRequire(import.meta.url);
const playwrightPackage = process.env.WINDOW_PLAYWRIGHT_PACKAGE || "../../deploy/booking-api/node_modules/playwright";
const browserChannel = process.env.WINDOW_BROWSER_CHANNEL;
const browserExecutable = process.env.WINDOW_BROWSER_EXECUTABLE;
const { chromium } = require(playwrightPackage);
const extensionPath = new URL("../", import.meta.url).pathname.replace(/\/$/, "");
const productUrl = process.env.WINDOW_PRODUCT_URL || "http://localhost:3000";
const checkoutDrift = process.env.WINDOW_FIXTURE_CHECKOUT_DRIFT === "1";
const reloadRecovery = process.env.WINDOW_FIXTURE_RELOAD_RECOVERY === "1";
const profilePath = await mkdtemp(join(tmpdir(), "window-checkout-fixture-"));
let context;
let brokerProcess;
let interceptedProviderRequests = 0;
const brokerToken = "fixture-broker-token-0123456789";

const searchHtml = `<!doctype html><html><head><meta charset="utf-8" /><title>Tokyo properties</title></head><body>
  <main>
    <h1>Tokyo: 1 properties found</h1>
    <article data-testid="property-card">
      <a data-testid="title-link" href="https://www.booking.com/hotel/jp/window-fixture.html"><span data-testid="title">Window Fixture Hotel</span></a>
      <button aria-label="4 out of 5"><span data-testid="rating-stars">4 stars</span></button>
      <div data-testid="review-score">9.1 Wonderful 1,234 reviews</div>
      <span data-testid="address-link">Shinjuku Area, Tokyo</span>
      <div>Deluxe King Room</div>
      <div>Breakfast included</div>
      <div>Free cancellation</div>
      <div>No prepayment needed · Pay at the property</div>
      <span data-testid="price-and-discounted-price">₹ 150,000</span>
      <span data-testid="taxes-and-charges">Includes taxes and fees</span>
    </article>
  </main>
</body></html>`;

const propertyHtml = `<!doctype html><html><head><meta charset="utf-8" /><title>Window Fixture Hotel</title></head><body>
  <h2>Window Fixture Hotel</h2>
  <table><tbody><tr>
    <td><div id="fixture-room-name">Deluxe King Room</div></td>
    <td><div data-block-id="fixture-rate">Max. people: 2 · Price includes taxes and fees · Breakfast included · Free cancellation before October 10, 2026 · No prepayment</div></td>
    <td><select data-testid="select-room-trigger" data-block-id="fixture-rate" aria-describedby="fixture-room-name"><option value="0">0</option><option value="1">1 (₹ 150,000)</option></select></td>
  </tr></tbody></table>
  <form action="https://www.booking.com/book.html?fixture=1" method="get"><input type="hidden" name="fixture" value="1" /><button type="submit">I'll reserve</button></form>
</body></html>`;

const checkoutHtml = `<!doctype html><html><head><meta charset="utf-8" /><title>Booking.com: Your details</title></head><body>
  <h1>Your details</h1>
  <h2>Window Fixture Hotel</h2>
  <p>Deluxe King Room</p>
  <p>Total price INR 150,000</p>
  <p>Free cancellation until October 10, 2026. Cancel after that and a fee of INR 75,000 applies.</p>
  <p>No prepayment needed. Pay at the property.</p>
  <form action="https://www.booking.com/book.html?fixture=final" method="post"><input name="firstname" autocomplete="given-name" /><input name="lastname" autocomplete="family-name" /><input name="email" type="email" autocomplete="email" /><select name="cc1" autocomplete="country"><option value="in">India</option></select><select name="countryCode" aria-label="Select your country or region"><option value="in">India +91</option></select><input name="phoneNumber" type="text" /><button type="submit">Next: Final details</button></form>
</body></html>`;

const finalReviewHtml = `<!doctype html><html><head><meta charset="utf-8" /><title>Booking.com: Final details</title></head><body>
  <h1>Review and complete your booking</h1>
  <h2>Window Fixture Hotel</h2>
  <p>Deluxe King Room</p>
  <p>Total price INR 150,000</p>
  <p>Free cancellation until October 10, 2026. Cancel after that and a fee of INR 75,000 applies.</p>
  <p>No prepayment needed. Pay at the property.</p>
  <form id="final-reservation"><button type="submit">Complete booking</button></form>
  <script>window.__finalSubmitCount = 0; document.querySelector('#final-reservation').addEventListener('submit', (event) => { event.preventDefault(); window.__finalSubmitCount += 1; document.title = 'Booking.com: Confirmation'; document.body.innerHTML = '<h1>Your booking is confirmed</h1><h2>Window Fixture Hotel</h2><p>October 12 to October 15, 2026</p><p>Total price INR 150,000</p><strong data-testid="confirmation-number">Booking reference: BDC-LIVE-FIXTURE-001</strong>'; });</script>
</body></html>`;

const driftCheckoutHtml = `<!doctype html><html><head><meta charset="utf-8" /><title>Changed checkout</title></head><body><h1>Provider checkout changed</h1><p>Total will be calculated later.</p><input name="firstname" /><button type="submit">Continue</button></body></html>`;

try {
  brokerProcess = spawn("python3", ["-m", "tbd_agent.guest_broker_service"], {
    cwd: new URL("../../", import.meta.url).pathname,
    env: {
      ...process.env,
      PYTHONPATH: "src",
      WINDOW_LOCAL_BROKER_TOKEN: brokerToken,
      WINDOW_ALLOW_REAL_PROFILE: "1",
      WINDOW_AGENT_MAILBOX: "agent-mailbox@example.com",
      WINDOW_LOCAL_BROKER_STATE_DIR: join(profilePath, "broker-state"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch("http://127.0.0.1:8765/healthz");
      if (response.ok) break;
    } catch { /* broker is starting */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (attempt === 49) throw new Error("The fixture guest broker did not start.");
  }
  context = await chromium.launchPersistentContext(profilePath, {
    headless: false,
    ...(browserExecutable ? { executablePath: browserExecutable } : browserChannel ? { channel: browserChannel } : {}),
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      "--disable-features=DisableLoadExtensionCommandLineSwitch",
      "--no-first-run",
      "--disable-default-apps",
    ],
  });
  await context.route(/https:\/\/(?:[^/]+\.)?booking\.com\/.*/i, async (route) => {
    interceptedProviderRequests += 1;
    const url = new URL(route.request().url());
    const body = url.pathname === "/searchresults.html" ? searchHtml
      : url.pathname === "/hotel/jp/window-fixture.html" ? propertyHtml
        : url.pathname === "/book.html" ? (checkoutDrift ? driftCheckoutHtml : route.request().method() === "POST" ? finalReviewHtml : checkoutHtml)
          : "<!doctype html><title>Unrecognized fixture</title>";
    await route.fulfill({ status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body });
  });

  const product = context.pages()[0] || await context.newPage();
  let allowRunPersistence = !reloadRecovery;
  await product.route("**/api/runs", async (route) => {
    if (route.request().method() === "POST" && !allowRunPersistence) {
      await route.abort("failed");
      return;
    }
    await route.continue();
  });
  const messages = [];
  product.on("console", (message) => messages.push(`product:${message.type()}:${message.text()}`));
  product.on("pageerror", (error) => messages.push(`product-error:${error.message}`));
  await product.goto(productUrl, { waitUntil: "domcontentloaded" });
  await product.waitForTimeout(1000);
  let background = context.serviceWorkers()[0];
  if (!background) background = await context.waitForEvent("serviceworker", { timeout: 15000 });
  await background.evaluate(async ({ brokerToken }) => chrome.storage.session.set({
    windowBrokerUrl: "http://127.0.0.1:8765",
    windowBrokerToken: brokerToken,
  }), { brokerToken });
  background.on("console", (message) => messages.push(`worker:${message.type()}:${message.text()}`));
  background.on("pageerror", (error) => messages.push(`worker-error:${error.message}`));
  await product.locator("#execution-mode").selectOption("live_extension");
  await product.getByText(/Live bridge .* connected/).waitFor({ state: "visible", timeout: 15000 });

  const profilePagePromise = context.waitForEvent("page", { timeout: 15000 });
  await product.getByRole("button", { name: "Set session guest profile" }).click();
  const profilePage = await profilePagePromise;
  await profilePage.getByLabel("Given name").fill("Ada");
  await profilePage.getByLabel("Family name").fill("Lovelace");
  await profilePage.getByLabel("Email").fill("ada@example.com");
  await profilePage.getByLabel("Phone, including country code").fill("+919876543210");
  await profilePage.getByLabel("Residence country code").fill("IN");
  await profilePage.getByRole("button", { name: "Store for this session" }).click();
  await product.getByText("Session guest profile ready").waitFor({ state: "visible", timeout: 10000 });

  await product.getByLabel("Your standing intent").fill("Book me a 4-star hotel in Tokyo near Shinjuku for 2 adults and 1 room, October 12 to 15, 2026, under ₹60,000 per night. Free cancellation, no prepayment, pay at the property, breakfast included, guest rating above 8.5. Choose the best match and complete it.");
  const bookingPagePromise = context.waitForEvent("page", { timeout: 15000 });
  await product.getByRole("button", { name: "Start live extension preparation" }).click();
  const bookingPage = await bookingPagePromise;
  try {
    await product.getByText("Prepared safely", { exact: true }).waitFor({ state: "visible", timeout: 30000 });
  } catch (error) {
    const productState = await product.locator(".run-panel").innerText().catch(() => "<run unavailable>");
    const providerState = await bookingPage.locator("body").innerText().catch(() => "<provider unavailable>");
    throw new Error(`Fixture preparation failed. URL: ${bookingPage.url()}; messages: ${messages.join("; ")}; product: ${productState}; provider: ${providerState}`, { cause: error });
  }

  await product.getByRole("button", { name: "Review exact checkout gate" }).click();
  const consent = product.getByLabel(/I authorize this exact, one-use navigation/);
  await consent.waitFor({ state: "visible", timeout: 10000 });
  await consent.check();
  await product.getByRole("button", { name: "Authorize guest-checkout preparation" }).click();
  await bookingPage.waitForURL(/^https:\/\/www\.booking\.com\/book\.html/, { timeout: 30000 });
  assert.match(bookingPage.url(), /^https:\/\/www\.booking\.com\/book\.html/);
  let output;
  if (checkoutDrift) {
    await product.getByText("Do not retry", { exact: true }).waitFor({ state: "visible", timeout: 30000 });
    const receipt = await product.locator(".receipt").innerText();
    assert.match(receipt, /outcome is not proven|possible temporary inventory hold/i);
    assert.match(receipt, /Dispatch attempts: 1/i);
    const storage = await background.evaluate(async () => chrome.storage.session.get(["windowGuestProfile", "windowJobs"]));
    const job = storage.windowJobs.find((item) => item.stage === "unknown");
    assert.equal(job.checkoutEffect.phase, "unknown");
    assert.equal(job.checkoutEffect.dispatchAttempts, 1);
    assert.equal(storage.windowGuestProfile.usesRemaining, 1);
    let reloadRecoveredWithoutRedispatch = false;
    if (reloadRecovery) {
      assert.equal(job.uiAcknowledgedAt, null);
      allowRunPersistence = true;
      await product.reload({ waitUntil: "domcontentloaded" });
      await product.getByText("Do not retry", { exact: true }).waitFor({ state: "visible", timeout: 15000 });
      await product.getByText(job.runId, { exact: true }).waitFor({ state: "visible", timeout: 10000 });
      const recoveredStorage = await background.evaluate(async () => chrome.storage.session.get("windowJobs"));
      const recoveredJob = recoveredStorage.windowJobs.find((item) => item.runId === job.runId);
      assert.equal(recoveredJob.stage, "unknown");
      assert.equal(recoveredJob.checkoutEffect.dispatchAttempts, 1);
      reloadRecoveredWithoutRedispatch = true;
    }
    output = { status: "unknown", dispatchAttempts: 1, blindRetry: false, reloadRecoveredWithoutRedispatch, profileDisclosed: false, reservationSubmitted: false, interceptedProviderRequests, realProviderRequests: 0 };
  } else {
    await product.getByText("Guest form ready", { exact: true }).waitFor({ state: "visible", timeout: 30000 });
    const fields = await bookingPage.locator('input[name="firstname"], input[name="lastname"], input[name="email"], input[name="phoneNumber"]').evaluateAll((elements) => elements.map((element) => element.value));
    assert.deepEqual(fields, ["", "", "", ""]);
    assert.equal(await bookingPage.getByRole("button", { name: "Next: Final details" }).count(), 1);
    const receipt = await product.locator(".receipt").innerText();
    assert.match(receipt, /(?:Reservation|Provider) reference\s+Not created/i);
    assert.match(receipt, /Immediate charge\s+₹0/i);
    assert.match(receipt, /guest-details|guest form|not pressed/i);
    await product.getByLabel(/I authorize this exact one-use real guest disclosure/).check();
    await product.getByRole("button", { name: "Authorize real guest disclosure and arm" }).click();
    await product.getByText("Armed · not submitted", { exact: true }).waitFor({ state: "visible", timeout: 30000 });
    assert.equal(await bookingPage.getByRole("button", { name: "Complete booking" }).count(), 1);
    assert.equal(await bookingPage.evaluate(() => window.__finalSubmitCount), 0);
    let storage = await background.evaluate(async () => chrome.storage.session.get(["windowGuestProfile", "windowJobs"]));
    let job = storage.windowJobs.find((item) => item.stage === "armed");
    assert.equal(job.checkoutEffect.phase, "succeeded");
    assert.equal(job.checkoutEffect.dispatchAttempts, 1);
    assert.equal(storage.windowGuestProfile.usesRemaining, 1);
    assert.equal(job.disclosureReceipt.placeholder, false);
    assert.equal(job.disclosureFinalSubmissionAllowed, true);
    assert.equal("fields" in job.disclosureReceipt, false);
    assert.equal(job.disclosureReceipt.items.length, 5);
    assert.match(job.disclosureReceipt.items.find((item) => item.field_name === "email").source, /email_alias:plus/);
    await product.getByRole("button", { name: "Review final reservation terms" }).click();
    const finalConsent = product.getByLabel(/I authorize one exact final reservation submission/);
    await finalConsent.waitFor({ state: "visible", timeout: 10000 });
    await finalConsent.check();
    await product.getByRole("button", { name: "Confirm and book once" }).click();
    await product.getByText("Booked · verified", { exact: true }).waitFor({ state: "visible", timeout: 30000 });
    assert.equal(await bookingPage.evaluate(() => window.__finalSubmitCount), 1);
    storage = await background.evaluate(async () => chrome.storage.session.get(["windowGuestProfile", "windowJobs"]));
    job = storage.windowJobs.find((item) => item.stage === "succeeded");
    assert.equal(job.reservationEffect.phase, "succeeded");
    assert.equal(job.reservationEffect.dispatchAttempts, 1);
    assert.equal(job.reservationEffect.providerReference, "BDC-LIVE-FIXTURE-001");
    assert.equal(storage.windowGuestProfile, undefined);
    output = { status: "succeeded", exactCheckoutConfirmationConsumed: true, exactFinalConfirmationConsumed: true, potentialHoldWasFixtureOnly: true, realProfileDisclosed: true, purposeBoundItems: 5, emailAliasScheme: "plus", finalControlRecognized: true, finalControlPressed: true, reservationSubmitted: true, providerReference: job.reservationEffect.providerReference, chargedAmount: 0, committedAmount: 150000, checkoutDispatchAttempts: 1, finalDispatchAttempts: 1, interceptedProviderRequests, realProviderRequests: 0 };
  }
  assert.doesNotMatch(await product.locator("body").innerText(), /ada@example\.com|9876543210/);
  assert.ok(interceptedProviderRequests >= 3, "Search, property, and checkout must all be served by the intercepted provider fixture.");
  process.stdout.write(JSON.stringify(output, null, 2));
} finally {
  if (context) await context.close();
  if (brokerProcess && brokerProcess.exitCode === null) brokerProcess.kill("SIGTERM");
  await rm(profilePath, { recursive: true, force: true });
}
