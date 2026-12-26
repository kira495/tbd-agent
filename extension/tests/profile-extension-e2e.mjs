import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const playwrightPackage = process.env.WINDOW_PLAYWRIGHT_PACKAGE || "../../deploy/booking-api/node_modules/playwright";
const { chromium } = require(playwrightPackage);
const extensionPath = new URL("../", import.meta.url).pathname.replace(/\/$/, "");
const profilePath = await mkdtemp(join(tmpdir(), "window-profile-e2e-"));
let context;

try {
  context = await chromium.launchPersistentContext(profilePath, {
    headless: false,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      "--no-first-run",
      "--disable-default-apps",
    ],
  });
  const product = context.pages()[0] || await context.newPage();
  await product.goto("http://localhost:3000", { waitUntil: "domcontentloaded" });
  await product.waitForTimeout(1000);
  let background = context.serviceWorkers()[0];
  if (!background) background = await context.waitForEvent("serviceworker", { timeout: 15000 });

  await product.locator("#execution-mode").selectOption("live_extension");
  await product.getByText(/Live bridge .* connected/).waitFor({ state: "visible", timeout: 15000 });
  const profilePagePromise = context.waitForEvent("page", { timeout: 15000 });
  await product.getByRole("button", { name: "Set session guest profile" }).click();
  const profilePage = await profilePagePromise;
  await profilePage.waitForLoadState("domcontentloaded");

  await profilePage.getByLabel("Given name").fill("Ada");
  await profilePage.getByLabel("Family name").fill("Lovelace");
  await profilePage.getByLabel("Email").fill("ada@example.com");
  await profilePage.getByLabel("Phone, including country code").fill("+919876543210");
  await profilePage.getByLabel("Residence country code").fill("IN");
  await profilePage.getByRole("button", { name: "Store for this session" }).click();
  await profilePage.getByText(/Ready until/).waitFor({ state: "visible", timeout: 10000 });
  await product.getByText("Session guest profile ready").waitFor({ state: "visible", timeout: 10000 });

  const storage = await background.evaluate(async () => ({
    session: await chrome.storage.session.get("windowGuestProfile"),
    local: await chrome.storage.local.get(null),
    sync: await chrome.storage.sync.get(null),
  }));
  const productText = await product.locator("body").innerText();
  assert.equal(storage.session.windowGuestProfile.profile.email, "ada@example.com");
  assert.deepEqual(storage.local, {});
  assert.deepEqual(storage.sync, {});
  assert.doesNotMatch(productText, /ada@example\.com|9876543210/);
  if (process.env.WINDOW_PROFILE_SCREENSHOT_PATH) {
    await product.screenshot({ path: process.env.WINDOW_PROFILE_SCREENSHOT_PATH, fullPage: true });
  }

  process.stdout.write(JSON.stringify({
    status: "profile_ready",
    extensionVersion: await background.evaluate(() => chrome.runtime.getManifest().version),
    sessionOnly: true,
    rawProfileVisibleToProduct: false,
  }, null, 2));
} finally {
  if (context) await context.close();
  await rm(profilePath, { recursive: true, force: true });
}
