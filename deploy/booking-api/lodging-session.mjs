import { chromium } from "playwright";
import "../../extension/lib/site-pack-core.js";
import "../../extension/packs/booking.js";
import "../../extension/lib/verticals/lodging-core.js";

import {
  TERMINAL_STATES,
  decryptJson,
  event,
  newChallenge,
  safeError,
  sha256,
  stableJson,
} from "./lib.mjs";
import { bookingExecutionPolicy as executionPolicy } from "./capability-policy.mjs";
import { sanitizeSnapshot } from "../../services/extraction-broker/sanitize.mjs";

const capability = globalThis.WindowBookingCapabilityManifest;
const browserPackConfig = Object.freeze({
  selectors: capability.verticalConfig.selectors,
  attributes: capability.verticalConfig.attributes,
  patterns: capability.verticalConfig.patterns,
  patternLibrary: capability.patternLibrary,
});
const Core = globalThis.WindowLodgingCore?.create({
  provider: capability.provider,
  capability: capability.capability,
  currencies: capability.limits.currencies,
  allowedOrigins: capability.allowedOrigins,
  maxRooms: capability.limits.maxRooms,
  maxNights: capability.limits.maxNights,
  checkoutPath: capability.verticalConfig.checkoutPath,
  requiredFields: capability.verticalConfig.requiredFields,
  patterns: capability.verticalConfig.patterns,
});

function receiptOutcomeEvidence(evidence) {
  if (!evidence) return null;
  const { providerPath = null, state = null, reasons = [], ...facts } = evidence;
  return { providerPath, state, reasons: Array.from(reasons || []), facts };
}

function withFailingSnapshot(result, snapshotEnvelope) {
  return { ...result, evidence: { ...(result?.evidence || {}), snapshotEnvelope } };
}

function withRecognitionEvidence(snapshotEnvelope, stageObservation) {
  const recognition = stageObservation?.snapshotEnvelope?.payload?.recognition;
  if (!recognition) return snapshotEnvelope;
  return {
    ...snapshotEnvelope,
    payload: { ...snapshotEnvelope.payload, recognition: structuredClone(recognition) },
  };
}
if (!Core) throw new Error("The lodging vertical did not initialize.");

function stagePolicy(packDriver, stage, legacyExpectedState) {
  return packDriver?.step(stage) ?? Object.freeze({ stage, expected_state: legacyExpectedState });
}

function buildSearchUrl(contract, offset = 0) {
  return globalThis.WindowSitePackCore.buildUrl({
    scope: { allowed_origins: capability.allowedOrigins },
    url_templates: capability.urlTemplates,
  }, "search", contract, { offset });
}

const PROVIDER_ORIGIN = executionPolicy.origin;
const CHECKOUT_TTL_MS = 5 * 60 * 1000;
const DISCLOSURE_TTL_MS = 3 * 60 * 1000;
const RESERVATION_TTL_MS = 2 * 60 * 1000;
const SESSION_TTL_MS = 27 * 60 * 1000;

class ProviderBlock extends Error {}

