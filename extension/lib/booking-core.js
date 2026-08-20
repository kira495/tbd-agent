(function installBookingCore(globalScope) {
  "use strict";

  const BOOKING_HOST = /(^|\.)booking\.com$/i;
  const AREA_FILTERS = {
    "shinjuku": "di=3054",
    "shinjuku area": "di=3054",
    "shinjuku ward": "di=316",
  };

  function cleanText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function parseMoneyValues(value) {
    const matches = String(value || "").matchAll(/(?:₹|\bINR\b|\bRs\.?)\s*([\d,]+(?:\.\d{1,2})?)/gi);
    return Array.from(matches, (match) => Number(match[1].replaceAll(",", ""))).filter(Number.isFinite);
  }

  function labeledCurrentPrice(value) {
    const match = String(value || "").match(/current price\s*(?:₹|\bINR\b|\bRs\.?)\s*([\d,]+(?:\.\d{1,2})?)/i);
    return match ? Number(match[1].replaceAll(",", "")) : 0;
  }

  function parseFirstNumber(value) {
    const match = String(value || "").match(/\d+(?:\.\d+)?/);
    return match ? Number(match[0]) : 0;
  }

  function bookingUrl(value) {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && BOOKING_HOST.test(url.hostname) ? url.href : null;
    } catch {
      return null;
    }
  }

  function validateContract(contract) {
    const errors = [];
    if (!contract || typeof contract !== "object") return ["contract is required"];
    if (contract.provider !== "booking.com") errors.push("provider must be booking.com");
    if (contract.capability !== "hotel.search_and_book.v1") errors.push("unsupported capability");
    if (!contract.ready || (contract.validationErrors || []).length) errors.push("contract is not ready");
    if (!cleanText(contract.destination)) errors.push("destination is required");
    if (!/^20\d{2}-\d{2}-\d{2}$/.test(contract.checkIn || "")) errors.push("valid check-in is required");
    if (!/^20\d{2}-\d{2}-\d{2}$/.test(contract.checkOut || "")) errors.push("valid check-out is required");
    if (!Number.isInteger(contract.nights) || contract.nights < 1 || contract.nights > 30) errors.push("nights must be between 1 and 30");
    if (!Number.isInteger(contract.adults) || contract.adults < 1 || contract.adults > 16) errors.push("adults must be between 1 and 16");
    if (!Number.isInteger(contract.rooms) || contract.rooms < 1 || contract.rooms > 3) errors.push("rooms must be between 1 and 3");
    if (contract.currency !== "INR") errors.push("this adapter currently requires INR");
    if (!Number.isFinite(contract.maxNightly) || contract.maxNightly <= 0) errors.push("nightly ceiling is required");
    if (!Number.isFinite(contract.maxTotal) || contract.maxTotal <= 0) errors.push("total ceiling is required");
    if (contract.requireFreeCancellation !== true) errors.push("free cancellation must be a typed hard constraint");
    if (contract.requirePayAtProperty !== true) errors.push("no prepayment / pay at property must be a typed hard constraint");
    if (contract.authority !== "complete_best_match") errors.push("unsupported authority");
    return errors;
  }

  function buildSearchUrl(contract, offset = 0) {
    const errors = validateContract(contract);
    if (errors.length) throw new Error(errors.join("; "));
    const url = new URL("https://www.booking.com/searchresults.html");
    url.searchParams.set("ss", cleanText(contract.destination));
    url.searchParams.set("checkin", contract.checkIn);
    url.searchParams.set("checkout", contract.checkOut);
    url.searchParams.set("group_adults", String(contract.adults));
    url.searchParams.set("no_rooms", String(contract.rooms));
    url.searchParams.set("group_children", "0");
    url.searchParams.set("selected_currency", "INR");
    if (offset > 0) url.searchParams.set("offset", String(offset));

    const filters = ["ht_id=204"];
    if (contract.requireFreeCancellation) filters.push("fc=2");
    if (contract.requireBreakfast) filters.push("mealplan=1");
    for (let stars = Math.max(1, contract.minStars || 1); stars <= 5; stars += 1) {
      filters.push(`class=${stars}`);
    }
    if (contract.minRating >= 9) filters.push("review_score=90");
    else if (contract.minRating >= 8) filters.push("review_score=80");
    const area = AREA_FILTERS[cleanText(contract.area).toLowerCase()];
    if (area) filters.push(area);
    url.searchParams.set("nflt", filters.join(";"));
    return url.href;
  }

  function parseSearchCardSnapshot(snapshot, contract) {
    const text = cleanText(snapshot.text);
    const baseValues = parseMoneyValues(snapshot.priceText);
    const basePrice = labeledCurrentPrice(snapshot.priceText) || baseValues.at(-1) || 0;
    const taxValues = parseMoneyValues(snapshot.taxText);
    const explicitAdditionalTax = /^\s*\+/.test(snapshot.taxText || "") ? (taxValues.at(-1) || 0) : 0;
    const taxesIncluded = /includes taxes and fees/i.test(snapshot.taxText || "");
    const priceComplete = basePrice > 0 && (taxesIncluded || explicitAdditionalTax > 0);
    const totalPrice = basePrice + explicitAdditionalTax;
    const starLabel = cleanText(snapshot.starLabel);
    const reviewText = cleanText(snapshot.reviewText);
    const reviewParts = reviewText.match(/\d+(?:\.\d+)?/g) || [];
    const rating = Number(reviewParts[0] || 0);
    const reviewCountMatch = reviewText.match(/([\d,]+)\s+reviews?/i) || text.match(/([\d,]+)\s+reviews?/i);
    const href = bookingUrl(snapshot.href);
    const id = href ? new URL(href).pathname.replace(/\W+/g, "-").replace(/^-|-$/g, "") : cleanText(snapshot.title).toLowerCase().replace(/\W+/g, "-");
    return evaluateCandidate(contract, {
      id,
      name: cleanText(snapshot.title),
      area: cleanText(snapshot.address),
      stars: parseFirstNumber(starLabel),
      rating,
      reviewCount: reviewCountMatch ? Number(reviewCountMatch[1].replaceAll(",", "")) : 0,
      nightlyPrice: contract.nights ? Math.ceil(totalPrice / contract.nights / contract.rooms) : 0,
      totalPrice,
      breakfastIncluded: /breakfast included/i.test(text),
      freeCancellation: /free cancellation/i.test(text),
      paymentTiming: /no prepayment|pay at (?:the )?property/i.test(text) ? "pay_at_property" : /before arrival|prepay/i.test(text) ? "before_arrival" : "unknown",
      room: cleanText(snapshot.roomText) || "Current offered room",
      score: 0,
      eligible: false,
      rejectionReasons: [],
      sourceUrl: href,
      priceComplete,
      observedPriceText: cleanText(`${snapshot.priceText || ""} ${snapshot.taxText || ""}`),
      memberPriceRequired: /sign in for this members-only price/i.test(text),
    });
  }

  function evaluateCandidate(contract, candidate) {
    const reasons = [];
    if (!candidate.sourceUrl) reasons.push("property URL is outside the permitted Booking.com origin");
    if (!candidate.name) reasons.push("property identity is missing");
    if (!candidate.priceComplete) reasons.push("all-in price is not proven");
    if (candidate.memberPriceRequired) reasons.push("displayed price requires an unverified sign-in entitlement");
    if (candidate.nightlyPrice > contract.maxNightly) reasons.push("nightly price exceeds the hard ceiling");
    if (candidate.totalPrice > contract.maxTotal) reasons.push("all-in total exceeds the hard ceiling");
    if (candidate.stars < contract.minStars) reasons.push("star class is below the minimum");
    if (candidate.rating < contract.minRating) reasons.push("guest rating is below the minimum");
    if (contract.requireBreakfast && !candidate.breakfastIncluded) reasons.push("breakfast is not included");
    if (contract.requireFreeCancellation && !candidate.freeCancellation) reasons.push("free cancellation is unavailable");
    if (contract.requirePayAtProperty && candidate.paymentTiming !== "pay_at_property") reasons.push("no-prepayment pay-at-property rate is not proven");
    if (contract.area && !candidate.area.toLowerCase().includes(contract.area.toLowerCase())) reasons.push("outside the requested area");
    const budgetRatio = contract.maxTotal ? candidate.totalPrice / contract.maxTotal : 1;
    const score = candidate.rating * 10 + candidate.stars * 2 + Math.log10(Math.max(1, candidate.reviewCount)) - budgetRatio * 12;
    return { ...candidate, eligible: reasons.length === 0, rejectionReasons: reasons, score: Math.round(score * 10) / 10 };
  }

  function rankCandidates(candidates) {
    return [...candidates].filter((candidate) => candidate.eligible).sort((left, right) =>
      right.score - left.score || left.totalPrice - right.totalPrice || right.reviewCount - left.reviewCount,
    );
  }

  function rankCandidatesForRevalidation(candidates) {
    return [...candidates].filter((candidate) =>
      !candidate.memberPriceRequired
      && candidate.sourceUrl
      && candidate.name
      && candidate.rejectionReasons.length > 0
      && candidate.rejectionReasons.every((reason) => [
        "all-in price is not proven",
        "no-prepayment pay-at-property rate is not proven",
      ].includes(reason)),
    ).sort((left, right) => right.score - left.score || right.reviewCount - left.reviewCount || left.name.localeCompare(right.name));
  }

  function parseRateSnapshot(snapshot, contract) {
    const optionValues = parseMoneyValues(snapshot.optionText);
    const basePrice = optionValues.at(-1) || 0;
    const policyText = String(snapshot.policyText || "");
    const taxMatch = policyText.match(/\+\s*(?:₹|INR|Rs\.?)\s*([\d,]+(?:\.\d{1,2})?)/i);
    const fixedTaxPerRoom = taxMatch ? Number(taxMatch[1].replaceAll(",", "")) : 0;
    const excludedLines = policyText.split(/\r?\n/).map(cleanText).filter((line) => /^excluded\s*:/i.test(line));
    let excludedPercent = 0;
    let exclusionsFullyParsed = excludedLines.length > 0;
    for (const line of excludedLines) {
      const body = line.replace(/^excluded\s*:\s*/i, "");
      const percentMatches = Array.from(body.matchAll(/(\d+(?:\.\d+)?)\s*%\s*(?:VAT|tax|service charge|fee)/gi));
      excludedPercent += percentMatches.reduce((sum, match) => sum + Number(match[1]), 0);
      const remainder = body
        .replace(/\d+(?:\.\d+)?\s*%\s*(?:VAT|tax|service charge|fee)/gi, "")
        .replace(/[,&+;\s]/g, "");
      if (!percentMatches.length || remainder) exclusionsFullyParsed = false;
    }
    const includedDisclosure = /(?:includes taxes and fees|^\s*included\s*:)/im.test(policyText);
    const percentageTax = exclusionsFullyParsed ? Math.ceil(basePrice * excludedPercent / 100) : 0;
    const priceComplete = basePrice > 0 && (includedDisclosure || fixedTaxPerRoom > 0 || exclusionsFullyParsed) && (!excludedLines.length || exclusionsFullyParsed);
    const totalPrice = basePrice + fixedTaxPerRoom * contract.rooms + percentageTax;
    const maxGuests = parseFirstNumber(String(snapshot.policyText || "").match(/Max\. people:\s*\d+/i)?.[0]);
    const reasons = [];
    if (!snapshot.rateId) reasons.push("rate identity is missing");
    if (!priceComplete) reasons.push("room all-in price is not proven");
    if (totalPrice > contract.maxTotal) reasons.push("room all-in total exceeds the hard ceiling");
    if (contract.nights && Math.ceil(totalPrice / contract.nights / contract.rooms) > contract.maxNightly) reasons.push("room nightly price exceeds the hard ceiling");
    if (maxGuests && maxGuests * contract.rooms < contract.adults) reasons.push("room occupancy is insufficient");
    if (contract.requireBreakfast && !/breakfast included/i.test(snapshot.policyText || "")) reasons.push("breakfast is not included in this rate");
    if (contract.requireFreeCancellation && !/free cancellation/i.test(snapshot.policyText || "")) reasons.push("free cancellation is unavailable for this rate");
    const paymentTiming = /no prepayment|pay at (?:the )?property/i.test(snapshot.policyText || "")
      ? "pay_at_property"
      : /before arrival|prepay/i.test(snapshot.policyText || "")
        ? "before_arrival"
        : "unknown";
    if (contract.requirePayAtProperty && paymentTiming !== "pay_at_property") reasons.push("rate requires advance payment or has unknown payment timing");
    return {
      rateId: cleanText(snapshot.rateId),
      roomName: cleanText(snapshot.roomName) || "Booking.com room",
      totalPrice,
      nightlyPrice: contract.nights ? Math.ceil(totalPrice / contract.nights / contract.rooms) : 0,
      maxGuests,
      breakfastIncluded: /breakfast included/i.test(snapshot.policyText || ""),
      freeCancellation: /free cancellation/i.test(snapshot.policyText || ""),
      paymentTiming,
      priceComplete,
      policyText: cleanText(policyText),
      eligible: reasons.length === 0,
      rejectionReasons: reasons,
    };
  }

  function rankRates(rates) {
    return [...rates].filter((rate) => rate.eligible).sort((left, right) =>
      left.totalPrice - right.totalPrice || Number(right.paymentTiming === "pay_at_property") - Number(left.paymentTiming === "pay_at_property"),
    );
  }

  function checkoutContext(snapshot, contract, selected, rate) {
    const reasons = [];
    let checkoutUrl = null;
    try {
      const parsed = new URL(snapshot.url || "");
      if (parsed.protocol === "https:" && BOOKING_HOST.test(parsed.hostname) && parsed.pathname === "/book.html") checkoutUrl = `${parsed.origin}${parsed.pathname}`;
    } catch { /* invalid URL */ }
    if (!checkoutUrl) reasons.push("guest checkout URL is outside the permitted Booking.com /book.html boundary");
    const bodyText = cleanText(snapshot.bodyText);
    const amounts = parseMoneyValues(bodyText);
    const exactTotalVisible = amounts.some((amount) => Math.round(amount) === Math.round(rate?.totalPrice || 0));
    if (!exactTotalVisible) reasons.push("the exact previously verified all-in total is not visible at guest checkout");
    if (rate?.totalPrice > contract.maxTotal) reasons.push("guest-checkout total exceeds the hard ceiling");
    const propertyIdentityVisible = !selected?.name || bodyText.toLowerCase().includes(cleanText(selected.name).toLowerCase());
    if (!propertyIdentityVisible) reasons.push("the selected property identity is not visible at guest checkout");
    const freeCancellationVisible = /free cancellation/i.test(bodyText);
    if (contract.requireFreeCancellation && !freeCancellationVisible) reasons.push("free-cancellation terms are not visible at guest checkout");
    const cancellationLiabilityVisible = /(?:cancel|cancellation).{0,160}(?:₹|INR|fee|charge|free)|(?:₹|INR).{0,160}(?:cancel|cancellation)/i.test(bodyText);
    if (!cancellationLiabilityVisible) reasons.push("cancellation liability or cutoff is not explicit");
    const payAtPropertyVisible = /no prepayment|pay at (?:the )?property|pay during your stay/i.test(bodyText);
    if (contract.requirePayAtProperty && !payAtPropertyVisible) reasons.push("pay-at-property / no-prepayment terms are not visible at guest checkout");

    return {
      reasons,
      checkoutUrl,
      bodyText,
      exactTotalVisible,
      propertyIdentityVisible,
      freeCancellationVisible,
      cancellationLiabilityVisible,
      payAtPropertyVisible,
    };
  }

  function parseGuestDetailsSnapshot(snapshot, contract, selected, rate) {
    const context = checkoutContext(snapshot, contract, selected, rate);
    const reasons = [...context.reasons];
    const structuralTitle = cleanText(`${snapshot.title || ""} ${snapshot.heading || ""}`);
    const titleRecognized = /your details|guest details|enter your details/i.test(structuralTitle);
    if (!titleRecognized) reasons.push("guest-details heading is not recognized");

    const requiredFields = ["givenName", "familyName", "email", "phone", "countryCode"];
    const missingFields = requiredFields.filter((field) => !snapshot.fields?.[field]);
    if (missingFields.length) reasons.push(`required guest fields are missing: ${missingFields.join(", ")}`);
    const continuationControlLabel = cleanText(snapshot.continuationControlLabel);
    const continuationControlRecognized = /next|final details|continue|review/i.test(continuationControlLabel)
      && !/complete booking|book now|confirm reservation|reserve now/i.test(continuationControlLabel);
    if (!continuationControlRecognized) reasons.push("the guest-details continuation control is not recognized");

    return {
      recognized: reasons.length === 0,
      state: "guest_details",
      url: context.checkoutUrl,
      exactTotalVisible: context.exactTotalVisible,
      requiredFieldsPresent: missingFields.length === 0,
      continuationControlLabel,
      reasons,
      evidence: {
        providerPath: context.checkoutUrl,
        state: "guest_details",
        titleRecognized,
        fieldsPresent: requiredFields.filter((field) => Boolean(snapshot.fields?.[field])),
        requiredFieldsPresent: missingFields.length === 0,
        exactTotalVisible: context.exactTotalVisible,
        propertyIdentityVisible: context.propertyIdentityVisible,
        freeCancellationVisible: context.freeCancellationVisible,
        cancellationLiabilityVisible: context.cancellationLiabilityVisible,
        payAtPropertyVisible: context.payAtPropertyVisible,
        continuationControlPresent: continuationControlRecognized,
        finalControlPresent: false,
        reasons,
      },
    };
  }

  function parseFinalReviewSnapshot(snapshot, contract, selected, rate) {
    const context = checkoutContext(snapshot, contract, selected, rate);
    const reasons = [...context.reasons];
    const structuralTitle = cleanText(`${snapshot.title || ""} ${snapshot.heading || ""}`);
    const titleRecognized = /final details|review|complete (?:your )?booking|your booking/i.test(structuralTitle);
    if (!titleRecognized) reasons.push("final-review heading is not recognized");
    const finalControlLabel = cleanText(snapshot.finalControlLabel);
    const finalControlRecognized = /complete booking|book now|confirm (?:booking|reservation)|reserve now/i.test(finalControlLabel);
    if (!finalControlRecognized) reasons.push("the final reservation control is not recognized");
    return {
      recognized: reasons.length === 0,
      state: "final_review",
      url: context.checkoutUrl,
      exactTotalVisible: context.exactTotalVisible,
      requiredFieldsPresent: true,
      finalControlLabel,
      reasons,
      evidence: {
        providerPath: context.checkoutUrl,
        state: "final_review",
        titleRecognized,
        fieldsPresent: [],
        requiredFieldsPresent: true,
        exactTotalVisible: context.exactTotalVisible,
        propertyIdentityVisible: context.propertyIdentityVisible,
        freeCancellationVisible: context.freeCancellationVisible,
        cancellationLiabilityVisible: context.cancellationLiabilityVisible,
        payAtPropertyVisible: context.payAtPropertyVisible,
        continuationControlPresent: false,
        finalControlPresent: finalControlRecognized,
        reasons,
      },
    };
  }

  function parseCheckoutSnapshot(snapshot, contract, selected, rate) {
    return snapshot.stateHint === "final_review" || (!snapshot.continuationControlLabel && snapshot.finalControlLabel)
      ? parseFinalReviewSnapshot(snapshot, contract, selected, rate)
      : parseGuestDetailsSnapshot(snapshot, contract, selected, rate);
  }

  globalScope.WindowBookingCore = Object.freeze({
    bookingUrl,
    buildSearchUrl,
    cleanText,
    evaluateCandidate,
    parseMoneyValues,
    parseCheckoutSnapshot,
    parseFinalReviewSnapshot,
    parseGuestDetailsSnapshot,
    parseRateSnapshot,
    parseSearchCardSnapshot,
    rankCandidates,
    rankCandidatesForRevalidation,
    rankRates,
    validateContract,
  });
})(typeof self === "undefined" ? globalThis : self);
