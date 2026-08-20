(function installBookingContent() {
  "use strict";

  const Core = self.WindowBookingCore;
  let stoppedRuns = new Set();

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
    const rateInformation = card.querySelector('[data-testid="availability-rate-information"]')?.innerText || "";
    const fallbackTaxText = rateInformation.split("\n").map(Core.cleanText).filter((line) => /tax|fee|additional charges/i.test(line)).join(" ");
    const roomLines = text.split("\n").map(Core.cleanText).filter(Boolean);
    const cancellationIndex = roomLines.findIndex((line) => /free cancellation/i.test(line));
    const roomText = cancellationIndex > 0 ? roomLines.slice(Math.max(0, cancellationIndex - 3), cancellationIndex).find((line) => /room|studio|suite|bed/i.test(line)) : "";
    return {
      text,
      title: card.querySelector('[data-testid="title"]')?.textContent || "",
      href: card.querySelector('[data-testid="title-link"]')?.href || "",
      starLabel: card.querySelector('[data-testid="rating-stars"]')?.closest("button")?.getAttribute("aria-label") || "",
      reviewText: card.querySelector('[data-testid="review-score"]')?.innerText || "",
      address: card.querySelector('[data-testid="address-link"]')?.textContent || "",
      priceText: card.querySelector('[data-testid="price-and-discounted-price"]')?.textContent || rateInformation,
      taxText: card.querySelector('[data-testid="taxes-and-charges"]')?.textContent || fallbackTaxText,
      roomText,
    };
  }

  async function observeSearch(message) {
    await waitFor('[data-testid="property-card"]');
    if (stoppedRuns.has(message.runId)) return;
    const cards = Array.from(document.querySelectorAll('[data-testid="property-card"]'));
    const candidates = cards.map((card) => Core.parseSearchCardSnapshot(cardSnapshot(card), message.contract));
    const summary = document.body.innerText.match(/[^\n]+:\s*([\d,]+)\s+properties found/i);
    const totalProperties = summary ? Number(summary[1].replaceAll(",", "")) : candidates.length;
    chrome.runtime.sendMessage({
      type: "WINDOW_BOOKING_SEARCH_RESULT",
      payload: { runId: message.runId, candidates, totalProperties, url: location.href },
    });
  }

  function ratePolicyText(select) {
    const rateId = select.getAttribute("data-block-id") || "";
    const matching = rateId ? Array.from(document.querySelectorAll(`[data-block-id="${CSS.escape(rateId)}"]`)) : [];
    const rich = matching.map((element) => element.innerText || "").find((text) => /Price|taxes and fees|free cancellation|prepayment/i.test(text));
    if (rich) return rich;
    let row = select.closest("tr");
    for (let index = 0; row && index < 4; index += 1, row = row.previousElementSibling) {
      if (/Price|taxes and fees|free cancellation|prepayment/i.test(row.innerText || "")) return row.innerText;
    }
    return "";
  }

  async function observeProperty(message) {
    await waitFor('[data-testid="select-room-trigger"]');
    if (message.contract.currency === "INR") {
      await waitForCondition(() => Array.from(document.querySelectorAll('[data-testid="select-room-trigger"]')).some((select) =>
        /(?:₹|\bINR\b|\bRs\.?)\s*[\d,]+/i.test(select.querySelector(`option[value="${message.contract.rooms}"]`)?.textContent || ""),
      ));
    }
    if (stoppedRuns.has(message.runId)) return;
    const rates = Array.from(document.querySelectorAll('[data-testid="select-room-trigger"]')).map((select) => {
      const roomId = select.getAttribute("aria-describedby") || "";
      const option = select.querySelector(`option[value="${message.contract.rooms}"]`);
      return Core.parseRateSnapshot({
        rateId: select.getAttribute("data-block-id") || "",
        roomName: document.getElementById(roomId)?.innerText || "",
        optionText: option?.textContent || "",
        policyText: ratePolicyText(select),
      }, message.contract);
    });
    chrome.runtime.sendMessage({
      type: "WINDOW_BOOKING_PROPERTY_RESULT",
      payload: {
        runId: message.runId,
        propertyName: document.querySelector("h2")?.textContent?.trim() || document.title,
        rates,
        url: location.href,
      },
    });
  }

  async function prepareRate(message) {
    if (stoppedRuns.has(message.runId)) return;
    const selector = `[data-testid="select-room-trigger"][data-block-id="${CSS.escape(message.rateId)}"]`;
    const select = await waitFor(selector);
    const option = select.querySelector(`option[value="${message.rooms}"]`);
    if (!option) throw new Error("The exact room quantity is no longer available.");
    select.value = String(message.rooms);
    select.dispatchEvent(new Event("input", { bubbles: true }));
    select.dispatchEvent(new Event("change", { bubbles: true }));
    select.scrollIntoView({ behavior: "smooth", block: "center" });
    await new Promise((resolve) => setTimeout(resolve, 700));
    const checkoutButton = Array.from(document.querySelectorAll('button[type="submit"]')).find((button) => /reserve/i.test(button.textContent || ""));
    chrome.runtime.sendMessage({
      type: "WINDOW_BOOKING_RATE_PREPARED",
      payload: {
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
    if (!/^\/hotel\//.test(location.pathname)) throw new Error("Checkout navigation is permitted only from a recognized Booking.com property page.");
    const selector = `[data-testid="select-room-trigger"][data-block-id="${CSS.escape(message.rateId)}"]`;
    const select = await waitFor(selector);
    if (select.value !== String(message.rooms)) throw new Error("The exact authorized room quantity is no longer selected.");
    const navigationButton = Array.from(document.querySelectorAll('button[type="submit"]')).find((button) => /^i['’]ll reserve$/i.test(Core.cleanText(button.textContent || "")));
    if (!navigationButton) throw new Error("The exact guest-checkout navigation control is not recognized.");
    const form = navigationButton.closest("form");
    const action = form?.getAttribute("action");
    if (action) {
      const actionUrl = new URL(action, location.href);
      if (actionUrl.protocol !== "https:" || !/(^|\.)booking\.com$/i.test(actionUrl.hostname)) throw new Error("The guest-checkout navigation target is outside Booking.com.");
    }
    navigationButton.click();
  }

  function hasField(selectors) {
    return selectors.some((selector) => Boolean(document.querySelector(selector)));
  }

  function checkoutFieldSnapshot() {
    return {
      givenName: hasField(['input[name="firstname"]', 'input[autocomplete="given-name"]']),
      familyName: hasField(['input[name="lastname"]', 'input[autocomplete="family-name"]']),
      email: hasField(['input[name="email"]', 'input[type="email"]', 'input[autocomplete="email"]']),
      phone: hasField(['input[name="phone"]', 'input[name="phoneNumber"]', 'input[type="tel"]', 'input[autocomplete="tel"]']),
      countryCode: hasField([
        'select[name="cc1"]',
        'select[name="country"]',
        'select[autocomplete="country"]',
        '[data-testid="phone-country-picker"]',
        'button[aria-label*="country code" i]',
      ]),
    };
  }

  function checkoutControls() {
    const controls = Array.from(document.querySelectorAll('button[type="submit"], input[type="submit"]'));
    const label = (element) => Core.cleanText(element?.textContent || element?.value || "");
    const finalControl = controls.find((element) => /complete booking|book now|confirm (?:booking|reservation)|reserve now/i.test(label(element)));
    const continuationControl = controls.find((element) => /next|final details|continue|review/i.test(label(element)) && element !== finalControl);
    return { continuationControl, finalControl };
  }

  function checkoutSnapshot(stateHint = null) {
    const { continuationControl, finalControl } = checkoutControls();
    return {
      url: location.href,
      title: document.title,
      heading: document.querySelector("h1")?.textContent || "",
      fields: checkoutFieldSnapshot(),
      bodyText: (document.body.innerText || "").slice(0, 50000),
      continuationControlLabel: Core.cleanText(continuationControl?.textContent || continuationControl?.value || ""),
      finalControlLabel: Core.cleanText(finalControl?.textContent || finalControl?.value || ""),
      stateHint,
    };
  }

  async function observeCheckout(message) {
    await waitFor('input[name="firstname"], input[autocomplete="given-name"], button[type="submit"], input[type="submit"]');
    if (stoppedRuns.has(message.runId)) return;
    const snapshot = checkoutSnapshot();
    chrome.runtime.sendMessage({
      type: "WINDOW_BOOKING_CHECKOUT_RESULT",
      payload: { runId: message.runId, checkout: Core.parseCheckoutSnapshot(snapshot, message.contract, message.selected, message.selectedRate) },
    });
  }

  function field(selectors) {
    return selectors.map((selector) => document.querySelector(selector)).find(Boolean) || null;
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
    if (values.countryCode === "IN" && /^\+91\d{10}$/.test(phone)) return phone.slice(3);
    return phone;
  }

  async function fillGuestDetails(message) {
    if (stoppedRuns.has(message.runId)) return;
    const before = Core.parseGuestDetailsSnapshot(checkoutSnapshot(), message.contract, message.selected, message.selectedRate);
    if (!before.recognized) throw new Error(`Guest-details state drifted before disclosure: ${before.reasons.join("; ")}`);
    const values = message.fields || {};
    if (!message.placeholder || Object.keys(values).sort().join(",") !== "countryCode,email,familyName,givenName,phone") {
      throw new Error("Tonight's live disclosure requires the exact synthetic placeholder field set.");
    }
    fillValue(field(['input[name="firstname"]', 'input[autocomplete="given-name"]']), values.givenName);
    fillValue(field(['input[name="lastname"]', 'input[autocomplete="family-name"]']), values.familyName);
    fillValue(field(['input[name="email"]', 'input[type="email"]', 'input[autocomplete="email"]']), values.email);
    fillValue(field(['input[name="phone"]', 'input[name="phoneNumber"]', 'input[type="tel"]', 'input[autocomplete="tel"]']), providerPhoneValue(values));
    const country = field(['select[name="cc1"]', 'select[name="country"]', 'select[autocomplete="country"]']);
    fillCountryCode(country, values.countryCode);
    const phoneCountry = field(['select[name="countryCode"]']);
    if (phoneCountry) fillCountryCode(phoneCountry, values.countryCode);
    const after = Core.parseGuestDetailsSnapshot(checkoutSnapshot(), message.contract, message.selected, message.selectedRate);
    if (!after.recognized) throw new Error(`Guest-details state drifted after disclosure: ${after.reasons.join("; ")}`);
    const { continuationControl } = checkoutControls();
    if (!continuationControl) throw new Error("The recognized non-final continuation control disappeared.");
    await chrome.runtime.sendMessage({
      type: "WINDOW_BOOKING_GUEST_DETAILS_FILLED",
      payload: { runId: message.runId, evidence: after.evidence },
    });
    continuationControl.click();
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type) return;
    if (message.type === "WINDOW_BOOKING_STOP") {
      stoppedRuns.add(message.runId);
      sendResponse({ stopped: true });
      return;
    }
    const operation = message.type === "WINDOW_OBSERVE_SEARCH"
      ? observeSearch(message)
      : message.type === "WINDOW_OBSERVE_PROPERTY"
        ? observeProperty(message)
        : message.type === "WINDOW_PREPARE_RATE"
          ? prepareRate(message)
          : message.type === "WINDOW_ENTER_CHECKOUT"
            ? enterCheckout(message)
            : message.type === "WINDOW_OBSERVE_CHECKOUT"
              ? observeCheckout(message)
              : message.type === "WINDOW_FILL_GUEST_DETAILS"
                ? fillGuestDetails(message)
          : null;
    if (!operation) return;
    operation.catch((error) => {
      chrome.runtime.sendMessage({ type: "WINDOW_BOOKING_ERROR", payload: { runId: message.runId, message: error.message } });
    });
    sendResponse({ accepted: true });
  });

  chrome.runtime.sendMessage({ type: "WINDOW_BOOKING_PAGE_READY", payload: { url: location.href } });
})();
