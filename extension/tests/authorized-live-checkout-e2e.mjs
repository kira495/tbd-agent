import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

const AUTHORIZATION = "one_guest_checkout_navigation_no_pii_no_submit";
if (process.env.WINDOW_LIVE_HOLD_AUTHORIZATION !== AUTHORIZATION) {
  throw new Error(`Refusing live hold-capable navigation. Set WINDOW_LIVE_HOLD_AUTHORIZATION=${AUTHORIZATION} only after explicit user authorization.`);
}

const require = createRequire(import.meta.url);
const playwrightPackage = process.env.WINDOW_PLAYWRIGHT_PACKAGE || "../../deploy/booking-api/node_modules/playwright";
const browserChannel = process.env.WINDOW_BROWSER_CHANNEL;
const { chromium } = require(playwrightPackage);
const extensionPath = new URL("../", import.meta.url).pathname.replace(/\/$/, "");
const productUrl = process.env.WINDOW_PRODUCT_URL || "http://localhost:3000";
const profilePath = await mkdtemp(join(tmpdir(), "window-authorized-live-checkout-"));
const evidencePath = "/private/tmp/window-live-checkout-evidence.json";
let context;
let authorizationSpent = false;

async function recordEvidence(value) {
  await writeFile(evidencePath, `${JSON.stringify({ recordedAt: new Date().toISOString(), ...value }, null, 2)}\n`, { mode: 0o600 });
}

function safeUrl(value) {
  const url = new URL(value);
  return `${url.origin}${url.pathname}`;
}

