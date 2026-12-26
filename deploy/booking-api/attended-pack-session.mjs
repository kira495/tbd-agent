import { createHash, randomUUID } from "node:crypto";

import "../../extension/lib/effect-core.js";
import "../../extension/lib/principal-action-core.js";
import "../../extension/lib/site-pack-core.js";
import { sanitizeSnapshot } from "../../services/extraction-broker/sanitize.mjs";
import { createPackDriver } from "./pack-driver.mjs";

const EffectCore = globalThis.WindowEffectCore;
const PrincipalCore = globalThis.WindowPrincipalActionCore.create({ ttlMs: 2 * 60 * 1000 });
const SitePackCore = globalThis.WindowSitePackCore;

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

function digest(value) {
  return `sha256:${createHash("sha256").update(typeof value === "string" ? value : stableJson(value)).digest("hex")}`;
}

async function reviewDisclosure(pack, disclosure, profileBroker) {
  if (typeof profileBroker?.review !== "function" || typeof profileBroker?.release !== "function") {
    throw new Error("An attended one-use profile broker is required.");
  }
  const controls = Array.from(pack.disclosure?.controls || []);
  const fields = Array.from(pack.disclosure?.fields || []);
  if (!controls.length || JSON.stringify(controls.map((item) => item.field).sort()) !== JSON.stringify([...fields].sort())) {
    throw new Error("The attended pack must bind every disclosed field to one declarative control.");
  }
  const review = await profileBroker.review({
    fields,
    origin: pack.disclosure.origin,
    purpose: pack.disclosure.purpose,
    action: disclosure.id,
  });
  if (!review?.profileHandle || !/^sha256:[a-f0-9]{64}$/.test(review.bindingDigest || "")
    || JSON.stringify(Array.from(review.fields || [])) !== JSON.stringify(fields)
    || review.origin !== pack.disclosure.origin || review.purpose !== pack.disclosure.purpose || review.action !== disclosure.id
    || Date.parse(review.expiresAt || "") <= Date.now()) {
    throw new Error("The attended profile broker returned an invalid opaque review.");
  }
  return { controls, fields, review };
}

function scrubExact(value, sensitive) {
  if (typeof value === "string") {
    return sensitive.reduce((current, secret) => secret ? current.replaceAll(secret, "[redacted-profile-field]") : current, value);
  }
  if (Array.isArray(value)) return value.map((item) => scrubExact(item, sensitive));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubExact(item, sensitive)]));
}

function errorText(error, sensitive = []) {
  return scrubExact(error instanceof Error ? error.message : String(error), sensitive);
}

function snapshotFrom(result, recognizer, sensitive = []) {
  const surface = result.surface;
  const fields = Object.fromEntries((recognizer.predicates || []).filter((item) => item.field).map((item) => [item.field, surface.selectors.includes(item.selector)]));
  return sanitizeSnapshot(scrubExact({
    schemaVersion: "1.0",
    kind: recognizer.snapshot_kind,
    capturedAt: new Date().toISOString(),
    url: surface.url,
    title: surface.title,
    heading: "",
    stateHint: recognizer.state,
    payload: { bodyText: surface.text, fields, matchedPredicates: result.matchedPredicates },
  }, sensitive));
}

async function waitForState(driver, state, page, timeoutMs) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const result = await driver.recognize(state);
    if (result.recognized) return result;
    await page.waitForTimeout(500);
  }
  throw new Error(`The attended page did not reach ${state} before the bounded wait expired.`);
}

