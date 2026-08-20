# The Window: product and project status

Last updated: 2026-08-21

This is the canonical answer to “what are we building, and how far along are we?” The companion [architecture](architecture.md) is the canonical whole-system design. Everything under `research/` is supporting evidence or generated experiment output, not another product specification.

## In one sentence

We are building **The Window**: a generalized standing-intent agent that can understand and operate a previously unseen website, remember what a person wants, wait for the right moment, and complete the task on the user's behalf within an exact safety envelope, with external proof and a receipt.

It is an autonomous execution product, not an alerting product and not a general browser bot that improvises on arbitrary websites.

## What the product should feel like

A user expresses an outcome once, for example:

> If `example.com` becomes registrable for no more than ₹20,000 initially and ₹20,000 to renew, and it is not premium, register it once and show me proof.

The product turns that into a reviewable **standing intent** containing:

- the exact source and resource;
- hard constraints and optional preferences;
- what context may be consulted and why;
- the authority level: tell me, prepare/hold, confirm, or do one exact action;
- financial, legal, privacy, and reversibility limits;
- an expiry and stop condition;
- the evidence required to call the result complete.

The intended product surfaces are capture, contract review/readiness, active execution, live intervention only when the provider requires the principal, and evidence-backed receipts. “Say it” and “show me once” can help author an intent, but a demonstration never silently grants authority.

## Product boundary

The useful composition is:

```text
permitted source
  + explicit standing intent
  + minimal purpose-bound context
  + bounded authority
  + induced website capability
  + provider verification
  + durable receipt
```

The product is not limited to a catalog of manually integrated providers. For a new website, it should safely explore the relevant flow, induce a capability adapter, identify the task's effects and liabilities, verify state recognition and proof, and then execute through the same bounded runtime. If the generated capability cannot pass its safety gates, it must refuse activation or fail closed; an alert is not presented as successful fulfillment.

## Current product decision

The hackathon MVP is **autonomous-first and cross-website**: demonstrate several standing intents completing their full external lifecycle through the same runtime, including qualification, bounded authorization, execution, ambiguous-outcome handling, verification, and receipt. Monitoring without completion does not count as the product.

The product is **generalized autonomous website execution**, not Domain Drop or any other vertical. Domain registration is only one useful evaluation fixture alongside appointment booking, commerce, reservations, applications, and servicing flows.

The hackathon proof must therefore demonstrate breadth as well as safety: the same induction, verification, authority, execution, reconciliation, and receipt pipeline should complete tasks across several structurally different websites without adding a bespoke product workflow for each one. Small capability-specific adapter artifacts are expected; hand-writing a new agent architecture or unrestricted script for every site is not.

The design goal is not literally zero risk, which no external action system can guarantee. The enforceable target is: **near-zero probability of unauthorized or duplicate action, a hard upper bound on loss, rapid detection, and fail-closed behavior whenever proof is insufficient.**

## Progress snapshot

