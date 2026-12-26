import assert from "node:assert/strict";
import test from "node:test";

import { replayReport, validateHostedReplayPromotion } from "../replay-promotion.mjs";

const failureDigest = `sha256:${"a".repeat(64)}`;
const pause = {
  key: "booking.com/hotel.search_and_book.v1",
  status: "paused",
  adapterVersion: "1.0.0",
  promotionLevel: "supervised",
  failingSnapshotDigest: failureDigest,
};
const evidence = {
  static_verification: true,
  fixture_success: true,
  fixture_no_match: true,
  schema_drift: true,
  sandbox_observation: true,
  sandbox_action: true,
  ambiguous_reconciliation: true,
};
const installedRelease = {
  adapterVersion: "1.1.0",
  promotionLevel: pause.promotionLevel,
};

function validReport(overrides = {}) {
  return replayReport({
    capabilityKey: pause.key,
    pausedAdapterVersion: pause.adapterVersion,
    adapterVersion: installedRelease.adapterVersion,
    promotionLevel: pause.promotionLevel,
    failingSnapshotDigest: failureDigest,
    fixtures: [{ name: "failing-checkout", snapshotDigest: failureDigest, fixtureDigest: `sha256:${"c".repeat(64)}`, passed: true }],
    evidence,
    ...overrides,
  });
}

function attestedRelease(report) {
  return {
    ...installedRelease,
    replayAttestations: [{
      fromAdapterVersion: pause.adapterVersion,
      adapterVersion: installedRelease.adapterVersion,
      promotionLevel: pause.promotionLevel,
      failingSnapshotDigest: failureDigest,
      reportDigest: report.reportDigest,
    }],
  };
}

test("hosted re-promotion requires an installed release attesting a green replay bound to the paused failure", () => {
  const report = validReport();
  const result = validateHostedReplayPromotion(pause, attestedRelease(report), report);
  assert.equal(result.failingSnapshotDigest, failureDigest);
  assert.equal(result.fixtures[0].passed, true);
  assert.match(result.reportDigest, /^sha256:[a-f0-9]{64}$/);
});

test("hosted re-promotion rejects same-version, unattested, boolean, drifted, omitted, failed, or incomplete reports", () => {
  const report = validReport();
  assert.throws(() => validateHostedReplayPromotion(pause, { ...installedRelease, adapterVersion: pause.adapterVersion }, report), /newer installed/i);
  assert.throws(() => validateHostedReplayPromotion(pause, installedRelease, report), /does not attest/i);
  assert.throws(() => validateHostedReplayPromotion(pause, attestedRelease(report), { replayPassed: true, failingSnapshotIncluded: true }), /report digest/i);
  const drifted = validReport({ failingSnapshotDigest: `sha256:${"b".repeat(64)}` });
  assert.throws(() => validateHostedReplayPromotion(pause, attestedRelease(drifted), drifted), /not bound/i);
  const omitted = validReport({ fixtures: [{ snapshotDigest: `sha256:${"b".repeat(64)}`, passed: true }] });
  assert.throws(() => validateHostedReplayPromotion(pause, attestedRelease(omitted), omitted), /including the paused/i);
  const undigested = validReport({ fixtures: [{ snapshotDigest: failureDigest, passed: true }] });
  assert.throws(() => validateHostedReplayPromotion(pause, attestedRelease(undigested), undigested), /fully digested/i);
  const failed = validReport({ fixtures: [{ snapshotDigest: failureDigest, passed: false }] });
  assert.throws(() => validateHostedReplayPromotion(pause, attestedRelease(failed), failed), /including the paused/i);
  const incomplete = validReport({ evidence: { static_verification: true } });
  assert.throws(() => validateHostedReplayPromotion(pause, attestedRelease(incomplete), incomplete), /missing or failed/i);
});
