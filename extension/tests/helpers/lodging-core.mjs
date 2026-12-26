import { readFile } from "node:fs/promises";
import vm from "node:vm";

export const bookingPack = JSON.parse(await readFile(new URL("../../../packs/booking.com/hotel.search_and_book.v1/pack.json", import.meta.url), "utf8"));

export async function loadBookingLodgingCore(context) {
  for (const file of ["site-pack-core.js", "verticals/lodging-core.js"]) {
    vm.runInContext(await readFile(new URL(`../../lib/${file}`, import.meta.url), "utf8"), context, { filename: file });
  }
  const core = context.WindowLodgingCore.create({
    provider: bookingPack.provider,
    capability: bookingPack.capability,
    currencies: bookingPack.limits.currencies,
    allowedOrigins: bookingPack.scope.allowed_origins,
    maxRooms: bookingPack.limits.max_rooms,
    maxNights: bookingPack.limits.max_nights,
    checkoutPath: "/book.html",
    requiredFields: bookingPack.disclosure.fields,
    patterns: {
      guestTitle: bookingPack.pattern_library.guest_title,
      finalTitle: bookingPack.pattern_library.final_title,
      continuationControl: bookingPack.pattern_library.continue_control,
      finalControl: bookingPack.pattern_library.final_control,
      confirmationText: bookingPack.pattern_library.confirmation_text,
    },
  });
  return Object.freeze({
    ...core,
    buildSearchUrl(contract, offset = 0) {
      return context.WindowSitePackCore.buildUrl(bookingPack, "search", contract, { offset });
    },
  });
}