| Area | Status | What exists |
|---|---|---|
| Product thesis and intent model | Complete for the current design | Standing intents, authority ladder, action categories, safety boundaries, and product surfaces have been defined. |
| Opportunity research | Complete as a discovery corpus | The Intent Atlas contains 13,031 intent records across 17 regions and 28 linked facets. This proves discovery breadth, not execution permission. |
| Execution research | Complete for the sampled corpus | 100 provider/site capabilities were inspected across 13 categories; 35 reached the last safe pre-effect boundary. No account, purchase, booking, bid, or application was submitted. |
| Architecture | Complete as a logical design | Adapter-first durable option engine, typed contracts/effects, trust boundaries, state machines, brokers, reconciliation, receipts, deployment mapping, and acceptance gates are specified in `docs/architecture.md`. |
| Architecture evaluation | Complete as design evidence | 40 architecture cases cover nine action categories, six opportunity types, failures, races, ambiguity, drift, revocation, privacy, and receipts. |
| Unseen-site induction experiment | Complete; result is cautionary | 50 unseen capabilities were compiled and reviewed. The experiment supports semantic drafting but rejects immediate operational autonomy: none of the generated drafts was replayable without more adapter work. |
| Local runtime foundation | Implemented and tested | Typed effect registry, exact grants, semantic induction harness, adapter verification/quarantine/promotion, durable case engine, reconciliation, receipts, and privileged broker reference contracts. |
| Automated verification | Passing | 50 ordinary Python tests plus one opt-in Google emulator test and 59 web/extension build/unit tests cover the existing runtime together with email aliasing, Gmail Pub/Sub decoding, Firestore evidence, exact placeholder disclosure, no-prepayment constraints, split guest/final recognition, the armed state, and the disabled payment broker. A direct intercepted browser run reaches `armed` with five receipt-bound fields, one non-final continuation, an unpressed final control, zero real provider requests, and zero charge. The official Pub/Sub and Firestore emulators accept a realistic Booking confirmation, persist the provider reference, and relay once through the fake transport. |
| Generalized website execution | Cross-runtime manifest compiler, provider-neutral artifact registry, and multi-capability product contract implemented; execution still proven live only for Booking | Verified Python adapter drafts compile into the browser manifest schema with promotion-derived action enablement. The UI core now discovers providers through self-contained artifacts that supply detection, intent compilation, promotion state, examples, and execution; a test registers and executes a third website without adding a core dispatch branch. The product renders hotel and appointment contracts/candidates through one runtime, executes Booking and Calendly rehearsals, and quarantines unknown domains. Selector/state induction and live execution on a second real provider remain unimplemented. |
| Product UI and client | Multi-capability rehearsal plus Booking live-preparation and guarded checkout-navigation MVP | `web/` provides voice/text intent capture with explicit browser/permission status and typed fallback, provider-capability auto-detection/selection, generic typed contract review, Booking and Calendly rehearsals, rehearsal/live promotion gates, bridge installation, session-profile readiness, exact checkout-navigation review, explicit activation, emergency stop, streamed provider evidence, candidate explanations, verified/no-effect/unknown receipts, responsive layout, and durable run history. |
| Production infrastructure | Google Cloud email backend is deploy-ready but not provisioned; local bridge source is v0.9.0 | A dependency-free private Cloud Run service, Cloud Build container, Firestore alias/evidence stores, authenticated Pub/Sub push, Gmail history resolution/relay, Secret Manager bindings, and Cloud Scheduler watch renewal are implemented with an idempotent deployment script. Real project, billing, OAuth, secrets, and resources were unavailable, so no deployment or real email occurred. The previously deployed Sites UI/extension remains an older provenance-bound artifact until this source is committed and redeployed. |
| Autonomous hackathon flow | Fixture is fully armed; one new safe live hold reached recognized guest details and failed closed on placeholder email validation | The direct intercepted flow enforces free cancellation and no prepayment/pay at property, releases exactly five synthetic claims through the privileged broker, continues once, recognizes final review, and ends `armed` without pressing the final control. A fresh signed-out live check selected a ₹925.97 + ₹46.30 qualifying New Delhi rate and used the single allowed `I'll reserve` navigation. Booking reached `/book.html`; the broker issued all five receipt-bound placeholder claims, but Booking rejected the reserved `.invalid` alias as an invalid email, so email/phone stayed empty and the non-final continuation was not pressed. The run did not reach live `armed`, no final action occurred, and neither this run nor the older terminal `unknown` effect may be retried blindly. |
| Demand and commercial validation | Not done | There is no completed pilot cohort, pricing validation, or evidence that the selected task families solve sufficiently valuable recurring problems. |

## What is implemented today

The Python package in `src/tbd_agent/` is a safety and execution foundation, not the end-user product.

