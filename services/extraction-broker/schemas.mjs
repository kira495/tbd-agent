const string = (maximum = 1000) => ({ type: "STRING", maxLength: maximum });
const number = { type: "NUMBER" };
const boolean = { type: "BOOLEAN" };
const strings = { type: "ARRAY", items: string(500), maxItems: 50 };

export const verticalFactSchemas = Object.freeze({
  lodging: Object.freeze({
    search_results: { type: "OBJECT", properties: { name: string(300), sourceUrl: string(4096), area: string(300), stars: number, rating: number, totalPrice: number, eligible: boolean, rejectionReasons: strings } },
    property_rates: { type: "OBJECT", properties: { rateId: string(300), roomName: string(500), totalPrice: number, nightlyPrice: number, priceComplete: boolean, freeCancellation: boolean, paymentTiming: string(80), eligible: boolean, rejectionReasons: strings } },
    guest_details: { type: "OBJECT", properties: { propertyName: string(500), totalPrice: number, requiredFieldsPresent: boolean, exactTotalVisible: boolean, continuationControlPresent: boolean, reasons: strings } },
    final_review: { type: "OBJECT", properties: { propertyName: string(500), totalPrice: number, cancellationPolicyText: string(1500), finalControlPresent: boolean, recognized: boolean, reasons: strings } },
    reservation_result: { type: "OBJECT", properties: { providerReference: string(300), propertyName: string(500), totalPrice: number, recognized: boolean, reasons: strings } },
  }),
  scheduling: Object.freeze({
    slot_selection: { type: "OBJECT", properties: { startAt: string(100), timezone: string(100), durationMinutes: number, totalPrice: number, available: boolean, reasons: strings } },
    details_form: { type: "OBJECT", properties: { startAt: string(100), timezone: string(100), totalPrice: number, requiredFieldsPresent: boolean, submitControlPresent: boolean, reasons: strings } },
    confirmed: { type: "OBJECT", properties: { providerReference: string(300), startAt: string(100), timezone: string(100), recognized: boolean, reasons: strings } },
  }),
});

export function responseSchemaFor(vertical, state) {
  const facts = verticalFactSchemas[vertical]?.[state];
  if (!facts) throw new Error(`No extraction fact schema for ${vertical}/${state}.`);
  return {
    type: "OBJECT",
    required: ["state", "recognized", "facts"],
    properties: {
      state: { type: "STRING", enum: [state] },
      recognized: boolean,
      facts,
    },
  };
}
