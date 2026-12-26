import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const [runtimeSource, sitePackSource, bookingSource] = await Promise.all([
  readFile(new URL("../lib/capability-runtime.js", import.meta.url), "utf8"),
  readFile(new URL("../lib/site-pack-core.js", import.meta.url), "utf8"),
  readFile(new URL("../packs/booking.js", import.meta.url), "utf8"),
]);
const context = vm.createContext({ console, structuredClone, URL });
context.self = context;
context.globalThis = context;
vm.runInContext(runtimeSource, context);
vm.runInContext(sitePackSource, context);
vm.runInContext(bookingSource, context);
const Runtime = context.WindowCapabilityRuntime;
const booking = context.WindowBookingCapabilityManifest;

test("registers Booking as one typed capability artifact", () => {
  const registry = Runtime.createRegistry([booking]);
  const manifest = registry.require("booking.com", "hotel.search_and_book.v1");
  assert.equal(manifest.adapterVersion, "1.2.0");
  assert.equal(Runtime.originAllowed(manifest, "https://www.booking.com/hotel/jp/example.html"), true);
  assert.equal(Runtime.originAllowed(manifest, "https://evil.example/hotel"), false);
  assert.deepEqual(Array.from(manifest.limits.currencies), ["INR"]);
  assert.equal(manifest.disclosure.purpose, manifest.purposes.guestDetails);
  assert.equal(registry.describe()[0].actions.length, 8);
});

test("enables attended real disclosure and exact final reservation while payment stays disabled", () => {
  const registry = Runtime.createRegistry([booking]);
  const manifest = registry.require("booking.com", "hotel.search_and_book.v1");
  assert.throws(() => Runtime.requireEnabledAction(manifest, "booking.com/guest_checkout.enter.v1"), /requires exact confirmation/i);
  assert.equal(Runtime.requireEnabledAction(manifest, "booking.com/guest_checkout.enter.v1", { confirmed: true }).boundary, "checkout_navigation_only");
  assert.throws(() => Runtime.requireEnabledAction(manifest, "guest_profile.disclose.v1"), /requires exact confirmation/i);
  assert.equal(Runtime.requireEnabledAction(manifest, "guest_profile.disclose.v1", { confirmed: true }).placeholderOnly, false);
  assert.throws(() => Runtime.requireEnabledAction(manifest, "hotel.reservation.submit.v1"), /requires exact confirmation/i);
  assert.equal(Runtime.requireEnabledAction(manifest, "hotel.reservation.submit.v1", { confirmed: true }).boundary, "single_final_submit");
  assert.throws(() => Runtime.requireEnabledAction(manifest, "payment.instrument.resolve.v1", { confirmed: true }), /disabled/i);
  assert.throws(() => Runtime.requireEnabledAction(manifest, "hotel.reservation.reconcile.v1"), /disabled/i);
  assert.throws(() => Runtime.requireEnabledAction(manifest, "hotel.reservation.service.observe.v1"), /disabled/i);
});

test("rejects malformed, duplicate, and overbroad capability manifests", () => {
  assert.throws(() => Runtime.createRegistry([booking, booking]), /Duplicate capability manifest/i);
  assert.throws(() => Runtime.validateManifest({ ...booking, allowedOrigins: ["<all_urls>"] }), /invalid allowed origin/i);
  assert.throws(() => Runtime.validateManifest({ ...booking, actions: [...booking.actions, booking.actions[0]] }), /duplicate action/i);
  assert.throws(() => Runtime.validateManifest({ ...booking, limits: { ...booking.limits, currencies: [] } }), /currencies/i);
  assert.throws(() => Runtime.validateManifest({ ...booking, disclosure: { ...booking.disclosure, purpose: "wrong" } }), /disclosure purpose/i);
});