function standardBrowserUserAgent(browser) {
  const major = String(browser.version() || "").match(/^(\d+)/)?.[1];
  if (!major) throw new Error("The hosted Chromium version could not be identified safely.");
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

function preferenceResults(contract, candidate) {
  return (contract.preferences ?? []).map((preference) => {
    const text = String(preference.text ?? "").toLowerCase();
    let status = "unverifiable";
    if (/breakfast/.test(text)) status = candidate.breakfastIncluded ? "satisfied" : "unsatisfied";
    else if (/rating/.test(text) && Number.isFinite(candidate.rating)) status = candidate.rating >= contract.minRating ? "satisfied" : "unsatisfied";
    else if (/shinjuku|area|district/.test(text) && contract.area) status = candidate.area.toLowerCase().includes(contract.area.toLowerCase()) ? "satisfied" : "unsatisfied";
    return { id: preference.id, text: preference.text, status };
  });
}

function withPreferences(contract, candidate) {
  return { ...candidate, preferenceResults: preferenceResults(contract, candidate) };
}

async function recordFixture(recorder, runId, stage, snapshotEnvelope, parseResult) {
  if (!recorder?.enabled) return;
  await recorder.record({
    provider: capability.provider, capability: capability.capability, runId, stage, snapshotEnvelope, parseResult,
  }).catch((error) => console.warn(JSON.stringify({ severity: "WARNING", message: "Hosted fixture mirror failed", detail: safeError(error) })));
}

async function rejectCookieBanner(page) {
  for (const name of [/reject all/i, /decline/i, /only necessary/i, /accept/i]) {
    const button = page.getByRole("button", { name }).first();
    if (await button.isVisible().catch(() => false)) {
      await button.click({ timeout: 3000 }).catch(() => {});
      break;
    }
  }
}

async function assertNotBlocked(page) {
  const [text, title] = await Promise.all([
    page.locator("body").innerText({ timeout: 15000 }).catch(() => ""),
    page.title().catch(() => ""),
  ]);
  if (/verify (?:that )?you(?:'re| are) human|captcha|unusual traffic|access denied|robot check|are you (?:a )?robot|checking your browser|automated (?:traffic|requests)|enable javascript to continue/i.test(`${title}\n${text}`)) {
    throw new ProviderBlock("Booking.com requested human verification, so the hosted session stopped before any consequential action.");
  }
}

async function waitForProvider(page, selector, timeout = 45000, packDriver = null) {
  await page.waitForLoadState("domcontentloaded", { timeout }).catch(() => {});
  if (packDriver) {
    await packDriver.rejectOverlays();
    await packDriver.assertNotBlocked();
  } else {
    await rejectCookieBanner(page);
    await assertNotBlocked(page);
  }
  await page.locator(selector).first().waitFor({ state: "visible", timeout });
}

async function waitForSearchResults(page, timeout = 60000, packDriver = null) {
  await page.waitForLoadState("domcontentloaded", { timeout }).catch(() => {});
  if (packDriver) await packDriver.rejectOverlays();
  else await rejectCookieBanner(page);
  const searchState = stagePolicy(packDriver, "search", "search_results").expected_state;
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeout) {
    if (packDriver) await packDriver.assertNotBlocked();
    else await assertNotBlocked(page);
    if ((await searchSnapshots(page, searchState)).length) return;
    const providerPath = new URL(page.url()).pathname;
    if (Date.now() - startedAt >= 5000 && !new RegExp(browserPackConfig.patternLibrary.search_path, "i").test(providerPath)) {
      const diagnostics = await searchPageDiagnostics(page);
      console.warn(JSON.stringify({
        severity: "WARNING",
        message: "Booking redirected the hosted search away from live results",
        ...diagnostics,
      }));
      throw new ProviderBlock(
        "Booking.com redirected the hosted browser away from live search results. "
        + "This is a provider-access restriction, not proof that no rooms are available.",
      );
    }
    const body = await page.locator("body").innerText().catch(() => "");
    if (new RegExp(browserPackConfig.patterns.noAvailability, "i").test(body)) {
      throw new ProviderBlock("Booking.com reported no available properties for this exact destination and date range.");
    }
    if (new RegExp(browserPackConfig.patterns.providerError, "i").test(body)) {
      throw new ProviderBlock("Booking.com returned a provider error while loading live inventory.");
    }
    await page.waitForTimeout(500);
  }
  const diagnostics = await searchPageDiagnostics(page);
  console.warn(JSON.stringify({
    severity: "WARNING",
    message: "Booking search results were not recognizable",
    ...diagnostics,
  }));
  throw new ProviderBlock(
    "Booking.com did not expose a recognizable live property-results page to the hosted browser. "
    + "This is a provider-access or layout failure, not proof that no rooms are available.",
  );
}

async function searchSnapshots(page, stateHint = "search_results") {
  return page.evaluate(({ config, stateHint: hint }) => {
    const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
    const isVisible = (element) => Boolean(element?.getClientRects().length)
      && !element.closest(config.selectors.hiddenAncestor);
    const isPropertyHref = (value) => {
      try {
        const url = new URL(value, location.href);
        return new RegExp(config.patterns.propertyLinkPath, "i").test(url.pathname);
      } catch {
        return false;
      }
    };
    const validLink = (root) => Array.from(root.querySelectorAll(`${config.selectors.titleLink}, ${config.selectors.propertyLinkFallback}`))
      .find((link) => isVisible(link) && isPropertyHref(link.getAttribute("href") || link.href));
    const roots = [];
    const seen = new Set();
    const propertyCards = Array.from(document.querySelectorAll(config.selectors.searchCardCandidates));
    for (const root of propertyCards) {
      const link = validLink(root);
      const price = root.querySelector(`${config.selectors.price}, ${config.selectors.availabilityRateInformation}`);
      const key = link?.href || "";
      if (isVisible(root) && key && !seen.has(key) && clean(price?.textContent || price?.innerText)) {
        seen.add(key);
        roots.push(root);
      }
    }
    return roots.slice(0, 80).map((card) => {
      const text = card.innerText || "";
      const link = validLink(card);
      const rateInformation = card.querySelector(config.selectors.availabilityRateInformation)?.innerText || "";
      const fallbackTaxText = rateInformation.split("\n").map(clean).filter((line) => new RegExp(config.patterns.taxOrFee, "i").test(line)).join(" ");
      const roomLines = text.split("\n").map(clean).filter(Boolean);
      const cancellationIndex = roomLines.findIndex((line) => new RegExp(config.patterns.freeCancellation, "i").test(line));
      const roomText = cancellationIndex > 0
        ? roomLines.slice(Math.max(0, cancellationIndex - 3), cancellationIndex).find((line) => new RegExp(config.patterns.roomKind, "i").test(line))
        : "";
      return {
        schemaVersion: "1.0",
        kind: "search",
        capturedAt: new Date().toISOString(),
        url: location.href,
        title: document.title.slice(0, 500),
        heading: (document.querySelector(config.selectors.pageHeading)?.textContent || "").slice(0, 1000),
        stateHint: hint,
        payload: {
          text,
          title: card.querySelector(config.selectors.title)?.textContent || link?.textContent || "",
          href: link?.href || "",
          starLabel: card.querySelector(config.selectors.ratingStars)?.closest("button")?.getAttribute(config.attributes.accessibleLabel) || "",
          reviewText: card.querySelector(config.selectors.reviewScore)?.innerText || "",
          address: card.querySelector(config.selectors.addressLink)?.textContent || "",
          priceText: card.querySelector(config.selectors.price)?.textContent || rateInformation,
          taxText: card.querySelector(config.selectors.taxes)?.textContent || fallbackTaxText,
          roomText: roomText || "",
        },
      };
    });
  }, { config: browserPackConfig, stateHint });
}

async function searchPageDiagnostics(page) {
  return page.evaluate((config) => {
    const visible = (element) => Boolean(element?.getClientRects().length)
      && !element.closest(config.selectors.hiddenAncestor);
    const propertyHref = (value) => {
      try {
        return new RegExp(config.patterns.propertyLinkPath, "i").test(new URL(value, location.href).pathname);
      } catch {
        return false;
      }
    };
    const hotelLinks = Array.from(document.querySelectorAll(config.selectors.propertyLinkFallback)).filter(visible);
    return {
      providerTitle: document.title.slice(0, 160),
      providerPath: location.pathname,
      visiblePropertyCards: Array.from(document.querySelectorAll(config.selectors.searchCardCandidates)).filter(visible).length,
      visibleTitleLinks: Array.from(document.querySelectorAll(config.selectors.titleLink)).filter(visible).length,
      validPropertyLinks: hotelLinks.filter((link) => propertyHref(link.getAttribute("href") || link.href)).length,
      genericHotelLinks: hotelLinks.filter((link) => !propertyHref(link.getAttribute("href") || link.href)).length,
    };
  }, browserPackConfig).catch(() => ({ providerTitle: "", providerPath: "", diagnosticsUnavailable: true }));
}

async function observeSearch(page, contract, packDriver = null, fixtureRecorder = null, runId = "") {
  const searchStep = stagePolicy(packDriver, "search", "search_results");
  const candidates = [];
  for (let pageIndex = 0; pageIndex < 3; pageIndex += 1) {
    const searchUrl = packDriver ? packDriver.buildUrl("search", contract, { offset: pageIndex * 25 }) : buildSearchUrl(contract, pageIndex * 25);
    await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    await waitForSearchResults(page, 60000, packDriver);
    const stageObservation = packDriver ? await packDriver.requireStage("search") : null;
    const snapshots = (await searchSnapshots(page, searchStep.expected_state))
      .map((snapshot) => withRecognitionEvidence(snapshot, stageObservation));
    for (const snapshot of snapshots) {
      const candidate = withPreferences(contract, Core.parseSearchCardSnapshot(snapshot, contract));
      candidates.push(candidate);
      await recordFixture(fixtureRecorder, runId, searchStep.expected_state, snapshot, candidate);
    }
    if (Core.rankCandidates(candidates).length >= 5) break;
  }
  return Array.from(new Map(candidates.map((candidate) => [candidate.id, candidate])).values());
}

async function propertyRateSnapshots(page, rooms, stateHint = "property_rates") {
  return page.locator(`${browserPackConfig.selectors.rateSelector}:visible`).evaluateAll((selects, input) => selects.map((select) => {
    const { requestedRooms, config, stateHint: hint } = input;
    const rateId = select.getAttribute(config.attributes.rateId) || "";
    const row = select.closest(config.selectors.rateRow);
    const exactRow = row?.getAttribute(config.attributes.rateId) === rateId ? row : null;
    const matching = rateId
      ? Array.from(document.querySelectorAll(config.selectors.rateRowById.replaceAll("{rateId}", CSS.escape(rateId))))
        .filter((element) => element.getClientRects().length > 0 && !element.closest(config.selectors.hiddenAncestor))
      : [];
    const policyText = [exactRow, ...matching]
      .filter(Boolean)
      .map((element) => element.innerText || "")
      .find((text) => new RegExp(config.patterns.ratePolicy, "i").test(text)) || "";
    const roomId = select.getAttribute(config.attributes.roomDescription) || "";
    return {
      schemaVersion: "1.0",
      kind: "property",
      capturedAt: new Date().toISOString(),
      url: location.href,
      title: document.title.slice(0, 500),
      heading: (document.querySelector(config.selectors.pageHeading)?.textContent || "").slice(0, 1000),
      stateHint: hint,
      payload: {
        rateId,
        roomName: document.getElementById(roomId)?.innerText || "",
        optionText: Array.from(select.options).find((option) => option.value === String(requestedRooms))?.textContent || "",
        policyText,
      },
    };
  }), { requestedRooms: rooms, config: browserPackConfig, stateHint });
}

async function observeProperty(page, contract, selected, packDriver = null, fixtureRecorder = null, runId = "") {
  const propertyStep = stagePolicy(packDriver, "property", "property_rates");
  await page.goto(selected.sourceUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  await waitForProvider(page, browserPackConfig.selectors.rateSelector, 45000, packDriver);
  const stageObservation = packDriver ? await packDriver.requireStage("property") : null;
  const propertyName = await page.locator(browserPackConfig.selectors.propertyHeading).first().innerText().catch(() => selected.name);
  const snapshots = (await propertyRateSnapshots(page, contract.rooms, propertyStep.expected_state))
    .map((snapshot) => withRecognitionEvidence(snapshot, stageObservation));
  const rates = [];
  for (const snapshot of snapshots) {
    const rate = Core.parseRateSnapshot(snapshot, contract);
    rates.push(rate);
    await recordFixture(fixtureRecorder, runId, propertyStep.expected_state, snapshot, rate);
  }
  return { propertyName: Core.cleanText(propertyName), rates };
}

async function locateRateSelect(page, rateId) {
  const selects = page.locator(browserPackConfig.selectors.rateSelector);
  for (let index = 0; index < await selects.count(); index += 1) {
    const candidate = selects.nth(index);
    if ((await candidate.getAttribute(browserPackConfig.attributes.rateId)) === rateId && await candidate.isVisible().catch(() => false)) return candidate;
  }
  throw new Error("The exact visible selected rate disappeared.");
}

async function recognizedReserveControl(page) {
  const controls = [
    page.getByRole("button", { name: /^i['’]ll reserve$/i }).first(),
    page.locator('button[type="submit"].js-reservation-button').first(),
    page.locator('button[type="submit"]').filter({ hasText: /^\s*reserve\s*$/i }).first(),
  ];
  for (const control of controls) {
    if (await control.isVisible().catch(() => false)) return control;
  }
  throw new Error("The recognized pre-checkout control is unavailable.");
}

async function prepareRate(page, contract, rate, packDriver = null) {
  if (packDriver) {
    await packDriver.execute(
      "hotel.rate.select.v1", rate, { selectedRate: rate },
      { selectValue: contract.rooms, matchAttribute: "rateId", matchValue: rate.rateId },
    );
    if (!await packDriver.controlVisible(executionPolicy.checkoutAction.id)) {
      throw new Error("The recognized pre-checkout control is unavailable.");
    }
    return null;
  }
  const select = await locateRateSelect(page, rate.rateId);
  await select.selectOption(String(contract.rooms));
  const value = await select.inputValue();
  if (value !== String(contract.rooms)) throw new Error("The exact room quantity could not be selected.");
  return recognizedReserveControl(page);
}

function cleanPreparationError(error, stage) {
  const message = safeError(error).replace(/https?:\/\/\S+/gi, "[provider URL]");
  if (/timeout|waiting for|locator|selector/i.test(message)) {
    return stage === "room_selection"
      ? "The exact visible room control did not become selectable."
      : "The live property room table did not become readable.";
  }
  if (/selected rate disappeared|room quantity|pre-checkout control/i.test(message)) return message;
  return stage === "room_selection"
    ? "The exact visible room or pre-checkout control could not be prepared."
    : "The live property room table could not be safely interpreted.";
}

function rateRejectionSummary(rates) {
  const counts = new Map();
  for (const reason of rates.flatMap((rate) => rate.rejectionReasons ?? [])) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return Array.from(counts.entries())
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 4)
    .map(([reason, count]) => `${reason} (${count})`)
    .join("; ") || "No visible room rate exposed a complete policy and price.";
}

function annotatedCandidates(candidates, attempts) {
  const byCandidate = new Map(attempts.map((attempt) => [attempt.candidateId, attempt]));
  return candidates.map((candidate) => {
    const attempt = byCandidate.get(candidate.id);
    return attempt ? {
      ...candidate,
      preparationOutcome: attempt.outcome,
      preparationDetail: attempt.detail,
    } : candidate;
  });
}

function preparationFailure(candidates, attempts) {
  const eligibleCount = Core.rankCandidates(candidates).length;
  const technical = attempts.filter((attempt) => attempt.outcome !== "no_exact_rate");
  if (technical.length) {
    return new Error(
      `Booking.com returned ${candidates.length} readable properties and ${eligibleCount} appeared eligible, `
      + `but the operator could not safely prepare an exact visible room for ${technical.length} inspected properties because the live property layout or control was not verified. `
      + "This is a provider-automation failure, not proof that no rooms are available.",
    );
  }
  return new Error(
    `Booking.com returned ${candidates.length} readable properties, but the inspected visible room rates did not prove every hard price, cancellation, payment, quality, and occupancy constraint.`,
  );
}

async function selectBestExactRate(page, contract, candidates, attempts, packDriver = null, fixtureRecorder = null, runId = "") {
  const ordered = [
    ...Core.rankCandidates(candidates),
    ...Core.rankCandidatesForRevalidation(candidates),
  ].filter((candidate, index, list) => list.findIndex((item) => item.id === candidate.id) === index).slice(0, 8);
  for (const candidate of ordered) {
    let stage = "property_observation";
    try {
      const { propertyName, rates } = await observeProperty(page, contract, candidate, packDriver, fixtureRecorder, runId);
      const rate = Core.rankRates(rates)[0];
      if (!rate) {
        attempts.push({
          candidateId: candidate.id,
          candidateName: candidate.name,
          outcome: "no_exact_rate",
          detail: rateRejectionSummary(rates),
        });
        continue;
      }
      const selected = withPreferences(contract, {
        ...candidate,
        name: propertyName || candidate.name,
        room: rate.roomName,
        nightlyPrice: rate.nightlyPrice,
        totalPrice: rate.totalPrice,
        breakfastIncluded: rate.breakfastIncluded,
        freeCancellation: rate.freeCancellation,
        paymentTiming: rate.paymentTiming,
        priceComplete: rate.priceComplete,
        eligible: true,
        rejectionReasons: [],
      });
      stage = "room_selection";
      await prepareRate(page, contract, rate, packDriver);
      return { selected, rate };
    } catch (error) {
      if (error instanceof ProviderBlock) throw error;
      const attempt = {
        candidateId: candidate.id,
        candidateName: candidate.name,
        outcome: stage === "room_selection" ? "room_selection_failed" : "property_observation_failed",
        detail: cleanPreparationError(error, stage),
      };
      attempts.push(attempt);
      console.warn(JSON.stringify({
        severity: "WARNING",
        message: "Booking candidate preparation failed",
        candidateId: attempt.candidateId,
        stage,
        detail: attempt.detail,
      }));
    }
  }
  throw preparationFailure(candidates, attempts);
}

async function checkoutSnapshot(page, stateHint = null) {
  return page.evaluate(({ hint, config }) => {
    const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
    const has = (selector) => Boolean(document.querySelector(selector));
    const controls = Array.from(document.querySelectorAll(config.selectors.submitControls));
    const label = (element) => clean(element?.textContent || element?.value || "");
    const finalControl = controls.find((element) => new RegExp(config.patterns.finalControl, "i").test(label(element)));
    const continuationControl = controls.find((element) => new RegExp(config.patterns.continuationControl, "i").test(label(element)) && element !== finalControl);
    return {
      schemaVersion: "1.0",
      kind: "checkout",
      capturedAt: new Date().toISOString(),
      url: location.href,
      title: document.title.slice(0, 500),
        heading: (document.querySelector(config.selectors.pageHeading)?.textContent || "").slice(0, 1000),
      stateHint: hint,
      payload: {
        fields: {
          givenName: has(config.selectors.givenName),
          familyName: has(config.selectors.familyName),
          email: has(config.selectors.email),
          phone: has(config.selectors.phone),
          countryCode: has(config.selectors.countryPresent),
        },
        bodyText: (document.body.innerText || "").slice(0, 50000),
        continuationControlLabel: label(continuationControl),
        finalControlLabel: label(finalControl),
      },
    };
  }, { hint: stateHint, config: browserPackConfig });
}

async function firstLocator(page, selectors) {
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    if (await locator.count()) return locator;
  }
  throw new Error("A purpose-bound guest field disappeared before disclosure.");
}

async function selectCountry(locator, countryCode) {
  const options = await locator.locator("option").evaluateAll((items) => items.map((option) => ({ value: option.value, text: option.textContent || "" })));
  const option = options.find((item) => item.value.toLowerCase() === countryCode.toLowerCase())
    ?? options.find((item) => new RegExp(`\\b${countryCode}\\b`, "i").test(item.text));
  if (!option) throw new Error("The provider form does not support the profile country.");
  await locator.selectOption(option.value);
}

async function fillGuestDetails(page, profile, alias) {
  await (await firstLocator(page, [browserPackConfig.selectors.givenName])).fill(profile.givenName);
  await (await firstLocator(page, [browserPackConfig.selectors.familyName])).fill(profile.familyName);
  await (await firstLocator(page, [browserPackConfig.selectors.email])).fill(alias);
  const transform = capability.verticalConfig.phoneTransform;
  const phoneValue = transform && profile.countryCode === transform.countryCode && new RegExp(browserPackConfig.patterns.domesticPhone).test(profile.phone)
    ? profile.phone.slice(transform.internationalPrefix.length) : profile.phone;
  await (await firstLocator(page, [browserPackConfig.selectors.phone])).fill(phoneValue);
  await selectCountry(await firstLocator(page, [browserPackConfig.selectors.countryFill]), profile.countryCode);
  const phoneCountry = page.locator(browserPackConfig.selectors.phoneCountry).first();
  if (await phoneCountry.count()) await selectCountry(phoneCountry, profile.countryCode);
  const continuation = page.getByRole("button", { name: new RegExp(browserPackConfig.patterns.continuationControl, "i") }).first();
  if (!await continuation.isVisible()) throw new Error("The recognized non-final continuation disappeared.");
  await continuation.click();
}

async function reservationResultSnapshot(page, stateHint = "reservation_result") {
  return page.evaluate(({ config, stateHint: hint }) => {
    const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
    const candidates = Array.from(document.querySelectorAll(config.selectors.confirmationCandidates)).map((element) => clean(element.textContent || ""));
    let providerReference = "";
    for (const value of [...candidates, document.body.innerText || ""]) {
      const match = value.match(new RegExp(config.patterns.reference, "i"));
      if (match) {
        providerReference = match[1];
        break;
      }
    }
    return {
      schemaVersion: "1.0",
      kind: "reservation_result",
      capturedAt: new Date().toISOString(),
      url: location.href,
      title: document.title.slice(0, 500),
      heading: (document.querySelector(config.selectors.pageHeading)?.textContent || "").slice(0, 1000),
      stateHint: hint,
      payload: {
        bodyText: (document.body.innerText || "").slice(0, 50000),
        providerReference,
      },
    };
  }, { config: browserPackConfig, stateHint });
}

function checkoutMaterial(document) {
  const { run, selectedRate, profileHandle } = document;
  return {
    action: executionPolicy.checkoutAction.id,
    boundary: executionPolicy.checkoutAction.boundary,
    intentDigest: run.contract.digest,
    propertyId: run.receipt.selected.id,
    propertyName: run.receipt.selected.name,
    rateId: selectedRate.rateId,
    roomName: selectedRate.roomName,
    currency: run.contract.currency,
    totalPrice: selectedRate.totalPrice,
    checkIn: run.contract.checkIn,
    checkOut: run.contract.checkOut,
    adults: run.contract.adults,
    rooms: run.contract.rooms,
    cancellationPolicy: selectedRate.policyText,
    profileHandle,
    summary: {
      propertyName: run.receipt.selected.name,
      roomName: selectedRate.roomName,
      currency: run.contract.currency,
      totalPrice: selectedRate.totalPrice,
      checkIn: run.contract.checkIn,
      checkOut: run.contract.checkOut,
      adults: run.contract.adults,
      rooms: run.contract.rooms,
      cancellationPolicy: selectedRate.policyText,
    },
  };
}

function reservationMaterial(document, finalReview) {
  const { run, selectedRate, profileHandle, disclosureReceipt } = document;
  const logicalEffectId = `effect:${document.id}:${executionPolicy.reservationAction.id}`;
  const checkoutProofDigest = sha256(stableJson(document.checkoutEvidence));
  const termsDigest = sha256(stableJson(finalReview.evidence));
  return {
    action: executionPolicy.reservationAction.id,
    boundary: executionPolicy.reservationAction.boundary,
    logicalEffectId,
    intentDigest: run.contract.digest,
    checkoutProofDigest,
    profileDisclosureDigest: disclosureReceipt.digest,
    termsDigest,
    propertyId: run.receipt.selected.id,
    propertyName: run.receipt.selected.name,
    rateId: selectedRate.rateId,
    roomName: selectedRate.roomName,
    checkIn: run.contract.checkIn,
    checkOut: run.contract.checkOut,
    currency: run.contract.currency,
    totalPrice: selectedRate.totalPrice,
    cancellationCutoff: finalReview.cancellationCutoff,
    cancellationLiability: finalReview.maximumCancellationLiability,
    paymentTiming: selectedRate.paymentTiming,
    reconciliationMethod: "browser_confirmation_or_run_bound_email",
    profileHandle,
    summary: {
      logicalEffectId,
      propertyName: run.receipt.selected.name,
      roomName: selectedRate.roomName,
      checkIn: run.contract.checkIn,
      checkOut: run.contract.checkOut,
      currency: run.contract.currency,
      totalPrice: selectedRate.totalPrice,
      cancellationCutoff: finalReview.cancellationCutoff,
      cancellationLiability: finalReview.maximumCancellationLiability,
      paymentTiming: selectedRate.paymentTiming,
    },
  };
}

async function waitForState(store, runId, states, challengeField) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < SESSION_TTL_MS) {
    const document = await store.get(runId);
    if (!document || TERMINAL_STATES.has(document.state)) return document;
    if (states.has(document.state)) return document;
    if (challengeField && Date.parse(document[challengeField]?.expiresAt ?? "") <= Date.now()) {
      await store.block(runId, "The attended confirmation expired before authorization. No further provider action occurred.");
      return store.get(runId);
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  await store.block(runId, "The hosted provider session expired before the next attended confirmation.");
  return store.get(runId);
}

async function pauseHostedCapability(store, document, stage, result) {
  if (typeof store.pauseCapability !== "function") return;
  const sourceSnapshot = result?.evidence?.snapshotEnvelope || null;
  const failingSnapshot = sourceSnapshot ? sanitizeSnapshot(sourceSnapshot) : null;
  if (failingSnapshot) {
    const url = new URL(failingSnapshot.url);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    failingSnapshot.url = url.href;
  }
  await store.pauseCapability(`${document.run.contract.provider}/${document.run.contract.capability}`, {
    pausedAt: new Date().toISOString(), stage,
    reason: result?.reasons?.join("; ") || "Consequential provider state was not recognized.",
    failingSnapshot,
  });
}

async function runSessionMachine({
  runId,
  store,
  dataEncryptionKey,
  launchBrowser = (options) => chromium.launch(options),
  setupPage = null,
  packDriverFactory = null,
  fixtureRecorder = null,
}) {
  let browser;
  let finalDispatchStarted = false;
  let observedCandidates = [];
  let document = null;
  const preparationAttempts = [];
  try {
    document = await store.transition(runId, ["queued"], "searching", (current) => {
      current.run.events.push(event("observe", "Reading live inventory", "The hosted operator is opening current Booking.com inventory in a private browser session."));
      current.run.receipt.explanation = "Current provider inventory is being evaluated.";
      return current;
    });
    if (!document) return;

    browser = await launchBrowser({
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
    });
    const context = await browser.newContext({
      locale: "en-GB",
      timezoneId: "Asia/Kolkata",
      viewport: { width: 1440, height: 1000 },
      userAgent: standardBrowserUserAgent(browser),
    });
    const page = await context.newPage();
    if (setupPage) await setupPage(page);
    page.setDefaultTimeout(30000);
    const packDriver = packDriverFactory ? packDriverFactory({ page }) : null;
    if (packDriver) await packDriver.assertNotBlocked();

    const candidates = await observeSearch(page, document.run.contract, packDriver, fixtureRecorder, runId);
    observedCandidates = candidates;
    document = await store.transition(runId, ["searching"], "searching", (current) => {
      current.run.candidates = candidates.slice(0, 40);
      current.run.events.push(event(
        "observe",
        "Live inventory normalized",
        `${candidates.length} readable Booking.com properties were retained; ${Core.rankCandidates(candidates).length} appear eligible at search-card level and require exact room verification.`,
        candidates.length ? "pass" : "blocked",
      ));
      return current;
    });
    if (!document) return;
    if (!candidates.length) throw new Error("Booking.com returned no readable current properties. This is an observation failure, not proof that no rooms are available.");
    const { selected, rate } = await selectBestExactRate(page, document.run.contract, candidates, preparationAttempts, packDriver, fixtureRecorder, runId);

    document = await store.transition(runId, ["searching"], "prepared", (current) => {
      current.selectedRate = rate;
      current.run.candidates = candidates.slice(0, 40);
      current.run.receipt = {
        ...current.run.receipt,
        status: "prepared_live",
        selected,
        committedAmount: rate.totalPrice,
        liveBoundary: "property_rate_selected",
        proof: [
          "Current Booking.com property and exact room observed",
          `All-in ${current.run.contract.currency} total and room quantity verified`,
          "Free cancellation and no-prepayment pay-at-property terms verified",
          "No guest data disclosed and no reservation submitted",
        ],
        explanation: "The exact room is selected in a private hosted session. Checkout requires a separate one-use confirmation.",
      };
      current.run.events.push(event("qualify", "Exact live rate selected", `${selected.name}, ${rate.roomName}, ${current.run.contract.currency} ${rate.totalPrice.toLocaleString("en-IN")} satisfies every hard constraint.`, "pass"));
      current.run.events.push(event("verify", "Stopped at checkout boundary", "No guest data has been released and no reservation control has been pressed.", "pass"));
      const material = checkoutMaterial(current);
      current.checkoutMaterial = material;
      current.checkoutChallenge = newChallenge({
        action: material.action,
        boundary: material.boundary,
        material,
        profileHandle: current.profileHandle,
        ttlMs: CHECKOUT_TTL_MS,
      });
      return current;
    });

    document = await waitForState(store, runId, new Set(["checkout_authorized"]), "checkoutChallenge");
    if (!document || document.state !== "checkout_authorized") return;

    const freshProperty = await observeProperty(page, document.run.contract, document.run.receipt.selected, packDriver, fixtureRecorder, runId);
    const freshRate = freshProperty.rates.find((item) => item.rateId === document.selectedRate.rateId && item.eligible);
    if (!freshRate || freshRate.totalPrice !== document.selectedRate.totalPrice) {
      await store.block(runId, "The exact room or price changed after checkout confirmation. The grant was revoked before navigation.");
      return;
    }
    const reserve = await prepareRate(page, document.run.contract, freshRate, packDriver);
    document = await store.transition(runId, ["checkout_authorized"], "checkout_navigating", (current) => {
      current.run.events.push(event("authorize", "Checkout navigation authorized", "The one-use grant is bound to the exact property, room, total, dates, and profile handle.", "pass"));
      current.run.events.push(event("execute", "Entering guest checkout", "Booking.com may create a temporary inventory hold. Guest details are still withheld."));
      return current;
    });
    if (!document) return;
    await Promise.all([
      page.waitForURL((url) => /(^|\.)booking\.com$/i.test(url.hostname) && url.pathname === "/book.html", { timeout: 60000 }),
      packDriver
        ? packDriver.execute(
          executionPolicy.checkoutAction.id, freshRate, { selectedRate: document.selectedRate }, { confirmed: true },
        )
        : reserve.click(),
    ]);
    await waitForProvider(page, browserPackConfig.selectors.checkoutReady, 45000, packDriver);
    const checkoutObservation = packDriver ? await packDriver.requireStage("checkout_navigating") : null;
    const checkoutStep = stagePolicy(packDriver, "checkout_navigating", "guest_details");
    const guestSnapshot = withRecognitionEvidence(
      await checkoutSnapshot(page, checkoutStep.expected_state), checkoutObservation,
    );
    const guestDetails = Core.parseGuestDetailsSnapshot(guestSnapshot, document.run.contract, document.run.receipt.selected, freshRate);
    await recordFixture(fixtureRecorder, runId, checkoutStep.expected_state, guestSnapshot, guestDetails);
    if (!guestDetails.recognized) {
      await pauseHostedCapability(store, document, "checkout_navigating", withFailingSnapshot(guestDetails, guestSnapshot));
      throw new Error(`Guest checkout could not be proven: ${guestDetails.reasons.join("; ")}`);
    }

    document = await store.transition(runId, ["checkout_navigating"], "checkout_ready", (current) => {
      current.checkoutEvidence = guestDetails.evidence;
      current.run.receipt = {
        ...current.run.receipt,
        status: "prepared_live",
        liveBoundary: "guest_checkout_ready",
        outcomeEvidence: receiptOutcomeEvidence(guestDetails.evidence),
        proof: [...current.run.receipt.proof, "Recognized guest-details boundary; no personal data transmitted"],
        explanation: "Guest checkout is recognized. Profile disclosure requires a separate one-use confirmation.",
      };
      current.run.events.push(event("verify", "Guest form ready", "The provider guest-details state and exact total were recognized. Personal details remain encrypted and undisclosed.", "pass"));
      const material = {
        action: executionPolicy.disclosureAction.id,
        boundary: executionPolicy.disclosureAction.boundary,
        providerOrigin: PROVIDER_ORIGIN,
        purpose: executionPolicy.purpose,
        profileHandle: current.profileHandle,
        fields: executionPolicy.fields,
        checkoutProofDigest: sha256(stableJson(guestDetails.evidence)),
        summary: {
          origin: PROVIDER_ORIGIN,
          purpose: "Hotel guest details for this run",
          fields: "Given name, family name, run email alias, phone, country",
          finalAuthority: "Not included; final reservation requires a separate confirmation",
        },
      };
      current.disclosureMaterial = material;
      current.disclosureChallenge = newChallenge({
        action: material.action,
        boundary: material.boundary,
        material,
        profileHandle: current.profileHandle,
        ttlMs: DISCLOSURE_TTL_MS,
      });
      return current;
    });

    document = await waitForState(store, runId, new Set(["disclosure_authorized"]), "disclosureChallenge");
    if (!document || document.state !== "disclosure_authorized") return;

    document = await store.transition(runId, ["disclosure_authorized"], "arming", (current) => {
      current.run.events.push(event("authorize", "Guest disclosure authorized", "Exactly five purpose-bound guest fields may be released once to Booking.com.", "pass"));
      current.run.events.push(event("execute", "Filling guest details", "The hosted operator is filling only the reviewed guest fields and using the non-final continuation."));
      return current;
    });
    if (!document) return;
    if (typeof store.releaseProfile !== "function") throw new Error("A transactional one-use hosted profile broker is required.");
    const profileRelease = await store.releaseProfile(runId, {
      challengeDigest: document.disclosureChallenge.digest,
      profileHandle: document.profileHandle,
      fields: document.disclosureMaterial.fields,
      origin: document.disclosureMaterial.providerOrigin,
      purpose: document.disclosureMaterial.purpose,
    });
    const profile = decryptJson(profileRelease.profileCipher, dataEncryptionKey);
    const aliasBinding = await store.mintAlias(document);
    await fillGuestDetails(page, profile, aliasBinding.alias);
    await page.waitForTimeout(1500);
    if (packDriver) await packDriver.assertNotBlocked();
    else await assertNotBlocked(page);
    const finalObservation = packDriver ? await packDriver.requireStage("final_review") : null;
    const finalReviewStep = stagePolicy(packDriver, "final_review", "final_review");
    const finalSnapshot = withRecognitionEvidence(
      await checkoutSnapshot(page, finalReviewStep.expected_state), finalObservation,
    );
    const finalReview = Core.parseFinalReviewSnapshot(finalSnapshot, document.run.contract, document.run.receipt.selected, document.selectedRate);
    await recordFixture(fixtureRecorder, runId, finalReviewStep.expected_state, finalSnapshot, finalReview);
    if (!finalReview.recognized) {
      await pauseHostedCapability(store, document, "arming", withFailingSnapshot(finalReview, finalSnapshot));
      throw new Error(`Final review could not be proven: ${finalReview.reasons.join("; ")}`);
    }

    const disclosureReceipt = {
      digest: sha256(stableJson({
        runId,
        profileHandle: document.profileHandle,
        fields: document.disclosureMaterial.fields,
        providerOrigin: PROVIDER_ORIGIN,
        usedAt: new Date().toISOString(),
      })),
      fields: document.disclosureMaterial.fields,
      aliasBindingId: aliasBinding.bindingId,
      brokerReceiptDigest: profileRelease.receiptDigest,
      placeholder: false,
    };
    document = await store.transition(runId, ["disclosing"], "armed", (current) => {
      current.disclosureReceipt = disclosureReceipt;
      current.finalReview = finalReview;
      const material = reservationMaterial(current, finalReview);
      current.reservationMaterial = material;
      current.reservationChallenge = newChallenge({
        action: material.action,
        boundary: material.boundary,
        material,
        profileHandle: current.profileHandle,
        ttlMs: RESERVATION_TTL_MS,
      });
      current.cancellationPolicy = finalReview.cancellationPolicyText;
      current.run.receipt = {
        ...current.run.receipt,
        status: "prepared_live",
        liveBoundary: "armed",
        finalSubmissionAllowed: true,
        outcomeEvidence: receiptOutcomeEvidence(finalReview.evidence),
        logicalEffectId: material.logicalEffectId,
        proof: [...current.run.receipt.proof, "Purpose-bound profile disclosed once", "Exact final reservation control recognized but not pressed"],
        explanation: "The final Booking.com terms are recognized. One short-lived exact confirmation is required to create the reservation.",
      };
      current.run.events.push(event("verify", "Final terms ready", "Guest details were accepted and the exact final liability was recognized. The reservation control remains untouched.", "pass"));
      return current;
    });

    document = await waitForState(store, runId, new Set(["reservation_authorized"]), "reservationChallenge");
    if (!document || document.state !== "reservation_authorized") return;

    const revalidationStep = stagePolicy(packDriver, "reservation_revalidating", "final_review");
    const revalidationObservation = packDriver ? await packDriver.requireStage("reservation_revalidating") : null;
    const revalidationSnapshot = withRecognitionEvidence(
      await checkoutSnapshot(page, revalidationStep.expected_state), revalidationObservation,
    );
    const revalidated = Core.parseFinalReviewSnapshot(revalidationSnapshot, document.run.contract, document.run.receipt.selected, document.selectedRate);
    await recordFixture(fixtureRecorder, runId, revalidationStep.stage, revalidationSnapshot, revalidated);
    if (!revalidated.recognized) {
      await pauseHostedCapability(store, document, "reservation_authorized", withFailingSnapshot(revalidated, revalidationSnapshot));
      await store.block(runId, `Final terms changed before dispatch: ${revalidated.reasons.join("; ")}`);
      return;
    }
    const freshMaterial = reservationMaterial(document, revalidated);
    if (sha256(stableJson(freshMaterial)) !== document.reservationChallenge.digest) {
      await store.block(runId, "Final price or liability changed after confirmation. The grant was revoked before submission.");
      return;
    }

    document = await store.transition(runId, ["reservation_authorized"], "reservation_submitting", (current) => {
      current.finalDispatch = {
        logicalEffectId: current.reservationMaterial.logicalEffectId,
        checkpointDigest: sha256(stableJson({ runId, reservationDigest: current.reservationChallenge.digest, at: new Date().toISOString() })),
        dispatchAttempts: 1,
        startedAt: new Date().toISOString(),
      };
      current.run.receipt = {
        ...current.run.receipt,
        effectStatus: "dispatching",
        dispatchAttempts: 1,
        grantDigest: current.reservationChallenge.digest,
      };
      current.run.events.push(event("authorize", "Final reservation confirmed", "The one-use grant matches the current property, room, dates, amount, cancellation exposure, and guest profile.", "pass"));
      current.run.events.push(event("execute", "Submitting one exact reservation", `The recognized final control will be pressed once for ${current.run.contract.currency} ${current.selectedRate.totalPrice.toLocaleString("en-IN")}.`));
      return current;
    });
    if (!document) return;
    finalDispatchStarted = true;

    if (packDriver) {
      await packDriver.execute(
        executionPolicy.reservationAction.id,
        {
          propertyName: document.run.receipt.selected.name,
          totalPrice: document.selectedRate.totalPrice,
          cancellationPolicyText: revalidated.cancellationPolicyText,
        },
        { selected: document.run.receipt.selected, selectedRate: document.selectedRate, finalReview: revalidated },
        { confirmed: true },
      );
    } else {
      const finalControl = page.getByRole("button", { name: /complete booking|book now|confirm (?:booking|reservation)|reserve now/i }).first();
      if (!await finalControl.isVisible()) throw new Error("The exact final reservation control disappeared after the commit checkpoint.");
      await finalControl.click();
    }
    await page.waitForTimeout(2500);
    await page.waitForLoadState("domcontentloaded", { timeout: 30000 }).catch(() => {});
    const resultStep = stagePolicy(packDriver, "reservation_submitting", "reservation_result");
    const resultObservation = packDriver ? await packDriver.requireStage("reservation_submitting") : null;
    const resultSnapshot = withRecognitionEvidence(
      await reservationResultSnapshot(page, resultStep.expected_state), resultObservation,
    );
    const result = Core.parseReservationResultSnapshot(
      resultSnapshot,
      document.run.contract,
      document.run.receipt.selected,
      document.selectedRate,
    );
    await recordFixture(fixtureRecorder, runId, resultStep.expected_state, resultSnapshot, result);
    if (!result.recognized) {
      await pauseHostedCapability(store, document, "reservation_submitting", withFailingSnapshot(result, resultSnapshot));
      await store.unknown(runId, `Booking.com did not provide exact confirmation proof: ${result.reasons.join("; ")}`, result);
      return;
    }
    await store.transition(runId, ["reservation_submitting"], "succeeded", (current) => {
      current.run.receipt = {
        ...current.run.receipt,
        status: "succeeded_live",
        liveBoundary: "reservation_confirmed",
        finalSubmissionAllowed: false,
        providerReference: result.providerReference,
        effectStatus: "succeeded",
        outcomeEvidence: receiptOutcomeEvidence({ ...result, observedAt: new Date().toISOString() }),
        proof: [...current.run.receipt.proof, `Booking.com reservation reference: ${result.providerReference}`, "Exact property and all-in amount matched after submission"],
        explanation: "The reservation was submitted once and verified from Booking.com's confirmation state.",
      };
      current.run.events.push(event("verify", "Reservation confirmed by provider", `Booking.com returned reference ${result.providerReference} for the exact authorized reservation.`, "pass"));
      return current;
    });
  } catch (error) {
    const detail = safeError(error);
    const stageObservation = error?.stageObservation;
    if (stageObservation?.step?.boundary && stageObservation.step.boundary !== "read_only" && document) {
      await pauseHostedCapability(store, document, stageObservation.step.stage, {
        reasons: [detail],
        evidence: { snapshotEnvelope: stageObservation.snapshotEnvelope },
      }).catch(() => {});
    }
    if (!finalDispatchStarted && observedCandidates.length && preparationAttempts.length) {
      await store.transition(runId, ["searching"], "searching", (current) => {
        current.run.candidates = annotatedCandidates(observedCandidates.slice(0, 40), preparationAttempts);
        current.run.preparationAttempts = preparationAttempts.slice(0, 12);
        current.run.events.push(event(
          "qualify",
          "Exact-room verification did not complete",
          `${preparationAttempts.length} property attempts were retained with their safe failure reasons. No provider action or guest disclosure occurred.`,
          "blocked",
        ));
        return current;
      }).catch(() => {});
    }
    if (finalDispatchStarted) await store.unknown(runId, detail, null).catch(() => {});
    else await store.block(runId, detail).catch(() => {});
  } finally {
    if (browser) await browser.close().catch(() => {});
    await store.releaseLock(runId).catch(() => {});
  }
}


export async function runLodgingPackSession(options) {
  if (typeof options.packDriverFactory !== "function") throw new Error("The lodging pack driver is required on the default hosted path.");
  return runSessionMachine(options);
}

export async function runLegacyHostedSession(options) {
  return runSessionMachine({ ...options, packDriverFactory: null });
}
