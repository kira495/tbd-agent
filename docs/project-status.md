# The Window: product and project status

Last updated: 2026-08-22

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
| Unseen-site induction experiment | Operational seam proven conservatively | The original 50 synthetic-signal drafts remain non-replayable. A real zero-temperature Vertex run consumed the sanitized Kickstarter snapshot envelope and proposed one exact project-grid state/extraction layer; its unsupported semantic vocabulary remained quarantined. Review accepted only that snapshot-backed anchor, rebuilt an observation-only adapter with reviewed effect vocabulary, passed static verification and captured-fixture replay, compiled a browser manifest, and registered it at `observed`. |
| Local runtime foundation | Implemented and tested | Typed effect registry, exact grants, deterministic and Vertex induction, adapter verification/quarantine/promotion, coalesced observation gateway, durable case engine, reconciliation, receipts, privileged brokers, canonical snapshot/site-pack schemas, generic pack runtimes, and auto-pause/re-promotion evidence. |
| Automated verification | Passing | 75 Python tests (one Google emulator test opt-in), 99 web/extension build and unit tests, 26 hosted unit tests plus five hosted Chrome integrations, four extraction-broker tests, seven intercepted extension browser cases, and three executable safety-mutation checks pass. Coverage includes pack schema/parity/replay, bounded value-free snapshot recognition evidence, actual recognizer execution and full-fixture digest binding during release-attestation production, snapshot-derived typed-vertical replay, the three-pack gate, provider-hostname enforcement, manifest-derived live limits and execution scopes, enabled-shadow broker failure, shadow authority isolation, exact-failure-bound drift pause and installed-release-attested re-promotion, deterministic replay-attestation production across all three pack families and its CLI artifact path, worker restart, opaque one-use profile releases on both hosted paths, generic one-use attended confirmations, pre-navigation attended preflight, pre-disclosure and pre-submit durable checkpoints, exact post-submit proof, proof-drift-to-unknown, and zero real provider requests in browser fixtures. |
| Generalized website execution | Three packs through shared schemas/runtimes; real-provider promotion evidence incomplete | Booking, Calendly, and Kickstarter packs validate and replay without provider imperative modules. Booking and Calendly compile to exact extension projections; a synthetic third provider reaches `prepared` through the generic worker. The hosted default loads the Booking pack, dispatches by vertical, and interprets each provider page state and recognition-failure policy from the pack step graph while also using pack data for URLs, controls, cross-checks, overlays, blocked pages, promotion, currencies, room/night limits, action/boundary identity, and disclosure origin/purpose/fields. Consequential recognition failure pauses before disclosure or submit and records the exact sanitized, query-free failing snapshot; the direct no-pack path survives only behind `WINDOW_LEGACY_SESSION=1`. A separate generic attended harness can evaluate a `prepared` pack as a supervised promotion candidate without enabling its production final action. |
| Product UI and client | Three execution modes plus independently promoted capabilities | `web/` provides voice/text intent capture, typed contract review, rehearsal, extension-live, and hosted-live modes, independently derived promotion availability, streamed evidence, emergency stop, exact challenge round-trips, receipts, responsive layout, and durable run history. |
| Production infrastructure | Google Cloud email backend deployed and healthy; local bridge source is v1.0.0 | `window-email-broker` is Ready in project `YOUR_GCP_PROJECT_ID`; the three Gmail OAuth secrets have enabled versions, Gmail transport initializes, the authenticated watch-renewal endpoint has returned 200, and the scheduler is enabled. The real-booking launcher obtains a short-lived local Google token and mints run-bound aliases in the same Firestore project. The downloadable extension archive contains bridge v1.0.0. |
| Autonomous hackathon flow | Intercepted Booking and Calendly paths pass; attended external proofs pending | Both browser surfaces enforce the exact gates and one final dispatch against intercepted Booking fixtures. The generic attended Calendly fixture performs exact name/email disclosure, two one-use confirmations, one checkpointed submit, and exact provider-reference/date/timezone verification; contradictory post-submit proof becomes `unknown` without retry. No new real Booking reservation was placed, and no self-owned Calendly event URL/profile was supplied for the required attended promotion run. The earlier signed-out live hold remains non-retryable historical evidence. |
| Demand and commercial validation | Not done | There is no completed pilot cohort, pricing validation, or evidence that the selected task families solve sufficiently valuable recurring problems. |

