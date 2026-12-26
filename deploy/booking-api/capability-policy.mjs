import "../../extension/lib/site-pack-core.js";
import "../../extension/packs/booking.js";

const capability = globalThis.WindowBookingCapabilityManifest;

function requiredAction(effectClass) {
  const actions = capability.actions.filter((action) => action.effectClass === effectClass);
  if (actions.length !== 1 || actions[0].enabled !== true || actions[0].requiresConfirmation !== true) {
    throw new Error(`The Booking manifest requires exactly one enabled confirmed ${effectClass} action.`);
  }
  return Object.freeze({ id: actions[0].id, boundary: actions[0].boundary });
}

export const bookingContractPolicy = Object.freeze({
  provider: capability.provider,
  capability: capability.capability,
  currencies: Object.freeze([...capability.limits.currencies]),
  promotionLevel: capability.promotionLevel,
  maxRooms: capability.limits.maxRooms,
  maxNights: capability.limits.maxNights,
});

export const bookingExecutionPolicy = Object.freeze({
  provider: capability.provider,
  capability: capability.capability,
  adapterVersion: capability.adapterVersion,
  promotionLevel: capability.promotionLevel,
  replayAttestations: Object.freeze([...(capability.replayAttestations || [])]),
  origin: capability.disclosure.origin,
  purpose: capability.disclosure.purpose,
  fields: Object.freeze([...capability.disclosure.fields]),
  checkoutAction: requiredAction("possible_inventory_hold"),
  disclosureAction: requiredAction("personal_data_disclosure"),
  reservationAction: requiredAction("contractual_commitment"),
});