function attendedActions(pack) {
  const disclosures = pack.actions.filter((item) => item.effect_class === "personal_data_disclosure");
  const finals = pack.actions.filter((item) => item.effect_class === "contractual_commitment");
  if (disclosures.length !== 1 || finals.length !== 1) throw new Error("Promotion requires exactly one disclosure action and one contractual action.");
  const [disclosure] = disclosures;
  const [final] = finals;
  if (!disclosure?.enabled || disclosure.requires_confirmation !== true) throw new Error("The attended disclosure action is not enabled behind confirmation.");
  if (!final || final.enabled !== false || final.requires_confirmation !== true) throw new Error("Promotion requires one disabled contractual action behind confirmation.");
  if (pack.promotion?.level !== "prepared" || !(pack.guards || []).includes("user_presence_required") || !(pack.guards || []).includes("stop_before_submit")) {
    throw new Error("Only a prepared, user-present, stop-before-submit pack can enter the promotion harness.");
  }
  if (!Array.isArray(pack.proof?.success_cross_checks) || !pack.proof.success_cross_checks.length) {
    throw new Error("The promotion pack must declare exact post-commit proof cross-checks.");
  }
  const attended = pack.proof.attended;
  if (!attended?.details_state || !attended?.confirmed_state || !attended?.provider_reference_field) {
    throw new Error("The promotion pack must declare its attended details state, confirmed state, and provider-reference field.");
  }
  return { disclosure, final, attended };
}

function atPath(value, path) {
  return String(path || "").split(".").filter(Boolean).reduce((current, key) => current?.[key], value);
}

function validDate(value) {
  return Number.isFinite(new Date(value).getTime());
}

