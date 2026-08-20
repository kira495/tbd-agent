import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const [runtimeSource, bookingSource] = await Promise.all([
  readFile(new URL("../lib/capability-runtime.js", import.meta.url), "utf8"),
  readFile(new URL("../providers/booking-manifest.js", import.meta.url), "utf8"),
]);
const context = vm.createContext({ console, structuredClone, URL });
context.self = context;
context.globalThis = context;
vm.runInContext(runtimeSource, context);
vm.runInContext(bookingSource, context);
const Runtime = context.WindowCapabilityRuntime;
const booking = context.WindowBookingCapabilityManifest;

test("registers Booking as one typed capability artifact", () => {
  const registry = Runtime.createRegistry([booking]);
  const manifest = registry.require("booking.com", "hotel.search_and_book.v1");
  assert.equal(manifest.adapterVersion, "1.1.0");
  assert.equal(Runtime.originAllowed(manifest, "https://www.booking.com/hotel/jp/example.html"), true);
  assert.equal(Runtime.originAllowed(manifest, "https://evil.example/hotel"), false);
  assert.equal(registry.describe()[0].actions.length, 8);
});

test("enables only placeholder-confirmed disclosure while final reservation and payment stay disabled", () => {
  const registry = Runtime.createRegistry([booking]);
  const manifest = registry.require("booking.com", "hotel.search_and_book.v1");
  assert.throws(() => Runtime.requireEnabledAction(manifest, "guest_checkout.enter.v1"), /requires exact confirmation/i);
  assert.equal(Runtime.requireEnabledAction(manifest, "guest_checkout.enter.v1", { confirmed: true }).boundary, "checkout_navigation_only");
  assert.throws(() => Runtime.requireEnabledAction(manifest, "guest_profile.disclose.v1"), /requires exact confirmation/i);
  assert.equal(Runtime.requireEnabledAction(manifest, "guest_profile.disclose.v1", { confirmed: true }).placeholderOnly, true);
  assert.throws(() => Runtime.requireEnabledAction(manifest, "hotel.reservation.submit.v1", { confirmed: true }), /disabled/i);
  assert.throws(() => Runtime.requireEnabledAction(manifest, "payment.instrument.resolve.v1", { confirmed: true }), /disabled/i);
  assert.throws(() => Runtime.requireEnabledAction(manifest, "hotel.reservation.reconcile.v1"), /disabled/i);
  assert.throws(() => Runtime.requireEnabledAction(manifest, "hotel.reservation.service.observe.v1"), /disabled/i);
});

test("rejects malformed, duplicate, and overbroad capability manifests", () => {
  assert.throws(() => Runtime.createRegistry([booking, booking]), /Duplicate capability manifest/i);
  assert.throws(() => Runtime.validateManifest({ ...booking, allowedOrigins: ["<all_urls>"] }), /invalid allowed origin/i);
  assert.throws(() => Runtime.validateManifest({ ...booking, actions: [...booking.actions, booking.actions[0]] }), /duplicate action/i);
});
