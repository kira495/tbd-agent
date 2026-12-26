(function installSchedulingCore(globalScope) {
  "use strict";

  function create(configuration = {}) {
    const allowedOrigins = Array.from(configuration.allowedOrigins || []);
    const currency = String(configuration.currency || "INR");

    function originAllowed(value) {
      try {
        const url = new URL(value);
        return url.protocol === "https:" && allowedOrigins.some((pattern) => {
          const host = String(pattern).slice("https://".length);
          const suffix = host.startsWith("*.") ? host.slice(2) : null;
          return suffix ? url.hostname === suffix || url.hostname.endsWith(`.${suffix}`) : url.hostname === host;
        });
      } catch { return false; }
    }

    function validateContract(contract) {
      const errors = [];
      if (contract?.kind !== "appointment") errors.push("Scheduling requires an appointment contract.");
      if (!contract?.requestedStart || !Number.isFinite(Date.parse(contract.requestedStart))) errors.push("An exact appointment start is required.");
      if (!Number.isInteger(contract?.durationMinutes) || contract.durationMinutes < 5 || contract.durationMinutes > 480) errors.push("Appointment duration is invalid.");
      if (!contract?.timezone) errors.push("An exact timezone is required.");
      if (contract?.currency !== currency || contract?.maxTotal !== 0) errors.push("This scheduling capability requires an exactly free appointment.");
      if (!contract?.eventUrl || !originAllowed(contract.eventUrl)) errors.push("An exact in-scope appointment event URL is required.");
      return errors;
    }

    function evaluateSlot(contract, slot) {
      const reasons = validateContract(contract);
      if (slot.startAt !== contract.requestedStart) reasons.push("slot time differs from the contract");
      if (slot.timezone !== contract.timezone) reasons.push("slot timezone differs from the contract");
      if (slot.durationMinutes !== contract.durationMinutes) reasons.push("slot duration differs from the contract");
      if (Number(slot.totalPrice) !== 0) reasons.push("free price proof is absent");
      return { ...slot, eligible: reasons.length === 0, rejectionReasons: reasons, score: reasons.length ? 0 : 100 };
    }

    function parseEventSnapshot(snapshot) {
      const payload = snapshot?.payload || snapshot || {};
      return { eventName: String(payload.eventName || "").trim(), durationMinutes: Number(payload.durationMinutes || 0), recognized: Boolean(payload.eventName && payload.durationMinutes), reasons: payload.eventName && payload.durationMinutes ? [] : ["event identity or duration is missing"] };
    }

    function parseSlotSnapshot(snapshot, contract) {
      const payload = snapshot?.payload || snapshot || {};
      return evaluateSlot(contract, { slotId: String(payload.slotId || ""), startAt: String(payload.startAt || ""), timezone: String(payload.timezone || ""), durationMinutes: Number(payload.durationMinutes || 0), totalPrice: Number(payload.totalPrice || 0) });
    }

    function parseDetailsSnapshot(snapshot, contract) {
      const payload = snapshot?.payload || snapshot || {};
      const fields = payload.fields || {};
      const requiredFieldsPresent = fields.name === true && fields.email === true;
      const exactSlotVisible = String(payload.startAt || "") === contract.requestedStart && String(payload.timezone || "") === contract.timezone;
      const freeVisible = Number(payload.totalPrice) === 0;
      const recognized = requiredFieldsPresent && exactSlotVisible && freeVisible && Boolean(payload.submitControlLabel);
      return { recognized, state: "details_form", requiredFieldsPresent, exactSlotVisible, freeVisible, submitControlLabel: String(payload.submitControlLabel || ""), reasons: recognized ? [] : ["details form identity, timezone, free price, fields, or submit control is unproven"] };
    }

    function parseConfirmationSnapshot(snapshot, contract) {
      const payload = snapshot?.payload || snapshot || {};
      const recognized = Boolean(payload.providerReference) && String(payload.startAt || "") === contract.requestedStart && String(payload.timezone || "") === contract.timezone;
      return { recognized, state: "confirmed", providerReference: String(payload.providerReference || ""), startAt: String(payload.startAt || ""), timezone: String(payload.timezone || ""), reasons: recognized ? [] : ["confirmation reference or exact slot proof is missing"] };
    }

    return Object.freeze({ evaluateSlot, originAllowed, parseConfirmationSnapshot, parseDetailsSnapshot, parseEventSnapshot, parseSlotSnapshot, validateContract });
  }

  globalScope.WindowSchedulingCore = Object.freeze({ create });
})(typeof self === "undefined" ? globalThis : self);