## Promotion evidence

| Capability | Level | Evidence present | Evidence still required |
|---|---|---|---|
| `booking.com/hotel.search_and_book.v1` | `supervised` | Five recorded snapshot stages, old-parser/pack golden parity, intercepted extension completion (`BDC-LIVE-FIXTURE-001`), intercepted hosted Chromium completion (`BDC-HOSTED-001`), hosted consequential-drift pause with exact sanitized failing-snapshot evidence before profile release, duplicate/restart/unknown tests, and one historical signed-out live guest-details observation | One supervised real-provider hosted run through the default pack-driver entry before deleting the legacy session shim; provider-policy and servicing ownership review before any broader promotion |
| `calendly.com/appointment.schedule.v1` | `prepared` | Four replay fixtures (`event_selection → slot_selection → details_form → confirmed`), exact slot/timezone/free-price vertical tests, schema/replay/projection checks, origin- and event-path-scoped data-only content registration, exact contract-bound event-URL launch, and a visible extension preparation path that stops at `details_ready`. A separate intercepted attended-promotion fixture proves a purpose/origin/action-bound broker review and one-use name/email release, pack-declared controls, exact pre-submit date/time/duration/timezone/free checks, two digest/nonce/opaque-profile-bound one-use confirmations, a private atomic/fsynced checkpoint before the first field fill, a separate stable one-attempt checkpoint before submit, query-free sanitized evidence, exact provider reference/date/timezone proof, and proof drift to `unknown` with zero provider traffic. Before opening a page, the harness now validates pack semantics, declared details/confirmed/reference names, exact disclosure/final action cardinality, identity-plus-money final authority, identity proof authority, deterministic provider-reference extraction, contract field types, and exact target URL. The production final action remains disabled. | An attended booking of a self-owned test event with the exact approved name/email and real provider proof; the user must supply the event URL, profile, and slot approval before `supervised` |
| `kickstarter.com/project.observe.v1` | `observed` | Checked-in public observation, real Vertex proposal `induct_2b8e0512e8877bbd0de3f049` quarantined with no semantic runtime authority, read-only public snapshot at `2026-08-21T21:31:03.511Z`, normalized exact project-grid state/extraction layers, accepted-anchor review, static verification, browser-manifest compilation, observed registry entry, schema validation, and green captured-fixture replay | More captured counterexample/drift fixtures before `prepared`; all login/save/pledge/payment/future-collection effects remain disabled and out of scope |

Promotion labels describe checked-in evidence, not aspirational capability. The two missing real-provider runs are explicitly not claimed by this status.

## What is implemented today

The Python package in `src/tbd_agent/` is a safety and execution foundation, not the end-user product.

- `induction.py` turns evidence-bearing site observations into semantic capability IR and declarative adapter drafts; `llm_inducer.py` provides the schema-constrained Vertex implementation and conserves rejected model vocabulary as unknowns.
- `browser_manifest.py` projects verified/promoted adapters into origin-scoped browser manifests while keeping under-promoted, unknown, principal-only, or unsafe actions disabled.
- `effects.py` defines 20 reviewed effect types, parameter schemas, authority, exposure, proof, retry policy, and signed one-use grants.
- `verification.py` statically verifies adapters, replays inert fixtures, quarantines unknown semantics, records promotion evidence, and enforces pauses; its registry preserves the prior level only when a verifier-produced green replay is bound to the exact paused adapter digest and failing snapshot and repeats every evidence requirement through that level. Browser and hosted runtimes additionally require a newer installed pack release to attest the exact report before clearing their local pause.
- `fetch_transport.py` and `observation_gateway.py` provide credential-free conditional/feed fetching, deterministic change signals, coalesced subscriptions, adaptive schedules, persistent provider rate budgets and cooldowns, and an at-least-once `SiteObservation` outbox.
- `case_engine.py` persists cases and hash-chained events, consumes exact grants, dispatches through an outbox, waits for user gates, reconciles ambiguous outcomes, and derives receipts.
- `brokers.py` provides local reference contracts for profile claims, credentials, duplicate-safe account preparation, bounded token payment, and compact user interventions.
- `email_broker.py` provides fake/Gmail mailbox transports, revocable run-bound aliases, Booking confirmation parsing, relay, and SQLite/Firestore evidence paths.
- `guest_disclosure.py` and `guest_broker_service.py` compose exact ProfileVault claims with a run-bound email alias behind a loopback-only, bearer-protected real or fixture release.
- `mail_service.py` provides the Cloud Run Pub/Sub push service, Gmail history cursor, watch renewal, and emulator client.
- `models.py`, `canonical.py`, and `database.py` provide the shared typed model, stable digests, and SQLite utilities.

