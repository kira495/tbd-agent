import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const playwrightPackage = process.env.WINDOW_PLAYWRIGHT_PACKAGE || "playwright";
const { chromium } = require(playwrightPackage);

const brokerToken = process.env.WINDOW_LOCAL_BROKER_TOKEN;
if (!brokerToken) {
  throw new Error("WINDOW_LOCAL_BROKER_TOKEN is required. Use the ephemeral token printed by start_live_booking_broker.sh.");
}

const extensionPath = new URL("../extension/", import.meta.url).pathname.replace(/\/$/, "");
const productUrl = process.env.WINDOW_PRODUCT_URL || "http://localhost:3001";
const browserExecutable = process.env.WINDOW_BROWSER_EXECUTABLE;
const profilePath = await mkdtemp(join(tmpdir(), "window-attended-live-booking-"));
let context;

try {
  context = await chromium.launchPersistentContext(profilePath, {
    headless: false,
    ...(browserExecutable ? { executablePath: browserExecutable } : {}),
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      "--disable-features=DisableLoadExtensionCommandLineSwitch",
      "--no-first-run",
      "--disable-default-apps",
    ],
  });

  let background = context.serviceWorkers()[0];
  if (!background) background = await context.waitForEvent("serviceworker", { timeout: 15_000 });
  await background.evaluate(async ({ token }) => chrome.storage.session.set({
    windowBrokerUrl: "http://127.0.0.1:8765",
    windowBrokerToken: token,
  }), { token: brokerToken });

  const product = context.pages()[0] || await context.newPage();
  await product.goto(productUrl, { waitUntil: "domcontentloaded" });
  process.stdout.write(`Attended live-booking browser ready at ${productUrl}\n`);
  process.stdout.write("Use the visible Window UI. Close the browser when the test is finished.\n");

  await new Promise((resolve) => context.once("close", resolve));
} finally {
  if (context) await context.close().catch(() => {});
  await rm(profilePath, { recursive: true, force: true });
}
