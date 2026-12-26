import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const playwrightPackage = process.env.WINDOW_PLAYWRIGHT_PACKAGE || "../../deploy/booking-api/node_modules/playwright";
const browserChannel = process.env.WINDOW_BROWSER_CHANNEL;
const { chromium } = require(playwrightPackage);
const extensionPath = new URL("../", import.meta.url).pathname.replace(/\/$/, "");
const profilePath = await mkdtemp(join(tmpdir(), "window-live-e2e-"));
let context;

try {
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
  const browserMessages = [];
  product.on("console", (message) => browserMessages.push(`console:${message.type()}:${message.text()}`));
  product.on("pageerror", (error) => browserMessages.push(`pageerror:${error.message}`));
  await product.goto("http://localhost:3000", { waitUntil: "domcontentloaded" });
  await product.waitForTimeout(1000);
  await product.evaluate(() => {
    window.__windowBridgeMessages = [];
    window.addEventListener("message", (event) => window.__windowBridgeMessages.push({
      data: event.data,
      origin: event.origin,
      sourceIsWindow: event.source === window,
    }));
    window.postMessage({ source: "window-product", type: "WINDOW_EXTENSION_PING" }, window.location.origin);
  });
  let background = context.serviceWorkers()[0];
  if (!background) background = await context.waitForEvent("serviceworker", { timeout: 15000 }).catch(() => null);
  if (!background) {
    throw new Error(`Extension service worker did not start. Pages: ${context.pages().map((page) => page.url()).join(", ")}; ${browserMessages.join("; ")}`);
  }
  background.on("console", (message) => browserMessages.push(`worker:${message.type()}:${message.text()}`));
  background.on("pageerror", (error) => browserMessages.push(`worker-error:${error.message}`));
  await product.locator("#execution-mode").selectOption("live_extension");
  await product.waitForFunction(() => document.querySelector("#execution-mode")?.value === "live_extension", null, { timeout: 5000 });
  try {
    await product.getByText(/Live bridge .* connected/).waitFor({ state: "visible", timeout: 15000 });
  } catch (error) {
    const body = await product.locator("body").innerText().catch(() => "<body unavailable>");
    const bridgeMessages = await product.evaluate(() => window.__windowBridgeMessages).catch(() => []);
    throw new Error(`Bridge did not connect. Worker: ${background.url()}; messages: ${browserMessages.join("; ")}; bridge messages: ${JSON.stringify(bridgeMessages)}; body: ${body}`, { cause: error });
  }

  await product.getByLabel("Your standing intent").fill(
    "Book me a 4-star hotel in Tokyo near Shinjuku for 2 adults and 1 room, October 12 to 15, 2026, under ₹100,000 per night. Free cancellation, no prepayment, pay at the property, breakfast included, guest rating above 8.5. Choose the best match and complete it.",
  );

  const bookingPagePromise = context.waitForEvent("page", { timeout: 15000 });
  await product.getByRole("button", { name: "Start live extension preparation" }).click();
  const bookingPage = await bookingPagePromise;
  try {
    await product.getByText("Prepared safely", { exact: true }).waitFor({ state: "visible", timeout: 120000 });
  } catch (error) {
    const productState = await product.locator(".run-panel").innerText().catch(() => "<run panel unavailable>");
    const providerState = await bookingPage.locator("body").innerText().then((text) => text.slice(0, 3000)).catch(() => "<provider body unavailable>");
    throw new Error(`Live preparation did not complete. Booking URL: ${bookingPage.url()}; messages: ${browserMessages.join("; ")}; product: ${productState}; provider: ${providerState}`, { cause: error });
  }
  await bookingPage.waitForLoadState("domcontentloaded");

  const bookingUrl = bookingPage.url();
  const selectedRates = await bookingPage.locator('[data-testid="select-room-trigger"]').evaluateAll(
    (elements) => elements.filter((element) => element.value !== "0").map((element) => ({ value: element.value, rateId: element.getAttribute("data-block-id") })),
  );
  const receiptText = await product.locator(".receipt").innerText();

  assert.match(bookingUrl, /booking\.com\/hotel\//);
  assert.doesNotMatch(bookingUrl, /\/book\.html/);
  assert.equal(selectedRates.length, 1);
  assert.equal(selectedRates[0].value, "1");
  assert.match(receiptText, /Reservation reference\s+Not created/i);
  assert.match(receiptText, /Actual charge\s+₹0/i);
  assert.match(receiptText, /No reservation button pressed/i);

  process.stdout.write(JSON.stringify({
    status: "prepared_live",
    bookingUrl,
    selectedRate: selectedRates[0],
    reservationCreated: false,
    chargedAmount: 0,
  }, null, 2));
} finally {
  if (context) await context.close();
  await rm(profilePath, { recursive: true, force: true });
}
