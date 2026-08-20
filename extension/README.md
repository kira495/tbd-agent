# Window Live Execution Bridge

This Manifest V3 extension connects the Window product UI to versioned provider-capability scripts. A provider-neutral registry validates origins, adapter versions, limits, typed actions, confirmation requirements, and enablement before an adapter can run. The first registered artifact is `booking.com/hotel.search_and_book.v1`.

## Install for testing

1. Open `chrome://extensions` in a Chromium browser.
2. Enable **Developer mode**.
3. Choose **Load unpacked** and select this `extension/` directory.
4. Refresh the Window product. Its live-mode control should report bridge version 0.9.0.

## Current live boundary

The Booking module searches bounded current inventory, rejects unproven totals and member-only prices, binds property revalidation to INR, and accepts only an exact rate that proves free cancellation and no prepayment/pay at property. A one-use checkout challenge binds the intent, property, room, dates, all-in amount, cancellation text, and session profile handle before one `I'll reserve` navigation.

Guest details and final review are separate states. The first recognizer requires Booking's exact `/book.html` guest-details route, exact property/amount/liability facts, the five allowed guest fields, and a non-final continuation control. The second recognizer requires the later final-review heading, the same liability/payment facts, and the exact final control. A progress label such as “Finish booking” is not itself final-control proof.

At a recognized guest-details boundary, the UI can request a separately reviewed placeholder-only disclosure. The background worker calls the loopback privileged broker, verifies its origin/effect/run scope and one-use receipt, fills exactly `givenName`, `familyName`, `email`, `phone`, and `countryCode`, and presses only the non-final continuation. If final review is then recognized, the job becomes `armed`. The final control is never pressed, and a placeholder receipt makes submission structurally forbidden.

Start the local placeholder broker and place its ephemeral token in extension session storage as described in [`../MORNING-SETUP.md`](../MORNING-SETUP.md). Raw released fields are not copied into Window events, receipts, local storage, or sync storage. The receipt records field names, purpose, bindings, reasons, and digests only.

Every hold-capable dispatch commits a stable logical effect and checkpoint before sending the browser command. Exact provider proof resolves it once. A redirect, drift, closed tab, or unrecognized post-dispatch state becomes `unknown`; duplicate dispatch and blind retry are forbidden. Session recovery restores the same unacknowledged effect for the exact UI tab without redispatch.

## Payment and final-action boundary

The package includes exact final-reservation, reconciliation, servicing, and payment-broker reference cores for fixtures. Payment bindings are opaque and intent/effect/category/ceiling scoped, but `resolve()` is disabled. `reservation.submit` and `payment.resolve` are disabled in the live manifest. No production path enters payment data, presses a final reservation control, or interprets a click as provider proof.

`tests/armed-reservation-fixture-e2e.mjs` proves the full placeholder disclosure-to-armed flow with two intercepted provider requests, zero real provider requests, one non-final continuation, a recognized unpressed final control, no reservation, and zero charge. `tests/final-reservation-fixture-e2e.mjs` retains the fully intercepted final-action/reconciliation proof as dormant promotion evidence only; it does not enable a production action.

See [`../OVERNIGHT-SUMMARY.md`](../OVERNIGHT-SUMMARY.md) for current evidence and the safe live outcome.