- `induction.py` turns evidence-bearing site observations into semantic capability IR and declarative adapter drafts.
- `browser_manifest.py` projects verified/promoted adapters into origin-scoped browser manifests while keeping under-promoted, unknown, principal-only, or unsafe actions disabled.
- `effects.py` defines 20 reviewed effect types, parameter schemas, authority, exposure, proof, retry policy, and signed one-use grants.
- `verification.py` statically verifies adapters, replays inert fixtures, quarantines unknown semantics, records promotion evidence, and enforces pauses.
- `case_engine.py` persists cases and hash-chained events, consumes exact grants, dispatches through an outbox, waits for user gates, reconciles ambiguous outcomes, and derives receipts.
- `brokers.py` provides local reference contracts for profile claims, credentials, duplicate-safe account preparation, bounded token payment, and compact user interventions.
- `email_broker.py` provides fake/Gmail mailbox transports, revocable run-bound aliases, Booking confirmation parsing, relay, and SQLite/Firestore evidence paths.
- `guest_disclosure.py` and `guest_broker_service.py` compose exact ProfileVault claims with an email alias behind a loopback-only, bearer-protected, placeholder-only release.
- `mail_service.py` provides the Cloud Run Pub/Sub push service, Gmail history cursor, watch renewal, and emulator client.
- `models.py`, `canonical.py`, and `database.py` provide the shared typed model, stable digests, and SQLite utilities.

The product slice in `web/` plus the capability bridge in `extension/` is now executable in rehearsal and live-preparation modes:

- browser speech recognition or typed intent auto-detects or explicitly selects a verified provider capability and compiles a discriminated typed contract layered into a closed authority envelope, closed per-family hard constraints, and open soft preferences (lodging-taxonomy-mapped or free-text) that rank candidates without ever gating an effect;
- the compiler enforces a no-silent-drop invariant: every meaningful clause of the intent becomes a typed field, a soft preference, or an explicit unhandled entry surfaced in the contract review, and each candidate reports per-preference satisfied/unsatisfied/unverifiable results that carry into the qualify narration and receipt;
- Booking hotel and Calendly appointment contracts use different fields, candidates, constraints, effects, and proof while sharing one UI engine; Calendly remains rehearsal-only;
- missing capability-specific facts or execution authority blocks activation instead of applying provider defaults, and an unknown domain remains quarantined with external effects denied;
- each replaceable provider-capability artifact owns detection, intent compilation, promotion state, examples, observation, normalization, and execution; registering another known effect shape does not require a core UI dispatch branch;
- the live Booking adapter opens a visible, capability-filtered search, observes at most three result pages, rejects unproven taxes and members-only prices, binds property revalidation to the exact INR contract currency, computes only fully disclosed fixed or percentage exclusions, and selects one exact room quantity;
- a SHA-256 one-use preparation grant binds the intent, property, rate, amount, quantity, and `prepare_only` boundary;
- the extension is origin-scoped to Window and Booking.com; it can fill only the exact receipt-bound synthetic placeholder field set and click only the recognized non-final continuation, while no final reservation submission path exists;
- raw guest profile values are validated and kept only in four-hour extension session storage behind a random one-use handle; they never enter product messages, receipts, local storage, or sync storage;
- checkout navigation has its own expiring, one-use confirmation bound to the exact property, rate, dates, all-in amount, cancellation text, and current profile handle, and still carries no profile values;
- an in-flight or unacknowledged terminal live job rehydrates after a UI reload from the exact extension-session checkpoint, while tab scoping, age bounds, terminal acknowledgement, and zero redispatch prevent stale work from becoming a new effect;
- post-dispatch evidence is reduced to provider origin/path, structural field names, recognition booleans, and deterministic reasons; URL query tokens, field values, and page text are excluded, and later terminal revisions upsert over earlier prepared projections for the same run;
- the live placeholder disclosure binds an explicit field subset to the origin, purpose, run, intent, and effect; dormant final submission, PII-free reconciliation, and post-booking observation models remain disabled, and the payment broker can validate opaque bindings but cannot resolve them;
- normal, price-drift, duplicate-event, commit-timeout, schema-drift, and revocation scenarios are selectable in the UI;
- every run shows the exact trace, rejected alternatives, bounded grant, provider-style proof, and actual charge (zero in rehearsal);
- completed run revisions are idempotently upserted through the D1-backed `/api/runs` route, and the extension job is acknowledged only after the current projection is accepted.

