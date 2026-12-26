(function installLodgingCore(globalScope) {
  "use strict";

  function cleanText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function snapshotData(snapshot, expectedKind) {
    if (!snapshot || typeof snapshot !== "object") return {};
    if (snapshot.schemaVersion !== "1.0" || !snapshot.payload) return snapshot;
    if (snapshot.kind !== expectedKind) throw new Error(`Expected ${expectedKind} snapshot, received ${snapshot.kind}.`);
    return { url: snapshot.url, title: snapshot.title, heading: snapshot.heading, stateHint: snapshot.stateHint, ...snapshot.payload };
  }

  function create(options = {}) {
    const PROVIDER = cleanText(options.provider);
    const CAPABILITY = cleanText(options.capability);
    const CURRENCIES = Object.freeze(Array.from(options.currencies || []));
    const ALLOWED_ORIGINS = Object.freeze(Array.from(options.allowedOrigins || []));
    const CHECKOUT_PATH = cleanText(options.checkoutPath || "/book.html");
    const PATTERNS = Object.freeze({
      guestTitle: options.patterns?.guestTitle || "your details|guest details|enter your details",
      finalTitle: options.patterns?.finalTitle || "final details|review|complete (?:your )?reservation|your reservation",
      continuationControl: options.patterns?.continuationControl || "next|final details|continue|review",
      finalControl: options.patterns?.finalControl || "complete reservation|book now|confirm (?:booking|reservation)|reserve now",
      confirmationText: options.patterns?.confirmationText || "booking (?:is )?confirmed|reservation (?:is )?confirmed|confirmation",
    });
    const REQUIRED_FIELDS = Object.freeze(Array.from(options.requiredFields || ["givenName", "familyName", "email", "phone", "countryCode"]));
    if (!PROVIDER || !CAPABILITY || !CURRENCIES.length || !ALLOWED_ORIGINS.length) throw new Error("A lodging capability scope is required.");

    function pattern(name) {
      return new RegExp(PATTERNS[name], "i");
    }

    function originAllowed(value) {
      try {
        const url = new URL(value);
        if (url.protocol !== "https:") return false;
        return ALLOWED_ORIGINS.some((allowed) => {
          const hostname = String(allowed).slice("https://".length);
          if (hostname.startsWith("*.")) {
            const suffix = hostname.slice(2);
            return url.hostname === suffix || url.hostname.endsWith(`.${suffix}`);
          }
          return url.hostname === hostname;
        });
      } catch {
        return false;
      }
    }

    function scopedUrl(value) {
      try {
        const url = new URL(value);
        return originAllowed(url.href) ? url.href : null;
      } catch {
        return null;
      }
    }

    function moneyPattern(currency) {
      return currency === "USD" ? "(?:US\\$|\\bUSD\\b|\\$)" : currency === "INR" ? "(?:₹|\\bINR\\b|\\bRs\\.?)" : `(?:\\b${currency}\\b)`;
    }

    function parseMoneyValues(value, currency = CURRENCIES[0]) {
      const matches = String(value || "").matchAll(new RegExp(`${moneyPattern(currency)}\\s*([\\d,]+(?:\\.\\d{1,2})?)`, "gi"));
      return Array.from(matches, (match) => Number(match[1].replaceAll(",", ""))).filter(Number.isFinite);
    }

    function labeledCurrentPrice(value, currency) {
      const match = String(value || "").match(new RegExp(`current price\\s*${moneyPattern(currency)}\\s*([\\d,]+(?:\\.\\d{1,2})?)`, "i"));
      return match ? Number(match[1].replaceAll(",", "")) : 0;
    }

    function parseFirstNumber(value) {
      const match = String(value || "").match(/\d+(?:\.\d+)?/);
      return match ? Number(match[0]) : 0;
    }

    function validateContract(contract) {
      const errors = [];
      if (!contract || typeof contract !== "object") return ["contract is required"];
      if (contract.provider !== PROVIDER) errors.push("provider does not match the lodging capability");
      if (contract.capability !== CAPABILITY) errors.push("unsupported lodging capability");
      if (!contract.ready || (contract.validationErrors || []).length) errors.push("contract is not ready");
      if (!cleanText(contract.destination)) errors.push("destination is required");
      if (!/^20\d{2}-\d{2}-\d{2}$/.test(contract.checkIn || "")) errors.push("valid check-in is required");
      if (!/^20\d{2}-\d{2}-\d{2}$/.test(contract.checkOut || "")) errors.push("valid check-out is required");
      if (!Number.isInteger(contract.nights) || contract.nights < 1 || contract.nights > Number(options.maxNights || 30)) errors.push("nights exceed the capability limit");
      if (!Number.isInteger(contract.adults) || contract.adults < 1 || contract.adults > 16) errors.push("adults must be between 1 and 16");
      if (!Number.isInteger(contract.rooms) || contract.rooms < 1 || contract.rooms > Number(options.maxRooms || 3)) errors.push("rooms exceed the capability limit");
      if (!CURRENCIES.includes(contract.currency)) errors.push("currency is outside the capability set");
      if (!Number.isFinite(contract.maxNightly) || contract.maxNightly <= 0) errors.push("nightly ceiling is required");
      if (!Number.isFinite(contract.maxTotal) || contract.maxTotal <= 0) errors.push("total ceiling is required");
      if (contract.requireFreeCancellation !== true) errors.push("free cancellation must be a typed hard constraint");
      if (contract.requirePayAtProperty !== true) errors.push("no prepayment / pay at property must be a typed hard constraint");
      if (contract.authority !== "complete_best_match") errors.push("unsupported authority");
      return errors;
    }

    function evaluateCandidate(contract, candidate) {
      const reasons = [];
      if (!candidate.sourceUrl) reasons.push("property URL is outside the permitted provider origin");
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

    function parseSearchCardSnapshot(snapshot, contract) {
      snapshot = snapshotData(snapshot, "search");
      const text = cleanText(snapshot.text);
      const baseValues = parseMoneyValues(snapshot.priceText, contract.currency);
      const basePrice = labeledCurrentPrice(snapshot.priceText, contract.currency) || baseValues.at(-1) || 0;
      const taxValues = parseMoneyValues(snapshot.taxText, contract.currency);
      const explicitAdditionalTax = /^\s*\+/.test(snapshot.taxText || "") ? (taxValues.at(-1) || 0) : 0;
      const priceComplete = basePrice > 0 && (/includes taxes and fees/i.test(snapshot.taxText || "") || explicitAdditionalTax > 0);
      const totalPrice = basePrice + explicitAdditionalTax;
      const reviewText = cleanText(snapshot.reviewText);
      const reviewParts = reviewText.match(/\d+(?:\.\d+)?/g) || [];
      const reviewCountMatch = reviewText.match(/([\d,]+)\s+reviews?/i) || text.match(/([\d,]+)\s+reviews?/i);
      const href = scopedUrl(snapshot.href);
      const id = href ? new URL(href).pathname.replace(/\W+/g, "-").replace(/^-|-$/g, "") : cleanText(snapshot.title).toLowerCase().replace(/\W+/g, "-");
      return evaluateCandidate(contract, {
        id,
        name: cleanText(snapshot.title),
        area: cleanText(snapshot.address),
        stars: parseFirstNumber(cleanText(snapshot.starLabel)),
        rating: Number(reviewParts[0] || 0),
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

    function rankCandidates(candidates) {
      return [...candidates].filter((candidate) => candidate.eligible).sort((left, right) => right.score - left.score || left.totalPrice - right.totalPrice || right.reviewCount - left.reviewCount);
    }

    function rankCandidatesForRevalidation(candidates) {
      return [...candidates].filter((candidate) => !candidate.memberPriceRequired && candidate.sourceUrl && candidate.name && candidate.rejectionReasons.length > 0
        && candidate.rejectionReasons.every((reason) => ["all-in price is not proven", "no-prepayment pay-at-property rate is not proven"].includes(reason)))
        .sort((left, right) => right.score - left.score || right.reviewCount - left.reviewCount || left.name.localeCompare(right.name));
    }

    function parseRateSnapshot(snapshot, contract) {
      snapshot = snapshotData(snapshot, "property");
      const optionValues = parseMoneyValues(snapshot.optionText, contract.currency);
      const basePrice = optionValues.at(-1) || 0;
      const policyText = String(snapshot.policyText || "");
      const taxMatch = policyText.match(new RegExp(`\\+\\s*${moneyPattern(contract.currency)}\\s*([\\d,]+(?:\\.\\d{1,2})?)`, "i"));
      const fixedTaxPerRoom = taxMatch ? Number(taxMatch[1].replaceAll(",", "")) : 0;
      const excludedLines = policyText.split(/\r?\n/).map(cleanText).filter((line) => /^excluded\s*:/i.test(line));
      let excludedPercent = 0;
      let exclusionsFullyParsed = excludedLines.length > 0;
      for (const line of excludedLines) {
        const body = line.replace(/^excluded\s*:\s*/i, "");
        const percentMatches = Array.from(body.matchAll(/(\d+(?:\.\d+)?)\s*%\s*(?:VAT|tax|service charge|fee)/gi));
        excludedPercent += percentMatches.reduce((sum, match) => sum + Number(match[1]), 0);
        const remainder = body.replace(/\d+(?:\.\d+)?\s*%\s*(?:VAT|tax|service charge|fee)/gi, "").replace(/[,&+;\s]/g, "");
        if (!percentMatches.length || remainder) exclusionsFullyParsed = false;
      }
      const includedDisclosure = /(?:includes taxes and fees|^\s*included\s*:)/im.test(policyText);
      const percentageTax = exclusionsFullyParsed ? Math.ceil(basePrice * excludedPercent / 100) : 0;
      const priceComplete = basePrice > 0 && (includedDisclosure || fixedTaxPerRoom > 0 || exclusionsFullyParsed) && (!excludedLines.length || exclusionsFullyParsed);
      const totalPrice = basePrice + fixedTaxPerRoom * contract.rooms + percentageTax;
      const maxGuests = parseFirstNumber(policyText.match(/Max\. people:\s*\d+/i)?.[0]);
      const reasons = [];
      if (!snapshot.rateId) reasons.push("rate identity is missing");
      if (!priceComplete) reasons.push("room all-in price is not proven");
      if (totalPrice > contract.maxTotal) reasons.push("room all-in total exceeds the hard ceiling");
      if (contract.nights && Math.ceil(totalPrice / contract.nights / contract.rooms) > contract.maxNightly) reasons.push("room nightly price exceeds the hard ceiling");
      if (maxGuests && maxGuests * contract.rooms < contract.adults) reasons.push("room occupancy is insufficient");
      if (contract.requireBreakfast && !/breakfast included/i.test(policyText)) reasons.push("breakfast is not included in this rate");
      if (contract.requireFreeCancellation && !/free cancellation/i.test(policyText)) reasons.push("free cancellation is unavailable for this rate");
      const paymentTiming = /no prepayment|pay at (?:the )?property/i.test(policyText) ? "pay_at_property" : /before arrival|prepay/i.test(policyText) ? "before_arrival" : "unknown";
      if (contract.requirePayAtProperty && paymentTiming !== "pay_at_property") reasons.push("rate requires advance payment or has unknown payment timing");
      return {
        rateId: cleanText(snapshot.rateId), roomName: cleanText(snapshot.roomName) || "Current room", totalPrice,
        nightlyPrice: contract.nights ? Math.ceil(totalPrice / contract.nights / contract.rooms) : 0, maxGuests,
        breakfastIncluded: /breakfast included/i.test(policyText), freeCancellation: /free cancellation/i.test(policyText), paymentTiming,
        priceComplete, policyText: cleanText(policyText), eligible: reasons.length === 0, rejectionReasons: reasons,
      };
    }

    function rankRates(rates) {
      return [...rates].filter((rate) => rate.eligible).sort((left, right) => left.totalPrice - right.totalPrice || Number(right.paymentTiming === "pay_at_property") - Number(left.paymentTiming === "pay_at_property"));
    }

    function checkoutContext(snapshot, contract, selected, rate) {
      const reasons = [];
      let checkoutUrl = null;
      try {
        const parsed = new URL(snapshot.url || "");
        if (originAllowed(parsed.href) && parsed.pathname === CHECKOUT_PATH) checkoutUrl = `${parsed.origin}${parsed.pathname}`;
      } catch { /* invalid URL */ }
      if (!checkoutUrl) reasons.push("guest checkout URL is outside the permitted provider boundary");
      const bodyText = cleanText(snapshot.bodyText);
      const amounts = parseMoneyValues(bodyText, contract.currency);
      const exactTotalVisible = amounts.some((amount) => Math.round(amount) === Math.round(rate?.totalPrice || 0));
      if (!exactTotalVisible) reasons.push("the exact previously verified all-in total is not visible at guest checkout");
      if (rate?.totalPrice > contract.maxTotal) reasons.push("guest-checkout total exceeds the hard ceiling");
      const propertyIdentityVisible = !selected?.name || bodyText.toLowerCase().includes(cleanText(selected.name).toLowerCase());
      if (!propertyIdentityVisible) reasons.push("the selected property identity is not visible at guest checkout");
      const freeCancellationVisible = /free cancellation/i.test(bodyText);
      if (contract.requireFreeCancellation && !freeCancellationVisible) reasons.push("free-cancellation terms are not visible at guest checkout");
      const cancellationLiabilityVisible = /(?:cancel|cancellation).{0,160}(?:fee|charge|free)/i.test(bodyText) || (/(?:cancel|cancellation)/i.test(bodyText) && amounts.length > 0);
      if (!cancellationLiabilityVisible) reasons.push("cancellation liability or cutoff is not explicit");
      const payAtPropertyVisible = /no prepayment|pay at (?:the )?property|pay during your stay/i.test(bodyText);
      if (contract.requirePayAtProperty && !payAtPropertyVisible) reasons.push("pay-at-property / no-prepayment terms are not visible at guest checkout");
      const cancellationFragments = String(snapshot.bodyText || "").split(/\n|(?<=[.!?])\s+/).map(cleanText)
        .filter((line) => /free cancellation|cancel after|cancellation (?:fee|charge|cost)/i.test(line)).slice(0, 4);
      const cancellationPolicyText = cleanText(cancellationFragments.join(" ")).slice(0, 600);
      const cutoffMatch = cancellationPolicyText.match(/free cancellation (?:until|before) ([^.;]{3,160})/i);
      const cancellationCutoff = cleanText(cutoffMatch?.[1] || cancellationPolicyText);
      const cancellationAmounts = parseMoneyValues(cancellationPolicyText, contract.currency);
      const maximumCancellationLiability = Math.max(Number(rate?.totalPrice || 0), ...cancellationAmounts, 0);
      return { reasons, checkoutUrl, bodyText, exactTotalVisible, propertyIdentityVisible, freeCancellationVisible, cancellationLiabilityVisible, payAtPropertyVisible, cancellationPolicyText, cancellationCutoff, maximumCancellationLiability };
    }

    function parseGuestDetailsSnapshot(snapshot, contract, selected, rate) {
      snapshot = snapshotData(snapshot, "checkout");
      const context = checkoutContext(snapshot, contract, selected, rate);
      const reasons = [...context.reasons];
      const titleRecognized = pattern("guestTitle").test(cleanText(`${snapshot.title || ""} ${snapshot.heading || ""}`));
      if (!titleRecognized) reasons.push("guest-details heading is not recognized");
      const missingFields = REQUIRED_FIELDS.filter((field) => !snapshot.fields?.[field]);
      if (missingFields.length) reasons.push(`required guest fields are missing: ${missingFields.join(", ")}`);
      const continuationControlLabel = cleanText(snapshot.continuationControlLabel);
      const continuationControlRecognized = pattern("continuationControl").test(continuationControlLabel) && !pattern("finalControl").test(continuationControlLabel);
      if (!continuationControlRecognized) reasons.push("the guest-details continuation control is not recognized");
      return {
        recognized: reasons.length === 0, state: "guest_details", url: context.checkoutUrl, exactTotalVisible: context.exactTotalVisible,
        requiredFieldsPresent: missingFields.length === 0, continuationControlLabel, cancellationPolicyText: context.cancellationPolicyText,
        cancellationCutoff: context.cancellationCutoff, maximumCancellationLiability: context.maximumCancellationLiability, reasons,
        evidence: {
          providerPath: context.checkoutUrl, state: "guest_details", titleRecognized,
          fieldsPresent: REQUIRED_FIELDS.filter((field) => Boolean(snapshot.fields?.[field])), requiredFieldsPresent: missingFields.length === 0,
          exactTotalVisible: context.exactTotalVisible, propertyIdentityVisible: context.propertyIdentityVisible,
          freeCancellationVisible: context.freeCancellationVisible, cancellationLiabilityVisible: context.cancellationLiabilityVisible,
          payAtPropertyVisible: context.payAtPropertyVisible, continuationControlPresent: continuationControlRecognized, finalControlPresent: false, reasons,
        },
      };
    }

    function parseFinalReviewSnapshot(snapshot, contract, selected, rate) {
      snapshot = snapshotData(snapshot, "checkout");
      const context = checkoutContext(snapshot, contract, selected, rate);
      const reasons = [...context.reasons];
      const titleRecognized = pattern("finalTitle").test(cleanText(`${snapshot.title || ""} ${snapshot.heading || ""}`));
      if (!titleRecognized) reasons.push("final-review heading is not recognized");
      const finalControlLabel = cleanText(snapshot.finalControlLabel);
      const finalControlRecognized = pattern("finalControl").test(finalControlLabel);
      if (!finalControlRecognized) reasons.push("the final reservation control is not recognized");
      return {
        recognized: reasons.length === 0, state: "final_review", url: context.checkoutUrl, exactTotalVisible: context.exactTotalVisible,
        requiredFieldsPresent: true, finalControlLabel, cancellationPolicyText: context.cancellationPolicyText,
        cancellationCutoff: context.cancellationCutoff, maximumCancellationLiability: context.maximumCancellationLiability, reasons,
        evidence: {
          providerPath: context.checkoutUrl, state: "final_review", titleRecognized, fieldsPresent: [], requiredFieldsPresent: true,
          exactTotalVisible: context.exactTotalVisible, propertyIdentityVisible: context.propertyIdentityVisible,
          freeCancellationVisible: context.freeCancellationVisible, cancellationLiabilityVisible: context.cancellationLiabilityVisible,
          payAtPropertyVisible: context.payAtPropertyVisible, continuationControlPresent: false, finalControlPresent: finalControlRecognized, reasons,
        },
      };
    }

    function parseCheckoutSnapshot(snapshot, contract, selected, rate) {
      const current = snapshotData(snapshot, "checkout");
      return current.stateHint === "final_review" || (!current.continuationControlLabel && current.finalControlLabel)
        ? parseFinalReviewSnapshot(current, contract, selected, rate)
        : parseGuestDetailsSnapshot(current, contract, selected, rate);
    }

    function parseReservationResultSnapshot(snapshot, contract, selected, rate) {
      snapshot = snapshotData(snapshot, "reservation_result");
      const reasons = [];
      let providerPath = null;
      try {
        const parsed = new URL(snapshot.url || "");
        if (originAllowed(parsed.href)) providerPath = `${parsed.origin}${parsed.pathname}`;
      } catch { /* invalid URL */ }
      if (!providerPath) reasons.push("reservation result is outside the permitted provider origin");
      const text = cleanText(`${snapshot.title || ""} ${snapshot.heading || ""} ${snapshot.bodyText || ""}`);
      if (!pattern("confirmationText").test(text)) reasons.push("provider confirmation state is not recognized");
      const providerReference = cleanText(snapshot.providerReference);
      if (!/^[A-Z0-9-]{6,32}$/i.test(providerReference)) reasons.push("provider confirmation reference is missing or malformed");
      if (selected?.name && !text.toLowerCase().includes(cleanText(selected.name).toLowerCase())) reasons.push("confirmed property does not match the selected property");
      const exactTotalVisible = parseMoneyValues(text, contract.currency).some((amount) => Math.round(amount) === Math.round(rate?.totalPrice || 0));
      if (!exactTotalVisible) reasons.push("confirmed all-in amount does not match the authorized total");
      if (rate?.totalPrice > contract.maxTotal) reasons.push("confirmed amount exceeds the intent ceiling");
      return { recognized: reasons.length === 0, providerPath, providerReference: reasons.length ? null : providerReference, exactTotalVisible, propertyIdentityVisible: !selected?.name || text.toLowerCase().includes(cleanText(selected.name).toLowerCase()), reasons };
    }

    return Object.freeze({
      CAPABILITY, CURRENCIES, PROVIDER, cleanText, evaluateCandidate, originAllowed, parseCheckoutSnapshot,
      parseFinalReviewSnapshot, parseGuestDetailsSnapshot, parseMoneyValues, parseRateSnapshot,
      parseReservationResultSnapshot, parseSearchCardSnapshot, rankCandidates, rankCandidatesForRevalidation,
      rankRates, validateContract,
    });
  }

  globalScope.WindowLodgingCore = Object.freeze({ create });
})(typeof self === "undefined" ? globalThis : self);
