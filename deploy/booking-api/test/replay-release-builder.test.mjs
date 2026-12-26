import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { buildReplayRelease } from "../../../scripts/build_replay_attestation.mjs";
import { promotionEvidenceRequirements } from "../replay-promotion.mjs";

const pack = JSON.parse(await readFile(new URL("../../../packs/booking.com/hotel.search_and_book.v1/pack.json", import.meta.url), "utf8"));
const fixtureBundle = JSON.parse(await readFile(new URL("../../../packs/booking.com/hotel.search_and_book.v1/fixtures/recorded.json", import.meta.url), "utf8"));
const fixedPack = structuredClone(pack);
fixedPack.adapter_version = "1.3.0";
const failureDigest = `sha256:${"0".repeat(64)}`;
const evidence = {
  static_verification: true,
  fixture_success: true,
  fixture_no_match: true,
  schema_drift: true,
  sandbox_observation: true,
  sandbox_action: true,
  ambiguous_reconciliation: true,
};
const execFileAsync = promisify(execFile);

async function fixtureDigest(snapshot) {
  const { replayPromotionInternals } = await import("../replay-promotion.mjs");
  return replayPromotionInternals.digest(snapshot);
}

test("replay release builder executes fixtures and emits the exact schema-ready attestation", async () => {
  const exactFailure = await fixtureDigest(fixtureBundle.fixtures[2].snapshot);
  const release = await buildReplayRelease({
    pack: fixedPack,
    fixtureBundle,
    pause: {
      key: `${fixedPack.provider}/${fixedPack.capability}`,
      status: "paused",
      adapterVersion: pack.adapter_version,
      promotionLevel: pack.promotion.level,
      failingSnapshotDigest: exactFailure,
    },
    evidence,
  });
  assert.equal(release.report.fixtures.length, fixtureBundle.fixtures.length);
  assert.equal(release.report.fixtures.every((fixture) => fixture.passed), true);
  assert.equal(release.report.fixtures.every((fixture) => /^sha256:[a-f0-9]{64}$/.test(fixture.fixtureDigest)), true);
  assert.equal(release.packAttestation.report_digest, release.report.reportDigest);
  assert.equal(release.packAttestation.from_adapter_version, pack.adapter_version);
  assert.equal(release.packAttestation.adapter_version, fixedPack.adapter_version);
  assert.equal(release.packAttestation.promotion_level, pack.promotion.level);
  assert.equal(release.packAttestation.failing_snapshot_digest, exactFailure);
});

test("replay release builder executes scheduling and induced generic fixtures through the same release path", async () => {
  const directories = [
    "../../../packs/calendly.com/appointment.schedule.v1/",
    "../../../packs/kickstarter.com/project.observe.v1/",
  ];
  for (const directory of directories) {
    const [candidatePack, candidateFixtures] = await Promise.all([
      readFile(new URL(`${directory}pack.json`, import.meta.url), "utf8").then(JSON.parse),
      readFile(new URL(`${directory}fixtures/recorded.json`, import.meta.url), "utf8").then(JSON.parse),
    ]);
    const nextPack = structuredClone(candidatePack);
    const version = candidatePack.adapter_version.split(".").map(Number);
    nextPack.adapter_version = `${version[0]}.${version[1]}.${version[2] + 1}`;
    const exactFailure = await fixtureDigest(candidateFixtures.fixtures[0].snapshot);
    const levelEvidence = Object.fromEntries(promotionEvidenceRequirements(candidatePack.promotion.level).map((name) => [name, true]));
    const release = await buildReplayRelease({
      pack: nextPack,
      fixtureBundle: candidateFixtures,
      pause: {
        key: `${candidatePack.provider}/${candidatePack.capability}`,
        status: "paused",
        adapterVersion: candidatePack.adapter_version,
        promotionLevel: candidatePack.promotion.level,
        failingSnapshotDigest: exactFailure,
      },
      evidence: levelEvidence,
    });
    assert.equal(release.report.fixtures.every((fixture) => fixture.passed), true);
    assert.equal(release.packAttestation.failing_snapshot_digest, exactFailure);
  }
});

