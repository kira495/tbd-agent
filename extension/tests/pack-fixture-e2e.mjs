import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";

const require = createRequire(import.meta.url);
const { chromium } = require("../../deploy/booking-api/node_modules/playwright");
const pack = JSON.parse(await readFile(new URL("../../packs/booking.com/hotel.search_and_book.v1/pack.json", import.meta.url), "utf8"));
const bundle = JSON.parse(await readFile(new URL("../../packs/booking.com/hotel.search_and_book.v1/fixtures/recorded.json", import.meta.url), "utf8"));

function selectorSkeleton(selector) {
  if (/property-card/.test(selector)) return '<article data-testid="property-card">Fixture property</article>';
  if (/select-room-trigger/.test(selector)) return '<select data-testid="select-room-trigger"><option>Fixture rate</option></select>';
  if (/input\[name='firstname'\]/.test(selector)) return '<input name="firstname" />';
  if (/button\[type='submit'\]/.test(selector)) return '<button type="submit">Complete booking</button>';
  if (/confirmation|booking-number|reservation-number/.test(selector)) return '<strong data-testid="confirmation-number">BDC-FIXTURE-001</strong>';
  return "";
}

function htmlFor(fixture, recognizer) {
  const snapshot = fixture.snapshot;
  const elements = recognizer.predicates.filter((predicate) => predicate.selector).map((predicate) => selectorSkeleton(predicate.selector)).join("");
  return `<!doctype html><html><head><title>${snapshot.title}</title></head><body><h1>${snapshot.heading}</h1>${elements}<main>${snapshot.payload.bodyText || ""}</main></body></html>`;
}

const browser = await chromium.launch({ headless: true });
let realProviderRequests = 0;
try {
  const page = await browser.newPage();
  await page.route("https://*.booking.com/**", async (route) => {
    const fixture = bundle.fixtures.find((candidate) => candidate.snapshot.url === route.request().url());
    if (!fixture) { realProviderRequests += 1; await route.abort(); return; }
    const recognizer = pack.state_recognizers.find((candidate) => candidate.state === fixture.expected_state);
    await route.fulfill({ status: 200, contentType: "text/html", body: htmlFor(fixture, recognizer) });
  });
  for (const fixture of bundle.fixtures) {
    const recognizer = pack.state_recognizers.find((candidate) => candidate.state === fixture.expected_state);
    await page.goto(fixture.snapshot.url, { waitUntil: "domcontentloaded" });
    const matched = await page.evaluate(({ predicates, patterns }) => predicates.map((predicate) => {
      if (predicate.kind === "selector_exists" || predicate.kind === "field_present") return Boolean(document.querySelector(predicate.selector));
      const pattern = new RegExp(patterns[predicate.pattern_ref], "i");
      if (predicate.kind === "url_path") return pattern.test(location.pathname);
      if (predicate.kind === "title_matches") return pattern.test(document.title);
      if (predicate.kind === "text_matches") return pattern.test(document.body.innerText);
      return false;
    }), { predicates: recognizer.predicates, patterns: pack.pattern_library });
    assert.ok(matched.every(Boolean), fixture.name);
  }
  assert.equal(realProviderRequests, 0);
  console.log(JSON.stringify({ fixtures: bundle.fixtures.length, recognized: true, realProviderRequests }));
} finally {
  await browser.close();
}