The product slice in `web/` plus the capability bridge in `extension/` is now executable in rehearsal and live-preparation modes:

- browser speech recognition or typed intent auto-detects or explicitly selects a verified provider capability and compiles a discriminated typed contract layered into a closed authority envelope, closed per-family hard constraints, and open soft preferences (lodging-taxonomy-mapped or free-text) that rank candidates without ever gating an effect;
- the compiler enforces a no-silent-drop invariant: every meaningful clause of the intent becomes a typed field, a soft preference, or an explicit unhandled entry surfaced in the contract review, and each candidate reports per-preference satisfied/unsatisfied/unverifiable results that carry into the qualify narration and receipt;
- Booking hotel and Calendly appointment contracts use different fields, candidates, constraints, effects, proof, and independent promotion levels while sharing one UI engine; prepared promotion permits Calendly's visible read/preparation path only when the intent contains an exact in-scope public event URL, while final submit remains disabled pending attended evidence;
- a provider-neutral attended promotion harness can exercise that disabled contractual action only as an explicit `prepared → supervised` candidate when pack data declares user presence, stop-before-submit, every disclosure control, load-bearing authority roles, declared attended states/reference extraction, and post-commit proof cross-checks; before navigation it validates those semantics and all contract inputs, then an expiring broker reviews only opaque profile scope and releases the exact values once after disclosure authorization, while the harness uses two exact one-use challenges, commits disclosure intent before the first field fill, revalidates before dispatch, commits a stable one-attempt effect to a private atomic/fsynced checkpoint before clicking, and sanitizes profile values from evidence;
- missing capability-specific facts or execution authority blocks activation instead of applying provider defaults, and an unknown domain remains quarantined with external effects denied;
- each replaceable provider-capability artifact owns detection, intent compilation, promotion state, examples, observation, normalization, and execution; the engine keeps provider identity/example parsing under vertical artifacts, and registering another known effect shape does not require a core UI dispatch branch;
- all provider DOM and URL knowledge now lives in JSON site packs plus generated data projections; `extension/providers/` has no modules, and the no-imperative-site test rejects registered hostnames in the generic extension/runtime/web engine;
- one canonical snapshot envelope feeds extension parsers, hosted parsers, bounded recorder rings, fixture export, replay, drift evidence, and the sanitized model-shadow boundary without filled input values; fresh snapshots also bind the observed state to bounded unique pack-selector names and an ordered predicate-boolean vector produced by the same recognition call;
- `services/extraction-broker/` runs Gemini/Vertex extraction in shadow with strict schemas, PII sanitization, deterministic fallback, and disagreement counts; injected shadow/LLM facts cannot change grant digests or authorize an effect;
- with shadow extraction enabled, a dead loopback broker increments advisory error evidence and fails open without changing deterministic facts, lifecycle outcome, or grant material;
- consequential recognition drift pauses the exact capability and adapter version, stores the sanitized failing snapshot/re-induction bundle and its digest, and refuses new runs; `scripts/build_replay_attestation.mjs` validates the fixed pack and canonical snapshots, re-runs the real pack recognizer before the vertical/runtime interpreter, rejects changed recognition evidence or facts, binds both snapshot and full-fixture digests, requires the exact failure plus the complete retained-level evidence set, and emits a reviewable report/pack-attestation pair; runtime re-promotion still rejects caller self-attestation and same-version reports unless a newer installed release contains that exact attestation;
- the live Booking adapter opens a visible, capability-filtered search, observes at most three result pages, rejects unproven taxes and members-only prices, binds property revalidation to the exact INR contract currency, computes only fully disclosed fixed or percentage exclusions, and selects one exact room quantity;
- the hosted Booking path derives its enabled confirmed action IDs/boundaries and disclosure origin/purpose/field set from the generated manifest; after disclosure confirmation a Firestore transaction consumes and erases the encrypted profile envelope once, stores a value-free receipt, and marks checkout navigation, disclosure, and final submit as explicit in-flight states that cannot be falsely reported as cancelled;
- a SHA-256 one-use preparation grant binds the intent, property, rate, amount, quantity, and `prepare_only` boundary;
- the extension is origin-scoped to Window plus registered pack hosts; only the supervised lodging capability fills the exact receipt-bound guest field set and can press a recognized final control after separate exact confirmation and action-time revalidation;
- raw guest profile values are validated and kept only in four-hour extension session storage behind a random one-use handle; they never enter product messages, receipts, local storage, or sync storage;
- checkout navigation has its own expiring, one-use confirmation bound to the exact property, rate, dates, all-in amount, cancellation text, and current profile handle, and still carries no profile values;
- an in-flight or unacknowledged terminal live job rehydrates after a UI reload from the exact extension-session checkpoint, while tab scoping, age bounds, terminal acknowledgement, and zero redispatch prevent stale work from becoming a new effect;
- post-dispatch evidence is reduced to provider origin/path, structural field names, recognition booleans, and deterministic reasons; URL query tokens, field values, and page text are excluded, and later terminal revisions upsert over earlier prepared projections for the same run;
- live real-profile disclosure binds an explicit field subset to the origin, purpose, run, intent, and effect; the agent mailbox alias is shared with the deployed Firestore/Gmail path, the used profile handle is consumed, and payment resolution remains disabled;
- normal, price-drift, duplicate-event, commit-timeout, schema-drift, and revocation scenarios are selectable in the UI;
- every run shows the exact trace, rejected alternatives, bounded grant, provider-style proof, and actual charge (zero in rehearsal);
- completed run revisions are idempotently upserted through the D1-backed `/api/runs` route, and the extension job is acknowledged only after the current projection is accepted.

