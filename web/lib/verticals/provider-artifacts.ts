export const LODGING_PROVIDER_ID = "booking.com";
export const LODGING_CAPABILITY_ID = "hotel.search_and_book.v1";
export const LODGING_CAPABILITY_LABEL = "Booking.com · hotel reservation";

export const SCHEDULING_PROVIDER_ID = "calendly.com";
export const SCHEDULING_CAPABILITY_ID = "appointment.schedule.v1";
export const SCHEDULING_CAPABILITY_LABEL = "Calendly · appointment scheduling";
export const SCHEDULING_SERVICE_PATTERN = /(?:schedule|book)\s+(?:me\s+)?(?:a|an)?\s*(.+?)(?=\s+(?:on calendly\.com|for \d+\s*(?:minutes?|mins?)|on (?:january|february|march|april|may|june|july|august|september|october|november|december)))/i;

export const LODGING_EXAMPLE = "Book me a 4-star hotel in Tokyo near Shinjuku for 2 adults and 1 room, October 12 to 15, 2026, under ₹18,000 per night. Free cancellation, no prepayment, pay at the property, breakfast included, guest rating above 8.5. Choose the best match and complete it.";
export const SCHEDULING_EXAMPLE = "Schedule me a product consultation on calendly.com for 30 minutes on October 20, 2026 at 3 PM India time. It must be free. Choose the exact match and complete it.";