The rehearsal inventory and simulated receipt remain deterministic fixtures. A direct intercepted run now proves the complete placeholder disclosure-to-armed path. The current live check used one fresh signed-out hold navigation on a rate that proved free cancellation, no prepayment, pay at property, and the exact all-in INR amount. At current guest details the broker issued all five purpose-bound placeholder claims, but Booking rejected the reserved `.invalid` alias, so the adapter correctly stopped before the non-final continuation. This is safe live-access evidence, not a live `armed` result. The observation added the current `phoneNumber` and split country selectors to the adapter. The run and the older terminal `unknown` effect are non-retryable. Final checkout remains a separate consequential capability requiring a protected real-profile broker, action-time liability confirmation, commit reconciliation, servicing evidence, and a separately reviewed enablement change.

The key proven runtime behavior is conservative:

- a new website can be analyzed on the fly;
- it cannot gain a new power on the fly;
- consequential work requires a known typed effect and sufficient adapter promotion;
- grants are exact, short-lived, one-use, and bound to the user and effect digest;
- timeout after possible provider commit becomes `unknown` and reconciles rather than blindly retrying;
- OTP, 3DS, passkey, biometric, legal, medical, or physical-presence boundaries pause for the user;
- secrets remain behind opaque, origin- and purpose-bound broker handles;
- provider proof, not a model claim or successful click, completes the effect.

## What the research changed

The early product work catalogued 36 canonical consumer intents across buy, hold, act, alert, message, apply, replan, gather, and catch. The larger research runs then established four important corrections:

1. A website is too broad an adapter unit. The right unit is `(provider, capability, region, channel, policy version)`.
2. Commitment, payment, fulfillment, and servicing are separate state machines. Checkout is not the end of a durable case.
3. The last visible click is often not the real liability boundary. Future charges, counterparty acceptance, deposits, asset custody, inspections, renewals, and principal-only attestations need explicit effects.
4. Semantic generalization is possible, but operational generalization is unsafe without captured fixtures, deterministic state recognition, reconciliation probes, and reviewed effect semantics.

This is why the repository now focuses on an induction-and-verification pipeline plus a durable effect engine, not hundreds of hand-written browser scripts.

## Near-zero-risk target

For every activated website capability, each risk must be either eliminated structurally, bounded by an enforceable limit, detected before harm, or routed to a fail-closed state.

| Risk | Required control | Hackathon evidence |
|---|---|---|
| Wrong task or resource | Exact typed standing intent, resource allowlist, versioned digest, no free-form execution input | Mutate the item, recipient, appointment, quantity, or destination and show policy denial. |
| Overspend or hidden liability | Typed current/future charges, fees, deposits, renewal, recurrence, and contingent exposure checked by evaluator, policy, broker, and final page state; no implicit defaults | Inject a price increase, selected add-on, deposit, renewal, or fee-cap violation and show zero consequential effects. |
| Duplicate action | Stable logical effect ID, transactional outbox, provider idempotency when available, reconcile-before-retry | Deliver the same event twice and crash after provider commit; show one provider effect. |
| Uncertain outcome | Durable `unknown` state and authoritative provider lookup; never treat timeout as failure or success | Simulate commit-then-timeout and show reconciliation to the original effect. |
| Model or prompt mistake | Model may draft semantics but cannot call privileged tools, mint grants, change policy, or determine success | Inject hostile page text and show unchanged typed request and no extra authority. |
| Provider/API drift | Pinned capability and adapter versions, schema/state recognition, canary checks, automatic pause, kill switch | Change the fixture schema or origin and show the capability pausing before dispatch. |
| Revocation race | Reload intent/provider state immediately before dispatch; short-lived one-use grant | Revoke between eligibility and dispatch and show denial. |
| Credential or payment theft | Opaque origin/purpose/effect-bound broker handles; production secret store; no secrets in model, plan, ledger, or receipt | Inspect persisted state and show that raw credentials/payment tokens are absent. |
| Non-delegable user act | Typed principal-only gates and durable resume; no OTP/CAPTCHA/3DS/attestation guessing | Raise a conditional gate and show one dispatch, one user handoff, and reconciliation rather than redispatch. |
| Excess blast radius | One capability, resource set, effect budget, monetary ceiling, and bounded concurrency per standing intent, plus per-user/site/global circuit breakers | Trip the effect/spend/rate circuit breaker and show all queued work stopped. |