try {
  await recordEvidence({ status: "starting", authorizationSpent: false, profileDisclosed: false, reservationSubmitted: false, chargedAmount: 0 });
  context = await chromium.launchPersistentContext(profilePath, {
    headless: false,
    ...(browserChannel ? { channel: browserChannel } : {}),
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      "--no-first-run",
      "--disable-default-apps",
    ],
  });

  const product = context.pages()[0] || await context.newPage();
  const diagnostics = [];
  product.on("console", (message) => diagnostics.push(`product:${message.type()}:${message.text()}`));
  product.on("pageerror", (error) => diagnostics.push(`product-error:${error.message}`));
  await product.goto(productUrl, { waitUntil: "domcontentloaded" });
  await product.waitForTimeout(1000);
  let background = context.serviceWorkers()[0];
  if (!background) background = await context.waitForEvent("serviceworker", { timeout: 15000 });
  background.on("console", (message) => diagnostics.push(`worker:${message.type()}:${message.text()}`));
  background.on("pageerror", (error) => diagnostics.push(`worker-error:${error.message}`));

  await product.locator("#execution-mode").selectOption("live_extension");
  await product.getByText(/Live bridge .* connected/).waitFor({ state: "visible", timeout: 15000 });

  const profilePagePromise = context.waitForEvent("page", { timeout: 15000 });
  await product.getByRole("button", { name: "Set session guest profile" }).click();
  const profilePage = await profilePagePromise;
  await profilePage.getByLabel("Given name").fill("Window");
  await profilePage.getByLabel("Family name").fill("Fixture");
  await profilePage.getByLabel("Email").fill("window-guest@example.com");
  await profilePage.getByLabel("Phone, including country code").fill("+919999999999");
  await profilePage.getByLabel("Residence country code").fill("IN");
  await profilePage.getByRole("button", { name: "Store for this session" }).click();
  await product.getByText("Session guest profile ready").waitFor({ state: "visible", timeout: 10000 });

  await product.getByLabel("Your standing intent").fill(
    "Book me a hotel in Tokyo for 2 adults and 1 room, October 12 to 15, 2026, under ₹200,000 per night. Free cancellation, no prepayment, pay at the property. Choose the best match and complete it.",
  );
  const bookingPagePromise = context.waitForEvent("page", { timeout: 15000 });
  await product.getByRole("button", { name: "Start live extension preparation" }).click();
  const bookingPage = await bookingPagePromise;

  try {
    const preparationOutcome = await Promise.race([
      product.getByText("Prepared safely", { exact: true }).waitFor({ state: "visible", timeout: 120000 }).then(() => "prepared"),
      product.getByText("Safely refused", { exact: true }).waitFor({ state: "visible", timeout: 120000 }).then(() => "blocked"),
    ]);
    if (preparationOutcome === "blocked") {
      const candidates = await product.locator(".candidate").allInnerTexts();
      const sessionState = await background.evaluate(async () => chrome.storage.session.get("windowJobs"));
      const failedJob = Array.from(sessionState.windowJobs || []).find((item) => item.stage === "blocked");
      const priceElements = await bookingPage.locator('[data-testid="property-card"]').first().locator("[data-testid], span, div").evaluateAll((elements) => elements
        .filter((element) => /₹|\bINR\b|tax|fee|price/i.test(element.textContent || ""))
        .slice(0, 80)
        .map((element) => ({
          tag: element.tagName.toLowerCase(),
          testId: element.getAttribute("data-testid"),
          ariaLabel: element.getAttribute("aria-label"),
          text: String(element.textContent || "").replace(/\s+/g, " ").trim().slice(0, 300),
        })));
      const failure = new Error("Live preparation found no eligible current property; hold authorization remains unused.");
      failure.evidence = {
        candidates: candidates.slice(0, 20),
        selected: failedJob?.selected || null,
        rates: (failedJob?.rates || []).slice(0, 12),
        priceElements,
        providerPage: safeUrl(bookingPage.url()),
      };
      throw failure;
    }
  } catch (error) {
    if (error.evidence) throw error;
    const productState = await product.locator(".run-panel").innerText().catch(() => "<run unavailable>");
    const providerState = await bookingPage.locator("body").innerText().then((text) => text.slice(0, 2500)).catch(() => "<provider unavailable>");
    throw new Error(`Live preparation failed before hold authorization. Booking page: ${safeUrl(bookingPage.url())}; diagnostics: ${diagnostics.join("; ")}; product: ${productState}; provider: ${providerState}`, { cause: error });
  }

  assert.match(bookingPage.url(), /booking\.com\/hotel\//);
  assert.doesNotMatch(bookingPage.url(), /\/book\.html/);
  await product.getByRole("button", { name: "Review exact checkout gate" }).click();
  const consent = product.getByLabel(/I authorize this exact, one-use navigation/);
  await consent.waitFor({ state: "visible", timeout: 10000 });
  const review = await product.locator(".confirmation-review").innerText();
  assert.match(review, /All-in amount/i);
  assert.match(review, /temporary hold/i);
  assert.doesNotMatch(review, /window-guest@example\.com|9999999999/);
  await recordEvidence({ status: "prepared_safe", authorizationSpent: false, review, profileDisclosed: false, reservationSubmitted: false, chargedAmount: 0 });
  await consent.check();

  authorizationSpent = true;
  await recordEvidence({ status: "dispatching_unknown_until_proven", authorizationSpent: true, profileDisclosed: false, reservationSubmitted: false, chargedAmount: 0 });
  await product.getByRole("button", { name: "Authorize guest-checkout preparation" }).click();

  const outcome = await Promise.race([
    product.getByText("Guest form ready", { exact: true }).waitFor({ state: "visible", timeout: 45000 }).then(() => "ready"),
    product.getByText("Do not retry", { exact: true }).waitFor({ state: "visible", timeout: 45000 }).then(() => "unknown"),
  ]).catch(() => "unknown");

  const storage = await background.evaluate(async () => chrome.storage.session.get(["windowGuestProfile", "windowJobs"]));
  const job = Array.from(storage.windowJobs || []).find((item) => item.checkoutEffect?.dispatchAttempts === 1);
  assert.ok(job, "The single hold-capable logical effect must be present in session storage.");
  assert.equal(job.checkoutEffect.dispatchAttempts, 1);
  assert.equal(storage.windowGuestProfile.usesRemaining, 1);

  if (outcome === "ready") {
    assert.match(bookingPage.url(), /booking\.com\/book\.html/);
    const fields = await bookingPage.locator('input[name="firstname"], input[name="lastname"], input[name="email"], input[name="phone"]').evaluateAll(
      (elements) => elements.map((element) => element.value),
    );
    assert.ok(fields.length >= 4);
    assert.ok(fields.every((value) => value === ""));
    const finalControl = bookingPage.getByRole("button", { name: /complete booking|book now|confirm booking/i });
    assert.equal(await finalControl.count(), 1);
    const receipt = await product.locator(".receipt").innerText();
    assert.match(receipt, /(?:Reservation|Provider) reference\s+Not created/i);
    assert.match(receipt, /Actual charge\s+₹0/i);
    assert.match(receipt, /Final reservation control observed but not pressed/i);
    const evidence = {
      status: "guest_checkout_ready",
      providerPage: safeUrl(bookingPage.url()),
      exactConfirmationConsumed: true,
      dispatchAttempts: 1,
      signedOutFreshBrowserProfile: true,
      guestFieldsEmpty: true,
      profileDisclosed: false,
      reservationSubmitted: false,
      chargedAmount: 0,
      outcomeEvidence: job.outcomeEvidence || null,
    };
    await recordEvidence(evidence);
    process.stdout.write(JSON.stringify(evidence, null, 2));
  } else {
    const receipt = await product.locator(".receipt").innerText().catch(() => "");
    assert.match(receipt, /do not retry|outcome is not proven|possible temporary inventory hold/i);
    assert.equal(job.checkoutEffect.phase, "unknown");
    const evidence = {
      status: "unknown",
      providerPage: safeUrl(bookingPage.url()),
      exactConfirmationConsumed: true,
      dispatchAttempts: 1,
      signedOutFreshBrowserProfile: true,
      profileDisclosed: false,
      reservationSubmitted: false,
      chargedAmount: 0,
      blindRetry: false,
      effectStatus: job.checkoutEffect.phase,
      outcomeEvidence: job.outcomeEvidence || null,
      proof: job.receipt?.proof || [],
    };
    await recordEvidence(evidence);
    process.stdout.write(JSON.stringify(evidence, null, 2));
  }
} catch (error) {
  await recordEvidence({
    status: authorizationSpent ? "unknown" : "failed_before_authorization",
    authorizationSpent,
    profileDisclosed: false,
    reservationSubmitted: false,
    chargedAmount: 0,
    blindRetry: authorizationSpent ? false : null,
    error: String(error?.message || error).slice(0, 1000),
    ...(error?.evidence || {}),
  });
  throw error;
} finally {
  if (context) await context.close();
  await rm(profilePath, { recursive: true, force: true });
  if (authorizationSpent) process.stderr.write("\nOne live hold-capable authorization was spent; this run must not be retried automatically.\n");
}