The rehearsal inventory and simulated receipt remain deterministic fixtures. Intercepted extension and hosted Booking runs prove the complete intent-to-confirmation path with real-profile semantics: five purpose-bound fields, a run-bound deliverable alias, one non-final continuation, a fresh final review, a committed one-attempt checkpoint, one final click, an exact provider reference, and zero real provider requests. The intercepted Calendly promotion run independently proves the same kernel with pack-declared name/email disclosure and exact appointment proof; its mismatch variant proves that a generic “scheduled” word cannot override conflicting date/timezone evidence. The earlier live check that failed on a `.invalid` placeholder alias remains historical, non-retryable evidence. The next unproven steps are a supervised real-provider hosted Booking run and an attended self-owned Calendly event; provider-policy acceptance and authoritative servicing/reconciliation remain ongoing operational risks.

The key proven runtime behavior is conservative:

- a new website can be analyzed on the fly;
- it cannot gain a new power on the fly;
- consequential work requires a known typed effect and sufficient adapter promotion;
- grants are exact, short-lived, one-use, and bound to the user and effect digest;
- timeout after possible provider commit becomes `unknown` and reconciles rather than blindly retrying;
- OTP, 3DS, passkey, biometric, legal, medical, or physical-presence boundaries pause for the user;
- secrets remain behind opaque, origin- and purpose-bound broker handles;
- provider proof, not a model claim or successful click, completes the effect.

The general watcher now exists as a local reference slice rather than a fixed per-intent cron. Watches coalesce by distinct public resource, widen their bounded jittered interval after no change, tighten inside declared event windows, and honor a persistent per-provider/source token bucket. `429`/`503` plus `Retry-After` cool down the provider globally; repeated hard limits pause it without fabricating a change. A cheap-tier change produces a typed render escalation for the Node/extension layer. Real HTTP remains explicitly opt-in and carries no cookies or credentials. IP rotation, proxy/fingerprint evasion, evaluation, and action are deliberately excluded.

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

1. Supply a self-owned Calendly event URL plus the exact approved name/email profile, run the flow attended, stop for action-time confirmation, and preserve the confirmation fixture before considering `supervised`.
2. Run one supervised real-provider hosted Booking session through the default pack-driver entry, preserve its evidence, then delete the legacy session compatibility body if the result is green.
3. Connect the dormant PII-free reconciliation and servicing cores to the generic `unknown → retryable` step-graph path using authoritative account/email evidence and a fresh-grant rule.
4. Add counterexample and drift captures for the long-tail observation pack; keep every account, save, pledge, payment, future-collection, and servicing effect disabled unless separately modeled and reviewed.
5. Move static extension host registration toward reviewed dynamic content-script registration without broadening origins, and operationalize the extraction broker with bounded retention/telemetry.
6. Review provider policy and operational ownership before enabling any unattended final confirmation or any real-money effect.

