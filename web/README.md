# Window web product

Voice/text UI for The Window’s generalized autonomous website runtime. The same UI now compiles and runs two structurally different typed capabilities: Booking.com hotel reservation and Calendly appointment scheduling. Booking remains the first and only live-promoted example; Calendly is a deterministic rehearsal that proves the product contract, candidate renderer, grants, reconciliation, proof, and receipts are not hotel-shaped.

## Run locally

Requires Node.js 22.13 or newer.

```bash
npm install
npm run dev
```

Open `http://localhost:3000`, speak or type the intent, choose auto-detection or a provider capability, review the compiled contract, and activate the rehearsal. The mic reports browser support or permission errors explicitly and always preserves the typed fallback. Unknown domains remain quarantined with activation disabled. To use current Booking.com inventory, load `../extension/` as an unpacked extension, refresh the UI, choose the Booking capability and live path, and activate the run. Follow `../MORNING-SETUP.md` before attempting real-profile disclosure or the attended final reservation.

## Verify

```bash
npm run lint
npm test
```

`npm test` builds the Worker output and checks the rendered product, both typed rehearsal capabilities, unknown-site quarantine, Booking parsing/evaluation, extension permission scope, and irreversible-boundary guards. `../extension/tests/live-extension-e2e.mjs` is the opt-in headed-browser test against current Booking.com. The D1 migration under `drizzle/` stores completed run receipts.

## Current boundary

This slice proves voice capture, contract validation, hard free-cancellation/no-prepayment evaluation, duplicate suppression, drift/revocation refusal, ambiguous-outcome handling, provider evidence, receipts, and persistence. A one-use challenge authorizes guest-checkout navigation; another explicit review releases exactly five real guest claims plus a run-bound agent email alias and uses only the non-final continuation. If final review succeeds, an independent short-lived confirmation binds the exact liability and authorizes one final submit. Stable effect checkpoints, sanitized evidence, one-use profile consumption, revision upserts, and session recovery prevent blind redispatch. Payment resolution remains disabled.
