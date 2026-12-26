(function installLodgingRuntime() {
  "use strict";

  const capability = self.WindowActiveCapabilityManifest;
  const Core = self.WindowLodgingCore.create({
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
  const SnapshotCore = self.WindowPageSnapshotCore;
  const selectors = Object.freeze(capability.verticalConfig.selectors || {});
  const attributes = Object.freeze(capability.verticalConfig.attributes || {});
  const patterns = Object.freeze({ ...(capability.patternLibrary || {}), ...(capability.verticalConfig.patterns || {}) });
  let stoppedRuns = new Set();

  function stateForStage(stage) {
    return capability.stepGraph.find((step) => step.stage === stage)?.expectedState || null;
  }

  function selector(name, substitutions = {}) {
    const source = selectors[name];
    if (!source) throw new Error(`The lodging pack is missing selector ${name}.`);
    return Object.entries(substitutions).reduce(
      (value, [key, replacement]) => value.replaceAll(`{${key}}`, CSS.escape(String(replacement))),
      source,
    );
  }

  function pattern(name) {
    const source = patterns[name];
    if (!source) throw new Error(`The lodging pack is missing pattern ${name}.`);
    return new RegExp(source, "i");
  }

  function attribute(name) {
    const value = attributes[name];
    if (!value) throw new Error(`The lodging pack is missing attribute ${name}.`);
    return value;
  }

  function makeSnapshot(kind, payload, stateHint = null) {
    const fragment = stateHint ? capability.runtimeFragments?.[stateHint] : null;
    return SnapshotCore.fromDocument(kind, {
      ...payload,
      ...(fragment ? { recognition: SnapshotCore.recognitionEvidence(fragment) } : {}),
    }, stateHint);
  }

  function waitFor(selector, timeoutMs = 25000) {
    return new Promise((resolve, reject) => {
      const existing = document.querySelector(selector);
      if (existing) return resolve(existing);
      const timeout = setTimeout(() => {
        observer.disconnect();
        reject(new Error(`Timed out waiting for ${selector}`));
      }, timeoutMs);
      const observer = new MutationObserver(() => {
        const element = document.querySelector(selector);
        if (!element) return;
        clearTimeout(timeout);
        observer.disconnect();
        resolve(element);
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
    });
  }

  function waitForCondition(predicate, timeoutMs = 25000) {
    return new Promise((resolve, reject) => {
      if (predicate()) return resolve();
      const timeout = setTimeout(() => {
        observer.disconnect();
        reject(new Error("Timed out waiting for the exact provider currency."));
      }, timeoutMs);
      const observer = new MutationObserver(() => {
        if (!predicate()) return;
        clearTimeout(timeout);
        observer.disconnect();
        resolve();
      });
      observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    });
  }

  function cardSnapshot(card) {
    const text = card.innerText || "";
    const rateInformation = card.querySelector(selector("availabilityRateInformation"))?.innerText || "";
    const fallbackTaxText = rateInformation.split("\n").map(Core.cleanText).filter((line) => pattern("taxOrFee").test(line)).join(" ");
    const roomLines = text.split("\n").map(Core.cleanText).filter(Boolean);
    const cancellationIndex = roomLines.findIndex((line) => pattern("freeCancellation").test(line));
    const roomText = cancellationIndex > 0 ? roomLines.slice(Math.max(0, cancellationIndex - 3), cancellationIndex).find((line) => pattern("roomKind").test(line)) : "";
    return makeSnapshot("search", {
      text,
      title: card.querySelector(selector("title"))?.textContent || "",
      href: card.querySelector(selector("titleLink"))?.href || "",
      starLabel: card.querySelector(selector("ratingStars"))?.closest("button")?.getAttribute(attribute("accessibleLabel")) || "",
      reviewText: card.querySelector(selector("reviewScore"))?.innerText || "",
      address: card.querySelector(selector("addressLink"))?.textContent || "",
      priceText: card.querySelector(selector("price"))?.textContent || rateInformation,
      taxText: card.querySelector(selector("taxes"))?.textContent || fallbackTaxText,
      roomText,
    }, stateForStage("search"));
  }

  async function observeSearch(message) {
    await waitFor(selector("searchCard"));
    if (stoppedRuns.has(message.runId)) return;
    const cards = Array.from(document.querySelectorAll(selector("searchCard")));
    const snapshots = cards.map(cardSnapshot);
    const candidates = snapshots.map((snapshot) => Core.parseSearchCardSnapshot(snapshot, message.contract));
    const summary = document.body.innerText.match(pattern("propertyCount"));
    const totalProperties = summary ? Number(summary[1].replaceAll(",", "")) : candidates.length;
    chrome.runtime.sendMessage({
      type: "WINDOW_STATE_RESULT",
      payload: { resultKind: "search", runId: message.runId, candidates, snapshots, totalProperties, url: location.href },
    });
  }

  function ratePolicyText(select) {
    const rateId = select.getAttribute(attribute("rateId")) || "";
    const matching = rateId ? Array.from(document.querySelectorAll(selector("rateRowById", { rateId }))) : [];
    const rich = matching.map((element) => element.innerText || "").find((text) => pattern("ratePolicy").test(text));
    if (rich) return rich;
    let row = select.closest("tr");
    for (let index = 0; row && index < 4; index += 1, row = row.previousElementSibling) {
      if (pattern("ratePolicy").test(row.innerText || "")) return row.innerText;
    }
    return "";
  }

  async function observeProperty(message) {
    await waitFor(selector("rateSelector"));
    if (message.contract.currency === "INR") {
      await waitForCondition(() => Array.from(document.querySelectorAll(selector("rateSelector"))).some((select) =>
        pattern("currencyAmount").test(select.querySelector(selector("roomOption", { rooms: message.contract.rooms }))?.textContent || ""),
      ));
    }
    if (stoppedRuns.has(message.runId)) return;
    const snapshots = Array.from(document.querySelectorAll(selector("rateSelector"))).map((select) => {
      const roomId = select.getAttribute(attribute("roomDescription")) || "";
      const option = select.querySelector(selector("roomOption", { rooms: message.contract.rooms }));
      return makeSnapshot("property", {
        rateId: select.getAttribute(attribute("rateId")) || "",
        roomName: document.getElementById(roomId)?.innerText || "",
        optionText: option?.textContent || "",
        policyText: ratePolicyText(select),
      }, stateForStage("property"));
    });
    const rates = snapshots.map((snapshot) => Core.parseRateSnapshot(snapshot, message.contract));
    chrome.runtime.sendMessage({
      type: "WINDOW_STATE_RESULT",
      payload: {
        resultKind: "property",
        runId: message.runId,
        propertyName: document.querySelector(selector("propertyHeading"))?.textContent?.trim() || document.title,
        rates,
        snapshots,
        url: location.href,
      },
    });
  }

  async function prepareRate(message) {
    if (stoppedRuns.has(message.runId)) return;
    const select = await waitFor(selector("rateSelectorById", { rateId: message.rateId }));
    const option = select.querySelector(selector("roomOption", { rooms: message.rooms }));
    if (!option) throw new Error("The exact room quantity is no longer available.");
    select.value = String(message.rooms);
    select.dispatchEvent(new Event("input", { bubbles: true }));
    select.dispatchEvent(new Event("change", { bubbles: true }));
    select.scrollIntoView({ behavior: "smooth", block: "center" });
    await new Promise((resolve) => setTimeout(resolve, 700));
    const checkoutButton = Array.from(document.querySelectorAll(selector("submitControls"))).find((button) => pattern("checkoutBoundary").test(button.textContent || ""));
    chrome.runtime.sendMessage({
      type: "WINDOW_STATE_RESULT",
      payload: {
        resultKind: "rate_prepared",
        runId: message.runId,
        rateId: message.rateId,
        rooms: message.rooms,
        checkoutBoundaryVisible: Boolean(checkoutButton),
        checkoutBoundaryLabel: Core.cleanText(checkoutButton?.textContent || ""),
        url: location.href,
      },
    });
  }

  async function enterCheckout(message) {
    if (stoppedRuns.has(message.runId)) return;
    if (!pattern("propertyPath").test(location.pathname)) throw new Error("Checkout navigation is permitted only from a recognized lodging property page.");
    const select = await waitFor(selector("rateSelectorById", { rateId: message.rateId }));
    if (select.value !== String(message.rooms)) throw new Error("The exact authorized room quantity is no longer selected.");
    const navigationButton = Array.from(document.querySelectorAll(selector("submitControls"))).find((button) => pattern("guestCheckoutControl").test(Core.cleanText(button.textContent || "")));
    if (!navigationButton) throw new Error("The exact guest-checkout navigation control is not recognized.");
    const form = navigationButton.closest("form");
    const action = form?.getAttribute(attribute("formAction"));
    if (action) {
      const actionUrl = new URL(action, location.href);
      if (!capability.allowedOrigins.some((pattern) => {
        const host = String(pattern).slice("https://".length);
        const suffix = host.startsWith("*.") ? host.slice(2) : null;
        return actionUrl.protocol === "https:" && (suffix ? actionUrl.hostname === suffix || actionUrl.hostname.endsWith(`.${suffix}`) : actionUrl.hostname === host);
      })) throw new Error("The guest-checkout navigation target is outside the capability origin scope.");
    }
    navigationButton.click();
  }

  function hasField(name) {
    return Boolean(document.querySelector(selector(name)));
  }

  function checkoutFieldSnapshot() {
    return {
      givenName: hasField("givenName"),
      familyName: hasField("familyName"),
      email: hasField("email"),
      phone: hasField("phone"),
      countryCode: hasField("countryPresent"),
    };
  }

  function checkoutControls() {
    const controls = Array.from(document.querySelectorAll(selector("submitControls")));
    const label = (element) => Core.cleanText(element?.textContent || element?.value || "");
    const finalControl = controls.find((element) => pattern("finalControl").test(label(element)));
    const continuationControl = controls.find((element) => pattern("continuationControl").test(label(element)) && element !== finalControl);
    return { continuationControl, finalControl };
  }

  function checkoutSnapshot(stateHint = null) {
    const { continuationControl, finalControl } = checkoutControls();
    return makeSnapshot("checkout", {
      fields: checkoutFieldSnapshot(),
      bodyText: (document.body.innerText || "").slice(0, 50000),
      continuationControlLabel: Core.cleanText(continuationControl?.textContent || continuationControl?.value || ""),
      finalControlLabel: Core.cleanText(finalControl?.textContent || finalControl?.value || ""),
    }, stateHint);
  }

  async function observeCheckout(message) {
    await waitFor(selector("checkoutReady"));
    if (stoppedRuns.has(message.runId)) return;
    const snapshot = checkoutSnapshot(message.step?.expectedState || null);
    const checkout = Core.parseCheckoutSnapshot(snapshot, message.contract, message.selected, message.selectedRate);
    chrome.runtime.sendMessage({
      type: "WINDOW_STATE_RESULT",
      payload: { resultKind: "checkout", runId: message.runId, checkout, snapshot },
    });
  }

  function field(name) {
    return document.querySelector(selector(name));
  }

  function fillValue(element, value) {
    if (!element) throw new Error("A purpose-bound guest field disappeared before disclosure.");
    element.focus();
    element.value = String(value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function fillCountryCode(element, countryCode) {
    if (!element || element.tagName !== "SELECT") throw new Error("The purpose-bound country selector disappeared before disclosure.");
    const option = Array.from(element.options).find((candidate) => candidate.value.toLowerCase() === String(countryCode).toLowerCase());
    if (!option) throw new Error("The purpose-bound country code is not supported by the provider form.");
    fillValue(element, option.value);
  }

  function providerPhoneValue(values) {
    const phone = String(values.phone || "");
    const transform = capability.verticalConfig.phoneTransform;
    if (transform && values.countryCode === transform.countryCode && pattern("domesticPhone").test(phone)) {
      return phone.slice(transform.internationalPrefix.length);
    }
    return phone;
  }

  async function fillGuestDetails(message) {
    if (stoppedRuns.has(message.runId)) return;
    const guestState = stateForStage("checkout_navigating");
    const beforeSnapshot = checkoutSnapshot(guestState);
    const before = Core.parseGuestDetailsSnapshot(beforeSnapshot, message.contract, message.selected, message.selectedRate);
    if (!before.recognized) throw new Error(`Guest-details state drifted before disclosure: ${before.reasons.join("; ")}`);
    const values = message.fields || {};
    if (typeof message.placeholder !== "boolean" || Object.keys(values).sort().join(",") !== "countryCode,email,familyName,givenName,phone") {
      throw new Error("Live disclosure requires the exact receipt-bound guest field set.");
    }
    fillValue(field("givenName"), values.givenName);
    fillValue(field("familyName"), values.familyName);
    fillValue(field("email"), values.email);
    fillValue(field("phone"), providerPhoneValue(values));
    const country = field("countryFill");
    fillCountryCode(country, values.countryCode);
    const phoneCountry = field("phoneCountry");
    if (phoneCountry) fillCountryCode(phoneCountry, values.countryCode);
    const afterSnapshot = checkoutSnapshot(guestState);
    const after = Core.parseGuestDetailsSnapshot(afterSnapshot, message.contract, message.selected, message.selectedRate);
    if (!after.recognized) throw new Error(`Guest-details state drifted after disclosure: ${after.reasons.join("; ")}`);
    const { continuationControl } = checkoutControls();
    if (!continuationControl) throw new Error("The recognized non-final continuation control disappeared.");
    await chrome.runtime.sendMessage({
      type: "WINDOW_STATE_RESULT",
      payload: { resultKind: "guest_details_filled", runId: message.runId, evidence: after.evidence, snapshot: afterSnapshot, checkout: after },
    });
    continuationControl.click();
  }

  function reservationReference() {
    const candidates = Array.from(document.querySelectorAll(selector("confirmationCandidates")))
      .map((element) => Core.cleanText(element.textContent || ""));
    const corpus = [...candidates, document.body.innerText || ""];
    for (const value of corpus) {
      const match = value.match(pattern("reference"));
      if (match) return match[1];
    }
    return "";
  }

  function reservationResultSnapshot(stateHint = stateForStage("reservation_submitting")) {
    return makeSnapshot("reservation_result", {
      bodyText: (document.body.innerText || "").slice(0, 50000),
      providerReference: reservationReference(),
    }, stateHint);
  }

  async function observeReservationResult(message) {
    await waitFor(selector("body"));
    if (stoppedRuns.has(message.runId)) return;
    const snapshot = reservationResultSnapshot(message.step?.expectedState || stateForStage("reservation_submitting"));
    const result = Core.parseReservationResultSnapshot(snapshot, message.contract, message.selected, message.selectedRate);
    chrome.runtime.sendMessage({
      type: "WINDOW_STATE_RESULT",
      payload: {
        resultKind: "reservation",
        runId: message.runId,
        result,
        snapshot,
      },
    });
  }

  async function submitReservation(message) {
    if (stoppedRuns.has(message.runId)) return;
    const current = Core.parseFinalReviewSnapshot(checkoutSnapshot(stateForStage("final_review")), message.contract, message.selected, message.selectedRate);
    if (!current.recognized) throw new Error(`Final reservation state drifted before submission: ${current.reasons.join("; ")}`);
    const { finalControl } = checkoutControls();
    if (!finalControl) throw new Error("The exact final reservation control disappeared before submission.");
    finalControl.click();
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await observeReservationResult(message);
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type) return;
    if (message.type === "WINDOW_RUN_STOP") {
      stoppedRuns.add(message.runId);
      sendResponse({ stopped: true });
      return;
    }
    const operation = message.type === "WINDOW_OBSERVE_STATE" && message.step?.stage === "search"
      ? observeSearch(message)
      : message.type === "WINDOW_OBSERVE_STATE" && message.step?.stage === "property"
        ? observeProperty(message)
        : message.type === "WINDOW_OBSERVE_STATE" && ["checkout_navigating", "final_review", "disclosing", "reservation_revalidating"].includes(message.step?.stage)
          ? observeCheckout(message)
          : message.type === "WINDOW_OBSERVE_STATE" && message.step?.stage === "reservation_submitting"
            ? observeReservationResult(message)
            : message.type === "WINDOW_EXECUTE_STEP" && message.execution === "prepare_rate"
              ? prepareRate(message)
              : message.type === "WINDOW_EXECUTE_STEP" && message.execution === "enter_checkout"
                ? enterCheckout(message)
                : message.type === "WINDOW_EXECUTE_STEP" && message.execution === "fill_guest_details"
                  ? fillGuestDetails(message)
                  : message.type === "WINDOW_EXECUTE_STEP" && message.execution === "submit_reservation"
                  ? submitReservation(message)
          : null;
    if (!operation) return;
    operation.catch((error) => {
      chrome.runtime.sendMessage({ type: "WINDOW_PROVIDER_ERROR", payload: { runId: message.runId, message: error.message } });
    });
    sendResponse({ accepted: true });
  });

})();
