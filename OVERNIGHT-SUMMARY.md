# Overnight implementation summary

Date: 2026-08-21  
Safety result: no account was created, no real email was used, no payment data was entered, no final reservation control was pressed, no reservation was submitted, and the observed charge was ₹0.

## Delivered

1. **Booking recognizer and armed state.** Guest details and final review are distinct recognized states. The adapter requires exact property, dates, all-in amount, free-cancellation terms, no prepayment/pay-at-property terms, the exact five guest fields, and a non-final continuation. After the one-use placeholder release it recognizes the final review, records `armed`, and never presses the final control.
2. **Email identity broker.** A small `watch`, `fetch_message`, `send_message` transport interface has fake and Gmail REST implementations. Run/intent/origin-bound plus aliases, dot fallback, revocation, inbound confirmation parsing, Firestore evidence, relay, and held-receipt verification are implemented. Missing credentials produce a loud fake fallback.
3. **Purpose-bound disclosure.** `ProfileVault` claims and a run-bound email alias are composed into exactly `givenName`, `familyName`, `email`, `phone`, and `countryCode`. The receipt records purpose, binding, reason, and digests without persisting raw values. Placeholder receipts structurally forbid final submission.
4. **Hard lodging constraints.** Free cancellation and no prepayment/pay at property are contract fields, search filters, rate-level checks, final-review checks, and receipt facts. Missing or advance-payment evidence rejects the candidate.
5. **Payment scaffold.** The opaque payment binding is effect/intent/category/ceiling/reconciliation scoped. Resolution is disabled and unknown reconciliation never retries.
6. **Google Cloud backend path.** The Cloud Run WSGI service handles authenticated Pub/Sub push, Gmail history resolution, Firestore alias/evidence persistence, relay, health, and scheduled watch renewal. The deploy scaffold targets Cloud Build, Artifact Registry, Cloud Run, Pub/Sub, Firestore, Secret Manager, IAM, and Cloud Scheduler only.

## Passing evidence

- Ordinary Python suite: `50` ordinary tests pass with the opt-in emulator test skipped; run `PYTHONPATH=src:. python3 -m unittest discover -s tests -v`.
- Web/extension build and unit suite: build plus `59/59` tests and lint pass; run `cd web && npm test && npm run lint`.
- Direct intercepted armed flow: run `WINDOW_BROWSER_EXECUTABLE='/Applications/Brave Browser.app/Contents/MacOS/Brave Browser' WINDOW_PLAYWRIGHT_PACKAGE=/Users/lydia/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright node extension/tests/armed-reservation-fixture-e2e.mjs`.
- Full unpacked-extension armed flow: start the local UI on port 3001, then run `WINDOW_PRODUCT_URL=http://localhost:3001 WINDOW_BROWSER_EXECUTABLE='/Applications/Brave Browser.app/Contents/MacOS/Brave Browser' WINDOW_PLAYWRIGHT_PACKAGE=/Users/lydia/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright node extension/tests/checkout-fixture-e2e.mjs`.
- Official Google emulator proof: run the command in `MORNING-SETUP.md` with Pub/Sub on port 8085 and Firestore on port 8080.

The intercepted armed run produced:

```json
{
  "status": "armed",
  "navigationDispatchAttempts": 1,
  "purposeBoundDisclosureItems": 5,
  "placeholderClaims": true,
  "emailAliasScheme": "plus",
  "finalControlRecognized": true,
  "finalControlPressed": false,
  "reservationSubmitted": false,
  "chargedAmount": 0,
  "interceptedProviderRequests": 2,
  "realProviderRequests": 0
}
```

The Pub/Sub/Firestore emulator test accepted a realistic Booking confirmation for the exact alias, wrote `BDC-EMU-001` to Firestore run evidence, and relayed once through the fake transport.

The full unpacked-extension fixture also ended `armed` on the current live-shaped `phoneNumber` plus split-country form, consumed one exact confirmation, released five purpose-bound items, recognized the unpressed final control, intercepted five provider requests, made zero real provider requests, and recorded ₹0.

## Safe live attempt

The single allowed hold-navigation attempt used a fresh signed-out Booking page with these chosen parameters:

- New Delhi, India; Sep 8–9, 2026; one adult, one room;
- free cancellation and no prepayment filters;
- Hotel Ecg Grand Inn - Near IGI Delhi Airport, Standard King Room;
- ₹925.97 plus ₹46.30 taxes, free cancellation before 6:00 PM on Sep 8, no payment today/pay at property, no card required.

One `I'll reserve` navigation reached `https://secure.booking.com/book.html` and the live page exposed the expected guest-details fields and exact liability summary. The loopback broker then issued one purpose-bound release with five items and a non-deliverable `window-agent-placeholder+runlivearmed20260821@example.invalid` alias. Booking accepted the synthetic first/last names but rejected the reserved `.invalid` address with `Enter a valid email address`; the email and phone controls remained empty. The run therefore failed closed before the non-final continuation. It did not reach live `armed`, no final control was pressed, and there was no retry. This observation also identified Booking's current `phoneNumber` field name and split country/phone-country selectors; the adapter and regression checks now cover them.

An earlier live-access check also stopped before hold navigation when a property-page control could not be recognized. It produced no disclosure, submission, or charge and did not consume the one hold attempt.

## Remaining gates

- The real Gmail OAuth client, mailbox, GCP project, billing, secrets, and cloud resources were unavailable overnight, so no cloud deployment or real mail was attempted.
- The local disclosure broker is intentionally placeholder-only. Real profile release requires the attended change described in `MORNING-SETUP.md`.
- Final reservation submission and payment resolution remain disabled.
- The repository root arrived without Git metadata, so no prior root history could be recovered. The zero-blocker handoff initialized fresh root history at `ace0ffb` (`Initialize tbd-agent with armed Booking and email broker`) and links `web/` as a submodule. The isolated, goal-specific web patch was build/lint/test verified and committed on its `main` branch as `47dfd87` (`Complete armed Booking preparation safeguards`); older soft-preference edits remain deliberately uncommitted in that nested working tree. Generated research databases, exports, caches, local environment files, and secrets are excluded from the root commit.
