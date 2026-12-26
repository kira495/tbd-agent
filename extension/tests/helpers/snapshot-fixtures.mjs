import "../../lib/page-snapshot-core.js";

const Core = globalThis.WindowPageSnapshotCore;
const DEFAULT_CAPTURED_AT = "2026-08-22T00:00:00.000Z";

export function makeSnapshot(kind, payload, metadata = {}) {
  return Core.makeSnapshot(kind, payload, {
    capturedAt: DEFAULT_CAPTURED_AT,
    url: "https://www.booking.com/",
    title: "Booking.com fixture",
    heading: "Fixture heading",
    stateHint: null,
    ...metadata,
  });
}

export function searchSnapshot(payload, metadata = {}) {
  return makeSnapshot("search", payload, { stateHint: "search_results", ...metadata });
}

export function propertySnapshot(payload, metadata = {}) {
  return makeSnapshot("property", payload, { stateHint: "property_rates", ...metadata });
}

export function checkoutSnapshot(payload, metadata = {}) {
  return makeSnapshot("checkout", payload, metadata);
}

export function reservationResultSnapshot(payload, metadata = {}) {
  return makeSnapshot("reservation_result", payload, { stateHint: "reservation_result", ...metadata });
}