test("replay release builder CLI writes value-free review evidence without mutating the pack", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "window-replay-release-"));
  try {
    const exactFailure = await fixtureDigest(fixtureBundle.fixtures[1].snapshot);
    const pause = {
      key: `${fixedPack.provider}/${fixedPack.capability}`,
      status: "paused",
      adapterVersion: pack.adapter_version,
      promotionLevel: pack.promotion.level,
      failingSnapshotDigest: exactFailure,
    };
    const inputs = { pack: fixedPack, fixtures: fixtureBundle, pause, evidence };
    await Promise.all(Object.entries(inputs).map(([name, value]) => writeFile(
      path.join(directory, `${name}.json`), `${JSON.stringify(value)}\n`, { encoding: "utf8", mode: 0o600 },
    )));
    const output = path.join(directory, "release.json");
    const script = fileURLToPath(new URL("../../../scripts/build_replay_attestation.mjs", import.meta.url));
    await execFileAsync(process.execPath, [
      script,
      "--pack", path.join(directory, "pack.json"),
      "--fixtures", path.join(directory, "fixtures.json"),
      "--pause", path.join(directory, "pause.json"),
      "--evidence", path.join(directory, "evidence.json"),
      "--output", output,
    ]);
    const release = JSON.parse(await readFile(output, "utf8"));
    assert.equal(release.report.failingSnapshotDigest, exactFailure);
    assert.equal(release.packAttestation.report_digest, release.report.reportDigest);
    assert.equal((await readFile(path.join(directory, "pack.json"), "utf8")).includes("replay_attestations"), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("replay release builder rejects omitted failures, incomplete evidence, same-version packs, and fact drift", async () => {
  const firstFixtureDigest = await fixtureDigest(fixtureBundle.fixtures[0].snapshot);
  const basePause = {
    key: `${fixedPack.provider}/${fixedPack.capability}`,
    status: "paused",
    adapterVersion: pack.adapter_version,
    promotionLevel: pack.promotion.level,
    failingSnapshotDigest: failureDigest,
  };
  await assert.rejects(() => buildReplayRelease({ pack: fixedPack, fixtureBundle, pause: basePause, evidence }), /exact paused failing snapshot/i);
  await assert.rejects(() => buildReplayRelease({
    pack: fixedPack, fixtureBundle, pause: { ...basePause, failingSnapshotDigest: firstFixtureDigest }, evidence: { static_verification: true },
  }), /promotion evidence/i);
  await assert.rejects(() => buildReplayRelease({ pack, fixtureBundle, pause: { ...basePause, failingSnapshotDigest: firstFixtureDigest }, evidence }), /new adapter version/i);
  const drifted = structuredClone(fixtureBundle);
  drifted.fixtures[0].expected_facts.name = "Invented drift";
  await assert.rejects(() => buildReplayRelease({
    pack: fixedPack,
    fixtureBundle: drifted,
    pause: { ...basePause, failingSnapshotDigest: firstFixtureDigest },
    evidence,
  }), /every captured fixture/i);
  const noSurface = structuredClone(fixtureBundle);
  noSurface.fixtures[0].snapshot.payload.recognition = {
    selectors: noSurface.fixtures[0].surface.selectors,
    matchedPredicates: [true, true],
  };
  delete noSurface.fixtures[0].surface;
  const snapshotDerivedFailure = await fixtureDigest(noSurface.fixtures[0].snapshot);
  const snapshotDerivedRelease = await buildReplayRelease({
    pack: fixedPack,
    fixtureBundle: noSurface,
    pause: { ...basePause, failingSnapshotDigest: snapshotDerivedFailure },
    evidence,
  });
  assert.equal(snapshotDerivedRelease.report.fixtures.every((fixture) => fixture.passed), true);
  const noRecognitionEvidence = structuredClone(noSurface);
  delete noRecognitionEvidence.fixtures[0].snapshot.payload.recognition;
  await assert.rejects(() => buildReplayRelease({
    pack: fixedPack,
    fixtureBundle: noRecognitionEvidence,
    pause: { ...basePause, failingSnapshotDigest: firstFixtureDigest },
    evidence,
  }), /every captured fixture/i);
  const falseRecognitionEvidence = structuredClone(noSurface);
  falseRecognitionEvidence.fixtures[0].snapshot.payload.recognition.matchedPredicates[0] = false;
  const falseRecognitionFailure = await fixtureDigest(falseRecognitionEvidence.fixtures[0].snapshot);
  await assert.rejects(() => buildReplayRelease({
    pack: fixedPack,
    fixtureBundle: falseRecognitionEvidence,
    pause: { ...basePause, failingSnapshotDigest: falseRecognitionFailure },
    evidence,
  }), /every captured fixture/i);
  const recognizerDrift = structuredClone(fixtureBundle);
  recognizerDrift.fixtures[0].surface.selectors = [];
  await assert.rejects(() => buildReplayRelease({
    pack: fixedPack,
    fixtureBundle: recognizerDrift,
    pause: { ...basePause, failingSnapshotDigest: firstFixtureDigest },
    evidence,
  }), /every captured fixture/i);
});