An autonomous capability is demo-ready only when its success path and every row above are executable tests, not prompt instructions.

## Remaining product and provider risks

The unresolved risks are product and provider risks, not hidden implementation claims:

- users may accept the demo but not value the selected autonomous task enough to adopt the product;
- an unseen flow may hide a consequential phase, future liability, counterparty action, or servicing obligation that induction fails to model;
- users may misunderstand preauthorization, irreversibility, or the `unknown` state;
- public observability may not translate into a legitimate action integration;
- provider defaults, regional rules, terms, authentication, and schemas can drift;
- some websites may prohibit automation, block safe exploration, expose no stable proof, or change too quickly for bounded execution;
- breadth may produce a shallow demo unless the same system completes materially different end-to-end tasks.

## Recommended next sequence

1. Review and publish the newly initialized root history to the intended remote when one is available. The nested `web/` goal patch is committed on its `main` branch as `47dfd87`; unrelated soft-preference edits remain unstaged in that nested working tree.
2. Follow `MORNING-SETUP.md` to provision the dedicated Gmail OAuth client, Google Cloud project, secrets, private Cloud Run service, Firestore, Pub/Sub, and watch-renewal scheduler; verify logs before using a provider.
3. Run an attended placeholder-only browser rehearsal with bridge v0.9.0 and stop at `armed`. Preserve the older terminal `unknown` effect and never retry it.
4. Replace the in-memory placeholder profile with a protected real-profile backend only in a separately reviewed change; add redaction and real-profile fixtures before allowing a live disclosure.
5. Connect the tested PII-free reconciliation and servicing models to authoritative provider evidence, then consider a final challenge only after live armed evidence, exact liability review, and provider-policy acceptance.
6. Capture current Booking success, no-match, redirect, schema-drift, price-drift, currency-drift, timeout, duplicate, revocation, and provider-challenge fixtures and gate adapter promotion on their replay.
7. Freeze the cross-website capability IR, generic browser/API action vocabulary, risk budget, and demo acceptance suite around the proven Booking slice.
8. Select additional structurally different tasks using sanctioned sandboxes or user-owned test surfaces, then connect them through the existing grants, durable cases, reconciliation, and receipts.

Do not enable unattended real-money execution merely because the local runtime tests pass.

## Verification

Run the current test suite:

```bash
PYTHONPATH=src:. python3 -m unittest discover -s tests -v
```

Run the frozen runtime safety audit:

```bash
PYTHONPATH=src python3 scripts/audit_runtime_foundation.py \
  --output research/runtime-foundation/AUDIT.json
```

## Repository map

| Path | Purpose |
|---|---|
| `docs/project-status.md` | Canonical product definition, decisions, progress, and next work. |
| `docs/architecture.md` | Canonical whole-product architecture. |
| `src/tbd_agent/` | Executable local safety/runtime foundation. |
| `tests/` | Unit and adversarial runtime tests. |
| `web/` | Voice/text product UI, Booking.com rehearsal adapter, fault injection, receipts, D1 run history, and web tests. |
| `extension/` | Capability-scoped browser bridge, deterministic Booking recognizers/evaluator, preparation executor, and live/safety tests. |
| `evals/` | Structured evaluation cases and historical scoring data. |
| `research/intent-atlas/` | Large discovery corpus and generated exports. |
| `research/execution-atlas/` | 100-capability execution research and supporting artifacts. |
| `research/adapter-induction/` | Frozen 50-site induction experiment and reviews. |
| `research/runtime-foundation/` | Machine-readable runtime audit output. |
| `scripts/` | Corpus, experiment, audit, and materialization tools. |

## Documentation rule

These two files are the only canonical human-maintained product documents. New decisions should update one of them instead of creating another summary, completion audit, scorecard, ADR file, or architecture variant. Large evidence, fixtures, generated reports, and machine-readable evaluations belong under `research/` or `evals/`.