Do not enable unattended real-money execution merely because the local runtime tests pass.

## Verification

Run the standing green gate from the repository root after every migration phase:

```bash
PYTHONPATH=src:. python3 -m unittest discover -s tests -v
cd web && npm test
cd ../services/extraction-broker && npm test
cd ../../deploy/booking-api && npm test
cd ../..

# With the built web app available at http://localhost:3000 and local browser access:
cd web && npm run e2e

# Full hosted Chromium integration rather than the ordinary skip-safe unit gate:
cd ../deploy/booking-api
WINDOW_TEST_BROWSER_EXECUTABLE='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' npm test
```

The web unit gate includes schema validation, pack projection/parity/replay, `manifest-safety.test.mjs`, `no-imperative-sites.test.mjs`, and the behavioral worker harness. Its intercepted browser gate includes the provider-neutral attended-promotion fixture. `npm run e2e:live` and `scripts/run_attended_pack_promotion.mjs` remain attended real-provider operations and are not part of the unattended standing gate.

Run the frozen runtime safety audit:

```bash
PYTHONPATH=src python3 scripts/audit_runtime_foundation.py \
  --output research/runtime-foundation/AUDIT.json

# Prove the behavioral twins kill the three locked safety mutations:
node scripts/run_safety_mutations.mjs
```

`research/runtime-foundation/SAFETY-MUTATIONS.json` records a green unmodified baseline and non-zero targeted-test exits for a raised dispatch-attempt ceiling, checkout-challenge reuse, and dispatch-before-checkpoint ordering. Long-tail review evidence is generated by `scripts/verify_induced_pack.py` and checked in at `research/adapter-induction/kickstarter-promotion-evidence.json`. A drift-fix release uses `scripts/build_replay_attestation.mjs --pack <fixed-pack> --fixtures <captured-bundle> --pause <pause-bundle> --evidence <reviewed-evidence> --output <release-evidence>`; the emitted `packAttestation` must be reviewed into the newer pack before either runtime can clear the pause.

## Repository map

| Path | Purpose |
|---|---|
| `docs/project-status.md` | Canonical product definition, decisions, progress, and next work. |
| `docs/architecture.md` | Canonical whole-product architecture. |
| `src/tbd_agent/` | Executable local safety/runtime foundation. |
| `tests/` | Unit and adversarial runtime tests. |
| `web/` | Voice/text product UI, multi-vertical artifact registry, three execution modes, fault injection, receipts, D1 run history, and web tests. |
| `extension/` | Generic capability worker/content interpreter, parameterized safety kernel, vertical evaluators, generated pack projections, recorder, options, and browser/safety tests. |
| `packs/` | Canonical snapshot/site-pack schemas, provider data packs and fixtures, and browser-neutral runtime modules. |
| `services/extraction-broker/` | Schema-constrained Vertex extraction, sanitization, deterministic fallback, shadow comparison, and loopback service. |
| `deploy/booking-api/` | Hosted session/challenge service, Playwright step-graph pack driver, vertical session dispatch, exact-failure-bound replay promotion, generic attended pack-promotion session, durable JSON checkpoint store, local/GCS sanitized recorder, explicit one-release no-pack shim, and hosted browser tests. |
| `evals/` | Structured evaluation cases and historical scoring data. |
| `research/intent-atlas/` | Large discovery corpus and generated exports. |
| `research/execution-atlas/` | 100-capability execution research and supporting artifacts. |
| `research/adapter-induction/` | Frozen 50-site experiment, reviews, real quarantined Vertex proposal, and reviewed long-tail pack evidence. |
| `research/extraction-shadow/` | Sample model-shadow disagreement evidence. |
| `research/runtime-foundation/` | Machine-readable runtime audit output. |
| `scripts/` | Corpus, experiment, audit, and materialization tools. |

## Documentation rule

These two files are the only canonical human-maintained product documents. New decisions should update one of them instead of creating another summary, completion audit, scorecard, ADR file, or architecture variant. Large evidence, fixtures, generated reports, and machine-readable evaluations belong under `research/` or `evals/`.
