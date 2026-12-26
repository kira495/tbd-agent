import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";

import { runAttendedPackPromotion } from "../../deploy/booking-api/attended-pack-session.mjs";
import { createAttendedProfileBroker } from "../../deploy/booking-api/attended-profile-broker.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("../../deploy/booking-api/node_modules/playwright");
const pack = JSON.parse(await readFile(new URL("../../packs/calendly.com/appointment.schedule.v1/pack.json", import.meta.url), "utf8"));
const recorded = JSON.parse(await readFile(new URL("../../packs/calendly.com/appointment.schedule.v1/fixtures/recorded.json", import.meta.url), "utf8"));
const contract = { ...recorded.contract, eventUrl: `${recorded.contract.eventUrl}?month=2026-10#slot` };
const profile = { name: "Ada Fixture", email: "ada.fixture@example.test" };
const profileBroker = createAttendedProfileBroker(profile);
const checkpoints = [];
const checkpointObservations = [];

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  await page.setContent(`<!doctype html>
    <html>
      <head><title>Enter details</title></head>
      <body>
        <main>
          <h1>Enter details</h1>
          <p>October 20, 2026 at 3:00 PM</p>
          <p>Asia/Kolkata</p>
          <p>30 minutes</p>
          <p>Free</p>
          <form>
            <label>Name <input name="name" /></label>
            <label>Email <input type="email" /></label>
            <button type="submit">Schedule event</button>
          </form>
        </main>
        <script>
          window.__submitCount = 0;
          document.querySelector("form").addEventListener("submit", (event) => {
            event.preventDefault();
            window.__submitCount += 1;
            document.title = "Event confirmed";
            document.body.innerHTML = "<main><h1>Scheduled</h1><p>Event reference: CAL-PROMO-FIXTURE-001</p><p>October 20, 2026 at 3:00 PM</p><p>Asia/Kolkata</p></main>";
          });
        </script>
      </body>
    </html>`);

  const evidence = await runAttendedPackPromotion({
    page,
    pack,
    contract,
    profileBroker,
    navigate: false,
    timeoutMs: 5_000,
    confirm: async ({ challenge }) => ({ accepted: true, digest: challenge.digest, nonce: challenge.nonce }),
    checkpointStore: {
      async commit(value) {
        checkpointObservations.push({
          status: value.status,
          submitCount: await page.evaluate(() => window.__submitCount),
          inputValues: await page.locator("input").evaluateAll((inputs) => inputs.map((input) => input.value)),
        });
        checkpoints.push(structuredClone(value));
      },
    },
  });

  assert.deepEqual(checkpoints.slice(0, 3).map((item) => item.status), ["disclosure_dispatching", "disclosed", "dispatching"]);
  const dispatchCheckpoint = checkpoints.find((item) => item.status === "dispatching");
  assert.equal(dispatchCheckpoint.effect.phase, "dispatching");
  assert.equal(dispatchCheckpoint.effect.dispatchAttempts, 1);
  assert.deepEqual(checkpointObservations[0].inputValues, ["", ""]);
  assert.equal(checkpointObservations.find((item) => item.status === "dispatching").submitCount, 0);
  assert.equal(evidence.status, "succeeded");
  assert.equal(evidence.effect.providerReference, "CAL-PROMO-FIXTURE-001");
  assert.equal(evidence.effect.dispatchAttempts, 1);
  assert.equal(evidence.effect.logicalEffectId.startsWith("effect:"), true);
  assert.match(evidence.disclosureReceipt.profileHandle, /^profile:[0-9a-f-]{36}$/);
  assert.equal(evidence.targetUrl, recorded.contract.eventUrl);
  assert.equal(evidence.contract.eventUrl, recorded.contract.eventUrl);
  assert.equal(await page.evaluate(() => window.__submitCount), 1);
  assert.deepEqual(evidence.disclosureReceipt.fields, ["name", "email"]);
  assert.equal(evidence.disclosureReceipt.brokerReceipt.useCount, 1);
  assert.throws(() => profileBroker.release({}), /already used/i);
  const serializedEvidence = JSON.stringify(evidence);
  assert.equal(serializedEvidence.includes(profile.name), false);
  assert.equal(serializedEvidence.includes(profile.email), false);
  const serializedCheckpoints = JSON.stringify(checkpoints);
  assert.equal(serializedCheckpoints.includes(profile.name), false);
  assert.equal(serializedCheckpoints.includes(profile.email), false);
  assert.equal(serializedCheckpoints.includes("month=2026-10"), false);

  const driftPage = await browser.newPage();
  const driftProfileBroker = createAttendedProfileBroker(profile);
  const driftCheckpoints = [];
  await driftPage.setContent(`<!doctype html>
    <html>
      <head><title>Enter details</title></head>
      <body>
        <h1>Enter details</h1>
        <p>October 20, 2026 at 3:00 PM</p><p>Asia/Kolkata</p><p>30 minutes</p><p>Free</p>
        <form>
          <input name="name" /><input type="email" />
          <button type="submit">Schedule event</button>
        </form>
        <script>
          window.__submitCount = 0;
          document.querySelector("form").addEventListener("submit", (event) => {
            event.preventDefault();
            window.__submitCount += 1;
            document.title = "Event confirmed";
            document.body.innerHTML = "<h1>Scheduled</h1><p>Event reference: CAL-PROMO-DRIFT-001</p><p>October 21, 2026 at 4:00 PM</p><p>UTC</p>";
          });
        </script>
      </body>
    </html>`);
  await assert.rejects(() => runAttendedPackPromotion({
    page: driftPage,
    pack,
    contract,
    profileBroker: driftProfileBroker,
    navigate: false,
    timeoutMs: 5_000,
    confirm: async ({ challenge }) => ({ accepted: true, digest: challenge.digest, nonce: challenge.nonce }),
    checkpointStore: {
      async commit(value) {
        driftCheckpoints.push(structuredClone(value));
      },
    },
  }), /provider proof cross-check failed/i);
  assert.equal(await driftPage.evaluate(() => window.__submitCount), 1);
  assert.deepEqual(driftCheckpoints.slice(0, 3).map((item) => item.status), ["disclosure_dispatching", "disclosed", "dispatching"]);
  assert.equal(driftCheckpoints.at(-1).status, "unknown");
  assert.equal(driftCheckpoints.at(-1).effect.phase, "unknown");
  assert.equal(driftCheckpoints.at(-1).effect.logicalEffectId, evidence.effect.logicalEffectId);

  console.log(JSON.stringify({
    status: evidence.status,
    providerReference: evidence.effect.providerReference,
    disclosureFields: evidence.disclosureReceipt.fields,
    dispatchAttempts: evidence.effect.dispatchAttempts,
    disclosureCheckpointBeforeFill: checkpoints[0].status === "disclosure_dispatching",
    checkpointBeforeSubmit: dispatchCheckpoint.status === "dispatching",
    proofDriftStatus: driftCheckpoints.at(-1).status,
    realProviderRequests: 0,
  }));
} finally {
  await browser.close();
}
