import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createPackDriver, runPackHostedSession } from "../pack-driver.mjs";

const pack = JSON.parse(await readFile(new URL("../../../packs/booking.com/hotel.search_and_book.v1/pack.json", import.meta.url), "utf8"));

class Locator {
  constructor(page, selector, nodes = null) { this.page = page; this.selector = selector; this.nodes = nodes ?? page.nodes[selector] ?? []; }
  async count() { return this.nodes.length; }
  nth(index) { return new Locator(this.page, this.selector, [this.nodes[index]]); }
  async innerText() { return this.nodes[0]?.text || ""; }
  async getAttribute(name) { return this.nodes[0]?.attributes?.[name] ?? null; }
  filter() { return this; }
  first() { return this; }
  async isVisible() { return this.nodes.length > 0; }
  async click() { this.page.clicks.push(this.selector); }
  async selectOption(value) { this.nodes[0].value = String(value); this.page.selections.push([this.selector, String(value)]); }
  async inputValue() { return this.nodes[0]?.value || ""; }
}

function fakePage() {
  return {
    nodes: {
      body: [{ text: "Tokyo properties" }],
      "[data-testid='property-card']": [{ text: "Fixture property" }],
      "[data-testid='select-room-trigger']": [{ text: "Rs. 150,000", attributes: { "data-block-id": "rate-1" }, value: "0" }],
      "button[type='submit']": [{ text: "I'll reserve" }],
    },
    clicks: [],
    selections: [],
    url: () => "https://www.booking.com/searchresults.html",
    title: async () => "Tokyo properties",
    locator(selector) { return new Locator(this, selector); },
  };
}

test("pack driver recognizes states, builds bounded URLs, and binds exact actions", async () => {
  const page = fakePage();
  const driver = createPackDriver({ pack, page });
  const observed = await driver.recognize("search_results");
  assert.equal(observed.recognized, true);
  const stageObservation = await driver.observeStage("search");
  assert.equal(stageObservation.recognized, true);
  assert.equal(stageObservation.step.expected_state, "search_results");
  assert.equal(stageObservation.snapshotEnvelope.url, "https://www.booking.com/searchresults.html");
  assert.deepEqual(stageObservation.snapshotEnvelope.payload.recognition, {
    selectors: ["[data-testid='property-card']"],
    matchedPredicates: [true, true],
  });
  assert.equal("values" in stageObservation.snapshotEnvelope.payload.recognition, false);
  assert.equal(stageObservation.snapshotEnvelope.url.includes("?"), false);
  const driftPage = fakePage();
  driftPage.nodes["[data-testid='property-card']"] = [];
  const driftDriver = createPackDriver({ pack, page: driftPage });
  await assert.rejects(async () => {
    try {
      await driftDriver.requireStage("search");
    } catch (error) {
      assert.equal(error.stageObservation.step.on_unrecognized, "blocked");
      assert.equal(error.stageObservation.snapshotEnvelope.kind, "search");
      throw error;
    }
  }, /did not recognize search_results/i);
  assert.equal(driver.buildUrl("search", { destination: "Tokyo", checkIn: "2026-10-12", checkOut: "2026-10-15", adults: 2, rooms: 1, currency: "INR" }).startsWith("https://www.booking.com/searchresults.html?"), true);
  await driver.execute(
    "hotel.rate.select.v1", { rateId: "rate-1", totalPrice: 150000 },
    { selectedRate: { rateId: "rate-1", totalPrice: 150000 } },
    { selectValue: 1, matchAttribute: "rateId", matchValue: "rate-1" },
  );
  assert.deepEqual(page.selections, [["[data-testid='select-room-trigger']", "1"]]);
  assert.equal(await driver.controlVisible("booking.com/guest_checkout.enter.v1"), true);
  await assert.rejects(() => driver.execute("hotel.rate.select.v1", { rateId: "other", totalPrice: 150000 }, { selectedRate: { rateId: "rate-1", totalPrice: 150000 } }), /cross-check failed/i);
});

test("hosted pack dispatch selects a vertical session without the legacy delegate", async () => {
  const page = fakePage();
  let receivedDriver = false;
  const result = await runPackHostedSession({
    pack,
    page,
    verticalSessions: {
      lodging: async (options) => {
        const driver = options.packDriverFactory({ page });
        receivedDriver = typeof driver.observeStage === "function";
        return driver.buildUrl("search", { destination: "Tokyo", checkIn: "2026-10-12", checkOut: "2026-10-15", adults: 2, rooms: 1, currency: "INR" });
      },
    },
  });
  assert.equal(receivedDriver, true);
  assert.match(result, /^https:\/\/www\.booking\.com\/searchresults\.html\?/);
});

test("browser-session keeps the legacy shim only behind its explicit flag", async () => {
  const source = await readFile(new URL("../browser-session.mjs", import.meta.url), "utf8");
  assert.match(source, /WINDOW_LEGACY_SESSION === "1"/);
  assert.match(source, /runPackHostedSession/);
  assert.doesNotMatch(source, /legacyVerticalSession/);
  assert.ok(source.split("\n").length < 30, "browser-session should contain dispatch only, not a parallel stage machine");
});