function validTimezone(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

function requireCrossCheckInput(check, context, pack) {
  const expected = atPath(context, check.contract_field);
  if (check.kind === "datetime_visible") {
    if (!validDate(expected) || !validTimezone(atPath(context, check.timezone_field))) throw new Error(`Cross-check ${check.id} requires a valid date-time and IANA timezone.`);
    return;
  }
  if (check.kind === "duration_visible") {
    if (!Number.isInteger(expected) || expected < 1 || expected > 24 * 60) throw new Error(`Cross-check ${check.id} requires a duration from 1 to 1440 minutes.`);
    return;
  }
  if (check.kind === "timezone_visible") {
    if (!validTimezone(expected) || !validDate(atPath(context, check.datetime_field))) throw new Error(`Cross-check ${check.id} requires a valid IANA timezone and reference date-time.`);
    return;
  }
  if (check.kind === "pattern") {
    if (!check.pattern_ref || !pack.pattern_library?.[check.pattern_ref]) throw new Error(`Cross-check ${check.id} requires a declared pattern.`);
    if (Object.prototype.hasOwnProperty.call(check, "expected_value") && expected !== check.expected_value) {
      throw new Error(`Cross-check ${check.id} contract value does not equal its pack-declared expected value.`);
    }
    return;
  }
  if (check.kind === "field_set") {
    if (!Array.isArray(expected) || !expected.length || expected.some((item) => typeof item !== "string" || !item.trim())) {
      throw new Error(`Cross-check ${check.id} requires a non-empty declared field set.`);
    }
    return;
  }
  if (check.kind === "money") {
    if (!Number.isFinite(Number(expected))) throw new Error(`Cross-check ${check.id} requires a finite monetary contract value.`);
    return;
  }
  if (expected === undefined || expected === null || String(expected).trim() === "") throw new Error(`Cross-check ${check.id} requires its contract field.`);
}

function promotionChecks(pack, final, attended, contract) {
  const detailsRecognizer = pack.state_recognizers.find((item) => item.state === attended.details_state);
  const confirmedRecognizer = pack.state_recognizers.find((item) => item.state === attended.confirmed_state);
  if (!detailsRecognizer || !confirmedRecognizer) throw new Error("The promotion pack requires its declared details and confirmation recognizers.");
  const finalBindings = pack.action_bindings.filter((item) => item.action_id === final.id);
  if (finalBindings.length !== 1 || finalBindings[0].state !== attended.details_state || !finalBindings[0].cross_checks?.length) {
    throw new Error("The promotion pack requires one exact final-action binding at its declared details state.");
  }
  const finalBinding = finalBindings[0];
  const checks = finalBinding.cross_checks.map((id) => pack.cross_checks.find((item) => item.id === id));
  const proofChecks = pack.proof.success_cross_checks.map((id) => pack.cross_checks.find((item) => item.id === id));
  if (checks.some((check) => !check || check.state !== attended.details_state)
    || proofChecks.some((check) => !check || check.state !== attended.confirmed_state)) {
    throw new Error("The promotion pack contains an invalid deterministic cross-check reference.");
  }
  const roles = new Set(checks.map((check) => check.authority_role || check.kind));
  if (!roles.has("identity") || !roles.has("money")) throw new Error("The promotion final action requires identity and money authority cross-checks.");
  if (!proofChecks.some((check) => (check.authority_role || check.kind) === "identity")) {
    throw new Error("The promotion provider proof requires an identity authority cross-check.");
  }
  const context = { ...contract, disclosure: pack.disclosure, patternLibrary: pack.pattern_library };
  for (const check of [...checks, ...proofChecks]) requireCrossCheckInput(check, context, pack);
  return { detailsRecognizer, confirmedRecognizer, finalBinding, checks, proofChecks, context };
}

function publicContract(contract) {
  return {
    eventUrl: evidenceUrl(contract.eventUrl),
    requestedStart: contract.requestedStart,
    durationMinutes: contract.durationMinutes,
    timezone: contract.timezone,
    currency: contract.currency,
    maxTotal: contract.maxTotal,
  };
}

function evidenceUrl(value) {
  const url = new URL(String(value));
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.href;
}

export async function preflightAttendedPackPromotion({ pack, contract, profileBroker }) {
  SitePackCore.validateSemantics(pack);
  const { disclosure, final, attended } = attendedActions(pack);
  const entryTemplates = pack.url_templates || [];
  if (entryTemplates.length !== 1) throw new Error("The promotion pack requires one exact entry URL template.");
  const [entryTemplate] = entryTemplates;
  if (entryTemplate.contract_url_field && !String(contract?.[entryTemplate.contract_url_field] || "").trim()) {
    throw new Error("The promotion contract is missing its exact pack-bound target URL.");
  }
  const targetUrl = SitePackCore.buildUrl(pack, entryTemplate.id, contract);
  const checks = promotionChecks(pack, final, attended, contract);
  const reviewedProfile = await reviewDisclosure(pack, disclosure, profileBroker);
  return { disclosure, final, attended, targetUrl, reviewedProfile, ...checks };
}

export async function runAttendedPackPromotion({
  page,
  pack,
  contract,
  profileBroker,
  confirm,
  checkpointStore,
  timeoutMs = 15 * 60 * 1000,
  navigate = true,
}) {
  if (typeof confirm !== "function") throw new Error("An attended confirmation callback is required.");
  if (typeof checkpointStore?.commit !== "function") throw new Error("A durable checkpoint store is required.");
  const {
    disclosure, final, attended, targetUrl, reviewedProfile, detailsRecognizer, confirmedRecognizer, checks, proofChecks, context,
  } = await preflightAttendedPackPromotion({ pack, contract, profileBroker });
  const evidenceTargetUrl = evidenceUrl(targetUrl);
  const driver = createPackDriver({ pack, page });
  if (navigate) await page.goto(targetUrl, { waitUntil: "domcontentloaded" });
  await driver.assertNotBlocked();

  const details = await waitForState(driver, attended.details_state, page, timeoutMs);
  const detailsFacts = { surfaceText: details.surface.text, fields: reviewedProfile.fields };
  const verification = globalThis.WindowPackCrossCheck.verify(checks, detailsFacts, context);
  if (!verification.valid) throw new Error(`Attended details cross-check failed: ${verification.failures.join(", ")}.`);
  const detailsSnapshot = snapshotFrom(details, detailsRecognizer);
  detailsSnapshot.url = evidenceUrl(detailsSnapshot.url);

  const profileHandle = reviewedProfile.review.profileHandle;
  const profileBinding = reviewedProfile.review.bindingDigest;
  const disclosureMaterial = {
    action: disclosure.id,
    boundary: disclosure.boundary,
    provider: pack.provider,
    capability: pack.capability,
    targetUrl,
    contract: publicContract(contract),
    fields: reviewedProfile.fields,
    profileBinding,
    snapshotDigest: digest(detailsSnapshot),
  };
  const disclosureDigest = digest(disclosureMaterial);
  let disclosureChallenge = PrincipalCore.createChallenge({
    action: disclosure.id,
    boundary: disclosure.boundary,
    profileHandle,
    summary: { fields: reviewedProfile.fields, targetUrl, contract: publicContract(contract) },
  }, disclosureDigest, randomUUID());
  disclosureChallenge = PrincipalCore.consume(
    disclosureChallenge,
    await confirm({ kind: "disclosure", challenge: structuredClone(disclosureChallenge) }),
    disclosureDigest,
    profileHandle,
  );

  const disclosureCheckpoint = {
    status: "disclosure_dispatching",
    pack: `${pack.provider}/${pack.capability}@${pack.pack_version}`,
    targetUrl: evidenceTargetUrl,
    contract: publicContract(contract),
    disclosure: {
      action: disclosure.id,
      boundary: disclosure.boundary,
      fields: reviewedProfile.fields,
      profileHandle,
      brokerBindingDigest: profileBinding,
      materialDigest: disclosureDigest,
      challengeUsedAt: disclosureChallenge.usedAt,
    },
    detailsSnapshot,
  };
  await checkpointStore.commit(disclosureCheckpoint);
  let disclosureReceipt;
  let releasedValues = {};
  try {
    const release = await profileBroker.release({
      fields: reviewedProfile.fields,
      origin: pack.disclosure.origin,
      purpose: pack.disclosure.purpose,
      action: disclosure.id,
      profileHandle,
      bindingDigest: profileBinding,
      authorizationDigest: disclosureDigest,
    });
    releasedValues = release?.values && typeof release.values === "object" ? release.values : {};
    if (JSON.stringify(Object.keys(releasedValues).sort()) !== JSON.stringify([...reviewedProfile.fields].sort())
      || reviewedProfile.fields.some((field) => !String(releasedValues[field] || "").trim() || String(releasedValues[field]).length > 320)
      || release?.receipt?.profileHandle !== profileHandle || release?.receipt?.authorizationDigest !== disclosureDigest
      || JSON.stringify(Array.from(release?.receipt?.fields || [])) !== JSON.stringify(reviewedProfile.fields)
      || release?.receipt?.useCount !== 1) {
      throw new Error("The attended profile broker returned an invalid one-use release.");
    }
    for (const control of reviewedProfile.controls) {
      const locator = page.locator(control.selector).first();
      if (!await locator.isVisible()) throw new Error(`The declarative disclosure control is unavailable: ${control.field}.`);
      await locator.fill(releasedValues[control.field]);
      if (await locator.inputValue() !== releasedValues[control.field]) throw new Error(`The declarative disclosure control did not retain ${control.field}.`);
    }
    disclosureReceipt = {
      action: disclosure.id,
      boundary: disclosure.boundary,
      fields: reviewedProfile.fields,
      profileHandle,
      materialDigest: disclosureDigest,
      usedAt: disclosureChallenge.usedAt,
      brokerReceipt: release.receipt,
    };
    await checkpointStore.commit({ ...disclosureCheckpoint, status: "disclosed", disclosureReceipt });
  } catch (error) {
    await checkpointStore.commit({
      ...disclosureCheckpoint,
      status: "disclosure_unknown",
      error: errorText(error, Object.values(releasedValues)),
    }).catch(() => {});
    throw error;
  }

  const revalidated = await driver.recognize(attended.details_state);
  if (!revalidated.recognized) throw new Error("The details state drifted after disclosure.");
  const revalidatedFacts = { surfaceText: revalidated.surface.text, fields: reviewedProfile.fields };
  const revalidation = globalThis.WindowPackCrossCheck.verify(checks, revalidatedFacts, context);
  if (!revalidation.valid) throw new Error(`Attended final revalidation failed: ${revalidation.failures.join(", ")}.`);

  const finalMaterial = {
    action: final.id,
    boundary: final.boundary,
    provider: pack.provider,
    capability: pack.capability,
    targetUrl,
    contract: publicContract(contract),
    disclosureReceiptDigest: digest(disclosureReceipt),
    detailsSnapshotDigest: digest(detailsSnapshot),
  };
  const finalDigest = digest(finalMaterial);
  let finalChallenge = PrincipalCore.createChallenge({
    action: final.id,
    boundary: final.boundary,
    profileHandle,
    summary: { targetUrl, contract: publicContract(contract), fields: reviewedProfile.fields },
  }, finalDigest, randomUUID());
  finalChallenge = PrincipalCore.consume(
    finalChallenge,
    await confirm({ kind: "final", challenge: structuredClone(finalChallenge) }),
    finalDigest,
    profileHandle,
  );

  const logicalEffectId = `effect:${digest({
    provider: pack.provider,
    capability: pack.capability,
    action: final.id,
    targetUrl,
    contract: publicContract(contract),
  }).slice(7, 31)}:${final.id}`;
  const finalGrantDigest = digest({ digest: finalChallenge.digest, nonce: finalChallenge.nonce, usedAt: finalChallenge.usedAt });
  let effect = EffectCore.createEffect({
    logicalEffectId,
    provider: pack.provider,
    capability: pack.capability,
    action: final.id,
    boundary: final.boundary,
    requestDigest: finalDigest,
    grantDigest: finalGrantDigest,
    maxAttempts: 1,
  });
  const checkpointDigest = digest({ logicalEffectId: effect.logicalEffectId, requestDigest: effect.requestDigest, grantDigest: effect.grantDigest, dispatchAttempt: 1 });
  effect = EffectCore.transition(effect, { type: "COMMIT_CHECKPOINT", checkpointDigest });
  await checkpointStore.commit({
    status: "dispatching",
    pack: `${pack.provider}/${pack.capability}@${pack.pack_version}`,
    targetUrl: evidenceTargetUrl,
    contract: publicContract(contract),
    disclosureReceipt,
    effect,
    detailsSnapshot,
  });

  let dispatchStarted = false;
  try {
    dispatchStarted = true;
    await driver.execute(final.id, revalidatedFacts, context, { confirmed: true, promotionCandidate: true });
    const confirmed = await waitForState(driver, attended.confirmed_state, page, timeoutMs);
    const proofVerification = globalThis.WindowPackCrossCheck.verify(proofChecks, { surfaceText: confirmed.surface.text }, context);
    if (!proofVerification.valid) throw new Error(`Attended provider proof cross-check failed: ${proofVerification.failures.join(", ")}.`);
    const confirmationSnapshot = snapshotFrom(confirmed, confirmedRecognizer, Object.values(releasedValues));
    confirmationSnapshot.url = evidenceUrl(confirmationSnapshot.url);
    const providerReference = String(confirmed.facts?.[attended.provider_reference_field] || "").trim();
    if (!providerReference) throw new Error("The provider confirmation reference is missing.");
    effect = EffectCore.transition(effect, { type: "PROVIDER_SUCCESS", providerReference, proofDigest: digest(confirmationSnapshot) });
    const evidence = {
      evidenceVersion: "1.0",
      status: "succeeded",
      authority: "attended_prepared_to_supervised_promotion_candidate",
      pack: `${pack.provider}/${pack.capability}@${pack.pack_version}`,
      targetUrl: evidenceTargetUrl,
      contract: publicContract(contract),
      disclosureReceipt,
      finalConfirmation: { action: final.id, boundary: final.boundary, materialDigest: finalDigest, usedAt: finalChallenge.usedAt },
      effect: EffectCore.receipt(effect),
      proofCrossChecks: pack.proof.success_cross_checks,
      snapshots: { details: detailsSnapshot, confirmation: confirmationSnapshot },
    };
    await checkpointStore.commit(evidence);
    return evidence;
  } catch (error) {
    if (effect.phase === "succeeded") {
      await checkpointStore.commit({
        status: "succeeded",
        pack: `${pack.provider}/${pack.capability}@${pack.pack_version}`,
        targetUrl: evidenceTargetUrl,
        contract: publicContract(contract),
        disclosureReceipt,
        effect: EffectCore.receipt(effect),
        evidencePersistenceWarning: errorText(error, Object.values(releasedValues)),
      }).catch(() => {});
      throw error;
    }
    if (dispatchStarted && effect.phase === "dispatching") effect = EffectCore.transition(effect, { type: "OUTCOME_UNCERTAIN" });
    await checkpointStore.commit({
      status: effect.phase === "unknown" ? "unknown" : "blocked",
      pack: `${pack.provider}/${pack.capability}@${pack.pack_version}`,
      targetUrl: evidenceTargetUrl,
      contract: publicContract(contract),
      effect,
      error: errorText(error, Object.values(releasedValues)),
    });
    throw error;
  }
}

export const attendedPackInternals = Object.freeze({ digest, snapshotFrom, stableJson });
