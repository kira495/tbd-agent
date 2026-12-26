import { createHash } from "node:crypto";

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

function digest(value) {
  return `sha256:${createHash("sha256").update(stableJson(value)).digest("hex")}`;
}

export function promotionEvidenceRequirements(level) {
  const requirements = {
    observed: ["static_verification"],
    prepared: ["fixture_success", "fixture_no_match", "schema_drift"],
    supervised: ["sandbox_observation", "sandbox_action", "ambiguous_reconciliation"],
    bounded_autonomous: ["duplicate_idempotency", "origin_drift", "price_drift", "kill_switch", "principal_gate"],
    serviced: ["servicing_cancel", "servicing_reconciliation"],
  };
  const order = ["observed", "prepared", "supervised", "bounded_autonomous", "serviced"];
  const index = order.indexOf(level);
  return index < 0 ? [] : order.slice(0, index + 1).flatMap((item) => requirements[item]);
}

export function replayReport(material) {
  return Object.freeze({ ...structuredClone(material), reportDigest: digest(material) });
}

export function validateHostedReplayPromotion(pause, installedCapability, report) {
  if (pause?.status !== "paused" || !pause?.failingSnapshotDigest) throw new Error("The capability pause is not bound to a failing snapshot.");
  if (!installedCapability || installedCapability.adapterVersion === pause.adapterVersion) {
    throw new Error("Re-promotion requires a newer installed adapter release with reviewed replay evidence.");
  }
  const material = {
    capabilityKey: report?.capabilityKey,
    pausedAdapterVersion: report?.pausedAdapterVersion,
    adapterVersion: report?.adapterVersion,
    promotionLevel: report?.promotionLevel,
    failingSnapshotDigest: report?.failingSnapshotDigest,
    fixtures: report?.fixtures,
    evidence: report?.evidence,
  };
  if (report?.reportDigest !== digest(material)) throw new Error("The replay report digest is invalid.");
  if (report.capabilityKey !== pause.key || report.pausedAdapterVersion !== pause.adapterVersion
    || report.adapterVersion !== installedCapability.adapterVersion || report.promotionLevel !== pause.promotionLevel
    || installedCapability.promotionLevel !== pause.promotionLevel
    || report.failingSnapshotDigest !== pause.failingSnapshotDigest) {
    throw new Error("The replay report is not bound to the paused release, installed release, retained level, and failing snapshot.");
  }
  if (!Array.isArray(report.fixtures) || !report.fixtures.length || report.fixtures.some((fixture) => (
    fixture?.passed !== true
    || !/^sha256:[a-f0-9]{64}$/.test(String(fixture?.snapshotDigest || ""))
    || !/^sha256:[a-f0-9]{64}$/.test(String(fixture?.fixtureDigest || ""))
  ))
    || !report.fixtures.some((fixture) => fixture?.snapshotDigest === pause.failingSnapshotDigest)) {
    throw new Error("Replay must pass fully digested fixtures including the paused failing snapshot.");
  }
  const missing = promotionEvidenceRequirements(pause.promotionLevel).filter((name) => report.evidence?.[name] !== true);
  if (missing.length) throw new Error(`Re-promotion evidence is missing or failed: ${missing.join(", ")}.`);
  const attested = (installedCapability.replayAttestations || []).some((attestation) => (
    attestation.fromAdapterVersion === pause.adapterVersion
    && attestation.adapterVersion === installedCapability.adapterVersion
    && attestation.promotionLevel === pause.promotionLevel
    && attestation.failingSnapshotDigest === pause.failingSnapshotDigest
    && attestation.reportDigest === report.reportDigest
  ));
  if (!attested) throw new Error("The installed adapter release does not attest this replay report.");
  return Object.freeze({
    capabilityKey: pause.key,
    pausedAdapterVersion: pause.adapterVersion,
    adapterVersion: installedCapability.adapterVersion,
    promotionLevel: pause.promotionLevel,
    failingSnapshotDigest: pause.failingSnapshotDigest,
    reportDigest: report.reportDigest,
    fixtures: structuredClone(report.fixtures),
    evidence: structuredClone(report.evidence),
  });
}

export const replayPromotionInternals = Object.freeze({ digest, stableJson });
