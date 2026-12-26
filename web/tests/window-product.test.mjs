import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

async function render() {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}`);
  const { default: worker } = await import(workerUrl.href);
  return worker.fetch(
    new Request("http://localhost/", { headers: { accept: "text/html" } }),
    { ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) } },
    { waitUntil() {}, passThroughOnException() {} },
  );
}

test("renders the Window autonomous runner", async () => {
  const response = await render();
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<title>Window — Autonomous intent runner<\/title>/i);
  assert.match(html, /Say the outcome/);
  assert.match(html, /Activate autonomous run/);
  assert.match(html, /Booking\.com · hotel reservation/);
  assert.match(html, /Calendly · appointment scheduling/);
  assert.match(html, /Auto-detect from intent/);
  assert.match(html, /Checking voice support/);
  assert.match(html, /no real reservation or charge/i);
  assert.match(html, /Live · browser extension/);
  assert.match(html, /Live · hosted browser/);
  assert.doesNotMatch(html, /Your site is taking shape|react-loading-skeleton/i);
});

test("ships generalized capability and irreversible-effect guards", async () => {
  const [engine, providerArtifacts] = await Promise.all([
    readFile(new URL("../lib/window-engine.ts", import.meta.url), "utf8"),
    readFile(new URL("../lib/verticals/provider-artifacts.ts", import.meta.url), "utf8"),
  ]);
  assert.match(engine, /interface ProviderCapabilityAdapter/);
  assert.match(engine, /HotelStandingIntentContract/);
  assert.match(engine, /AppointmentStandingIntentContract/);
  assert.match(providerArtifacts, /hotel\.search_and_book\.v1/);
  assert.match(providerArtifacts, /appointment\.schedule\.v1/);
  assert.match(engine, /scheduling capability is rehearsal-only until a verified live adapter is promoted/i);
  assert.match(engine, /remains quarantined instead of receiving browser authority/);
  assert.match(engine, /duplicate_event/);
  assert.match(engine, /commit_timeout/);
  assert.match(engine, /schema_drift/);
  assert.match(engine, /one-effect grant/i);
  assert.match(engine, /second booking was not dispatched/i);
});

test("includes the authenticated capability-scoped hosted operator", async () => {
  const [page, liveRoute, runsRoute, hostedApi] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/api/live/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/runs/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../../deploy/booking-api/server.mjs", import.meta.url), "utf8"),
  ]);
  assert.match(page, /Start hosted booking preparation/);
  assert.match(page, /Live · browser extension/);
  assert.match(page, /Live · hosted browser/);
  assert.match(page, /Start live extension preparation/);
  assert.match(page, /Open attended Calendly preparation/);
  assert.match(page, /contract\.kind === "appointment" && !contract\.eventUrl/);
  assert.match(page, /WINDOW_LIVE_START/);
  assert.match(page, /WINDOW_LIVE_EVENT/);
  assert.match(page, /WINDOW_RESERVATION_CHALLENGE_REQUEST/);
  assert.match(page, /WINDOW_RESERVATION_AUTHORIZE/);
  assert.match(page, /Complete the guest profile/);
  assert.match(page, /Review exact checkout gate/);
  assert.match(page, /does not authorize profile disclosure or reservation submission/);
  assert.match(page, /Authorize real guest disclosure and arm/);
  assert.match(page, /Confirm and book once/);
  assert.match(page, /voiceAvailable/);
  assert.match(page, /Microphone access or speech recognition was unavailable/);
  assert.match(page, /persistedRunVersionsRef/);
  assert.match(page, /Sanitized provider outcome evidence/);
  assert.doesNotMatch(page, /persistedRunsRef/);
  assert.match(liveRoute, /getChatGPTUser/);
  assert.match(liveRoute, /WINDOW_BOOKING_API_TOKEN/);
  assert.match(liveRoute, /Cross-origin booking commands are forbidden/);
  assert.match(liveRoute, /\["checkout", "disclosure", "reservation"\]/);
  assert.match(runsRoute, /onConflictDoUpdate/);
  assert.match(runsRoute, /ownerId/);
  assert.match(hostedApi, /encryptJson\(profile/);
  assert.match(hostedApi, /WINDOW_BOOKING_JOB/);
  assert.match(hostedApi, /run\.googleapis\.com\/v2/);
  assert.match(hostedApi, /WINDOW_RUN_ID/);
});
