import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
const background = await readFile(new URL("../background.js", import.meta.url), "utf8");
const content = await readFile(new URL("../providers/booking-content.js", import.meta.url), "utf8");
const productBridge = await readFile(new URL("../content/product-bridge.js", import.meta.url), "utf8");
const profilePage = await readFile(new URL("../options/profile.js", import.meta.url), "utf8");

test("extension permissions remain capability-scoped", () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.host_permissions.includes("<all_urls>"), false);
  assert.deepEqual(manifest.permissions.sort(), ["storage", "tabs"]);
  assert.ok(manifest.host_permissions.every((origin) => /booking\.com|localhost|127\.0\.0\.1|window-autonomous-agent/.test(origin)));
});

test("live adapter stops at the reservation boundary", () => {
  assert.match(background, /boundary:\s*"prepare_only"/);
  assert.match(background, /No reservation button pressed/);
  assert.match(background, /Final checkout requires/);
  assert.doesNotMatch(content, /checkoutButton\.click\(/);
  assert.doesNotMatch(content, /\.submit\(/);
  assert.match(content, /select\.dispatchEvent\(new Event\("change"/);
  assert.match(content, /sendResponse\(\{ accepted: true \}\)/);
  assert.doesNotMatch(content, /operation\.then\([^)]*sendResponse/);
  assert.match(content, /checkout navigation is permitted only from a recognized Booking\.com property page/i);
  assert.match(content, /WINDOW_OBSERVE_CHECKOUT/);
  assert.match(content, /input\[name="phoneNumber"\]/);
  assert.match(content, /providerPhoneValue/);
  assert.match(content, /candidate\.value\.toLowerCase\(\)/);
  assert.doesNotMatch(content, /finalControl\.click\(/);
  assert.match(background, /checkout_navigation_only|AuthorizationCore\.BOUNDARY/);
  assert.match(background, /No personal data transmitted; no reservation submitted; no charge made/);
  assert.match(background, /receipt does not prove the exact purpose, bindings, and reasons/);
  assert.doesNotMatch(background, /WindowDisclosureCore/);
  assert.doesNotMatch(background, /WindowReservationCore/);
  assert.doesNotMatch(background, /WindowReservationReconciliationCore/);
  assert.doesNotMatch(background, /WindowReservationServicingCore/);
});

test("property revalidation binds and proves the contract currency", () => {
  assert.match(background, /propertyUrl\.searchParams\.set\("selected_currency", job\.contract\.currency\)/);
  assert.match(content, /waitForCondition/);
  assert.match(content, /message\.contract\.currency === "INR"/);
  assert.match(content, /option\[value=/);
  assert.match(content, /(?:₹|\\bINR\\b|\\bRs\\\.\?)/);
});

test("guest profile data remains session-only and outside product messages", () => {
  assert.equal(manifest.options_page, "options/profile.html");
  assert.match(profilePage, /chrome\.storage\.session/);
  assert.doesNotMatch(profilePage, /chrome\.storage\.(local|sync)/);
  assert.doesNotMatch(profilePage, /fetch\(|XMLHttpRequest|sendBeacon/);
  assert.match(background, /profileHandle/);
  assert.doesNotMatch(background, /sendToUi\([^\n]+windowGuestProfile/);
  assert.doesNotMatch(background, /profileHandle:\s*`profile_\$\{digest/);
});

test("checkout navigation requires a fresh exact confirmation and carries no profile values", () => {
  const validationIndex = background.indexOf("AuthorizationCore.validateResponse");
  const checkpointIndex = background.indexOf('type: "COMMIT_CHECKPOINT"');
  const dispatchIndex = background.indexOf('type: "WINDOW_ENTER_CHECKOUT"');
  assert.ok(validationIndex >= 0 && dispatchIndex > validationIndex);
  assert.ok(checkpointIndex > validationIndex && dispatchIndex > checkpointIndex);
  assert.match(background, /job\.stage !== "prepared"/);
  assert.match(background, /profileReady/);
  assert.match(background, /checkoutChallenge\.usedAt = new Date/);
  assert.match(content, /\^\\\/hotel\\\//);
  assert.match(content, /\^i\['’\]ll reserve\$/i);
  assert.doesNotMatch(content, /message\.(?:profile|givenName|familyName|email|phone)/);
  assert.doesNotMatch(content, /finalControl\.click\(/);
  assert.match(background, /OUTCOME_UNCERTAIN/);
  assert.match(background, /blind retry is forbidden/i);
});

test("live UI recovery hydrates persisted state and acknowledges without redispatch", () => {
  assert.match(background, /lib\/session-recovery-core\.js/);
  assert.match(background, /latestUnacknowledged\(jobs\.values\(\), uiTabId\)/);
  assert.match(background, /SessionRecoveryCore\.snapshot\(job\)/);
  assert.match(background, /WINDOW_LIVE_ACK/);
  assert.match(background, /job\.uiAcknowledgedAt = null/);
  assert.match(background, /outcomeEvidence/);
  assert.match(productBridge, /WINDOW_LIVE_ACK/);
  assert.doesNotMatch(productBridge, /WINDOW_LIVE_ACK[\s\S]{0,180}WINDOW_LIVE_START/);
});
