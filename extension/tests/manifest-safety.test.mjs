import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
const [backgroundSource, lodgingRuntimeSource] = await Promise.all([
  readFile(new URL("../background.js", import.meta.url), "utf8"),
  readFile(new URL("../content/lodging-runtime.js", import.meta.url), "utf8"),
]);

test("extension manifest remains MV3 and capability-scoped", () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.host_permissions.includes("<all_urls>"), false);
  assert.deepEqual(manifest.permissions.sort(), ["storage", "tabs"]);
  assert.ok(manifest.host_permissions.every((origin) => /booking\.com|calendly\.com|localhost|127\.0\.0\.1|window-autonomous-agent/.test(origin)));
});

test("content scripts are restricted to the product bridge and registered providers", () => {
  assert.equal(manifest.options_page, "options/profile.html");
  assert.deepEqual(manifest.content_scripts.map((entry) => entry.js), [
    ["content/product-bridge.js"],
    ["lib/page-snapshot-core.js", "lib/site-pack-core.js", "content/site-runtime.js", "packs/booking.js", "lib/verticals/lodging-core.js", "content/lodging-runtime.js"],
    ["lib/page-snapshot-core.js", "lib/site-pack-core.js", "content/site-runtime.js", "packs/calendly.js"],
  ]);
  assert.equal(manifest.content_scripts.flatMap((entry) => entry.matches).includes("<all_urls>"), false);
});

test("the live bridge exposes only the generic provider protocol", () => {
  assert.doesNotMatch(backgroundSource, /WINDOW_BOOKING_/);
  assert.doesNotMatch(lodgingRuntimeSource, /WINDOW_BOOKING_/);
  assert.match(lodgingRuntimeSource, /WINDOW_STATE_RESULT/);
  assert.match(lodgingRuntimeSource, /WINDOW_PROVIDER_ERROR/);
});
