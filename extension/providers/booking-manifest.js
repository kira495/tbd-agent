(function installBookingManifest(globalScope) {
  "use strict";

  globalScope.WindowBookingCapabilityManifest = Object.freeze({
    provider: "booking.com",
    capability: "hotel.search_and_book.v1",
    adapterVersion: "1.1.0",
    allowedOrigins: ["https://booking.com", "https://*.booking.com"],
    limits: { maxSearchPages: 3, maxRooms: 3, maxNights: 30 },
    hardConstraints: { freeCancellation: true, paymentTiming: "pay_at_property", prepaymentAllowed: false },
    actions: [
      { id: "hotel.search.observe.v1", effectClass: "observation", boundary: "read_only", enabled: true, requiresConfirmation: false },
      { id: "hotel.rate.select.v1", effectClass: "reversible_preparation", boundary: "prepare_only", enabled: true, requiresConfirmation: false },
      { id: "guest_checkout.enter.v1", effectClass: "possible_inventory_hold", boundary: "checkout_navigation_only", enabled: true, requiresConfirmation: true },
      { id: "guest_profile.disclose.v1", effectClass: "personal_data_disclosure", boundary: "guest_fields_only", enabled: true, requiresConfirmation: true, placeholderOnly: true },
      { id: "payment.instrument.resolve.v1", effectClass: "payment_instrument", boundary: "architecture_fixture_only", enabled: false, requiresConfirmation: true },
      { id: "hotel.reservation.submit.v1", effectClass: "contractual_commitment", boundary: "single_final_submit", enabled: false, requiresConfirmation: true },
      { id: "hotel.reservation.reconcile.v1", effectClass: "reconciliation_observation", boundary: "exact_effect_lookup", enabled: false, requiresConfirmation: false },
      { id: "hotel.reservation.service.observe.v1", effectClass: "servicing_observation", boundary: "exact_reservation_status", enabled: false, requiresConfirmation: false },
    ],
    proof: {
      preparation: ["property_url", "rate_id", "exact_all_in_amount", "selected_room_quantity"],
      success: ["reservation_reference", "exact_property", "exact_dates", "exact_all_in_amount"],
    },
  });
})(typeof self === "undefined" ? globalThis : self);
