import { createHash } from "node:crypto";

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

function digest(value) {
  return `sha256:${createHash("sha256").update(stableJson(value)).digest("hex")}`;
}

function exactStrings(value) {
  return Array.from(value || [], (item) => String(item || "").trim());
}

export function consumeHostedProfileRelease(document, request, now = Date.now()) {
  if (!document || document.state !== "arming") throw new Error("The hosted profile is not at its authorized release boundary.");
  const challenge = document.disclosureChallenge;
  const material = document.disclosureMaterial;
  const fields = exactStrings(request?.fields);
  const expectedFields = exactStrings(material?.fields);
  if (!challenge?.usedAt || challenge.action !== material?.action || challenge.boundary !== material?.boundary
    || request?.challengeDigest !== challenge.digest || request?.profileHandle !== document.profileHandle
    || challenge.profileHandle !== document.profileHandle || material?.profileHandle !== document.profileHandle
    || request?.origin !== material?.providerOrigin || request?.purpose !== material?.purpose
    || stableJson(fields) !== stableJson(expectedFields)) {
    throw new Error("The hosted profile release scope does not match its consumed disclosure grant.");
  }
  if (Date.parse(challenge.expiresAt || "") <= now) throw new Error("The hosted profile disclosure grant expired before release.");
  if (document.profileUsesRemaining !== 1 || !document.profileCipher) throw new Error("The hosted profile release was already consumed.");
  const profileCipher = structuredClone(document.profileCipher);
  const releasedAt = new Date(now).toISOString();
  const receipt = {
    profileHandle: document.profileHandle,
    fields,
    origin: request.origin,
    purpose: request.purpose,
    action: material.action,
    authorizationDigest: challenge.digest,
    releasedAt,
    useCount: 1,
  };
  document.profileUsesRemaining = 0;
  document.profileCipher = null;
  document.profileReleasedAt = releasedAt;
  document.profileReleaseReceipt = receipt;
  document.state = "disclosing";
  return { profileCipher, receipt: structuredClone(receipt), receiptDigest: digest(receipt) };
}
