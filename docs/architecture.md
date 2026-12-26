# The Window: whole-product architecture

Last updated: 2026-08-22
Status: executable data-driven multi-site foundation with shared site-pack runtimes in the extension and hosted driver, Booking at supervised, Calendly at prepared, and an observation-only long-tail pack; attended real-provider promotion evidence remains incomplete and payment resolution remains disabled

This is the single authoritative architecture document for the product. For the product definition, progress, and next work, see [project status](project-status.md).

## Architecture thesis

The Window is a **policy-governed autonomous execution engine**, not an alerting service and not a continuously improvising browser agent.

Natural language helps author a versioned standing-intent contract. For an unfamiliar website, a restricted explorer and semantic inducer generate a capability-specific declarative adapter. Verified adapters turn observations into typed facts and typed effects into constrained browser/API operations. Deterministic predicates decide eligibility. An independent policy layer grants one narrow effect. A durable case workflow executes or pauses, reconciles ambiguous external state, and produces a receipt from evidence.

```text
Language authors a contract.
Provider data supplies facts.
Typed predicates decide eligibility.
Policy grants one exact capability.
A durable workflow executes it.
Provider evidence proves the outcome.
The ledger explains every transition.
```

## System view

```mermaid
flowchart LR
    subgraph User["User trust boundary"]
        Capture["Capture: say it or show it"]
        Review["Contract and readiness review"]
        Presence["Confirmation / live intervention"]
        Activity["Active intents and receipts"]
    end

    subgraph Control["Trusted control plane"]
        Compiler["Intent compiler + validator"]
        Intents["Versioned intent store"]
        Registry["Capability + adapter registry"]
        Scheduler["Watcher scheduler"]
        Evaluator["Constraint evaluator"]
        Policy["Default-deny policy"]
        Cases["Durable case engine"]
        Ledger["Effect and evidence ledger"]
    end

    subgraph Untrusted["Untrusted observation plane"]
        Provider["Provider API / webhook / permitted page"]
        Probe["Restricted probe"]
        Inducer["Semantic induction"]
        Observer["Versioned observation adapter"]
    end

    subgraph Privileged["Privileged broker and connector plane"]
        Profile["Profile broker"]
        Credential["Credential broker"]
        Account["Account broker"]
        Payment["Payment broker"]
        Executor["Typed provider executor"]
        Reconciler["Provider reconciler"]
    end

    Capture --> Compiler --> Review --> Intents
    Registry --> Scheduler
    Intents --> Scheduler --> Observer
    Provider --> Probe --> Inducer --> Registry
    Provider --> Observer --> Evaluator
    Intents --> Evaluator
    Evaluator --> Policy --> Cases
    Cases --> Presence --> Cases
    Cases --> Profile
    Cases --> Account
    Cases --> Payment
    Cases --> Credential --> Executor --> Provider
    Provider --> Reconciler --> Cases
    Cases --> Ledger --> Activity
```

The observation plane is untrusted even when the source is official: content can be stale, malformed, adversarial, or semantically surprising. It has no credential or action access. The privileged plane accepts only schema-validated effect requests and signed grants; it never accepts page prose or a free-form model plan.

## Architectural invariants

1. A standing intent is versioned, reviewable, revocable, and digest-bound.
2. Discovery, observation, recommendation, preparation, hold, purchase, message, submission, cancellation, and servicing are different capabilities.
3. The reusable adapter key is `(provider, capability, region, channel, policy version)`, not a website domain.
4. Every hard constraint is deterministic and fails closed when required data is missing or stale.
5. Model output and source content cannot authorize an effect or expand an authority envelope.
6. Every consequential transition uses a reviewed typed effect with declared parameters, exposure, reversibility, proof, and retry policy.
7. A short-lived, one-use execution grant is bound to the exact effect digest, user, connector, and current policy state.
8. Credentials and profile values remain behind purpose-, origin-, effect-, TTL-, and use-bound opaque handles.
9. User-presence acts such as OTP, passkey, 3DS, biometrics, signatures, medical/legal attestations, interviews, or physical custody cannot be delegated by prediction.
10. A request that may have committed is never blindly retried. It enters `unknown` and reconciles first.
11. Provider IDs and state, not a click, HTTP status, email, or model confidence, determine completion.
12. Commitment, payment, fulfillment, and servicing remain independently visible throughout the case.
13. Every external effect requires a committed pre-dispatch checkpoint and a stable logical effect ID.
14. Provider permission, adapter promotion, and kill switches are rechecked immediately before dispatch.
15. A receipt is derived from the causal ledger and provider evidence, not generated from memory.
16. Website generality comes from on-demand adapter induction and a shared effect/runtime model, not from giving a model unrestricted browser control.

## Core domain objects

| Object | Responsibility | Important fields |
|---|---|---|
| Standing intent | Durable expression of the user's desired outcome and limits, layered as a closed authority envelope, closed per-family hard constraints, and open soft preferences | owner, source binding, trigger, hard predicates, soft preferences (taxonomy-mapped or free-text), unhandled residue, context purposes, authority, expiry, stop condition, proof policy, approved digest |
| Capability manifest | Authoritative permission and semantics for one provider operation | provider/capability/version, region/channel, access status, allowed origins/methods, schemas, rate policy, effect class, proof, reconciliation, blockers, kill switch |
| Site observation | Evidence-bearing, non-authoritative description of a source | final URL/origin, visible facts, unknowns, evidence references, observation digest |
| Semantic capability IR | Open model of parties, states, transitions, liability, gates, proof, servicing, and unknowns | lifecycle family, states, typed or extension effects, principal gates, reconciliation, evidence, confidence |
| Adapter draft/version | Declarative mapping from provider state to typed transitions | capability key, allowed origins, state recognizers, transitions, guards, brokers, proof signals, promotion ceiling |
| Candidate | A current opportunity normalized from provider evidence | canonical identity, typed facts, provenance, freshness/TTL |
| Context snapshot | Minimal derived personal fact for one purpose | purpose, source scope, derived facts, observed/expiry time, retention policy |
| Evaluation | Reproducible hard-constraint and preference result | intent version, candidate, predicate inputs/results, missing facts, evaluator version |
| Effect request | Exact proposed external state change | stable effect ID, case, transition, action, typed parameters, request digest |
| Execution grant | Independent authority to perform that one request | effect digest, principal, connector, expiry, uses, accepted exposures, signature |
| Effect/proof | Durable outcome and provider evidence | dispatch attempts, unknown/reconciliation state, provider reference, proof artifacts, servicing obligations |
| Case event/receipt | Causal record and user-facing explanation | hash chain, sequence, state change, evidence refs, redacted explanation |

Behavior-affecting values never live only in prose. Prices distinguish base amount, taxes, fees, shipping, premiums, deposits, contingent exposure, future collection, and renewal. Provider defaults are observations, not user choices.

## Main workflows

### 1. Intent setup

```text
user expression
  → language-assisted draft
  → typed validation
  → capability compatibility check
  → readiness check across claims/accounts/payment/gates
  → plain-language contract review
  → digest approval
  → active standing intent
```

The compiler may infer structure or ask a contrastive question. It may not infer identity, eligibility, legal answers, financial authority, or consent. Every behavior-affecting field appears in the review. A change to source, constraints, context, effect, authority, proof, or expiry creates a new version and may require new approval.

The compiled contract is layered by risk class. The authority envelope (spend ceiling, dates, quantity, stop condition) is a closed, tiny schema that grants are bound to. Domain hard constraints are a closed per-lifecycle-family vocabulary that gates eligibility. Soft preferences are open: wishes mapped to the family's preference taxonomy where possible and carried as free text otherwise; they rank candidates but never gate an effect or money. The compiler also obeys a no-silent-drop invariant, mirroring the inducer's conserve-unknowns rule: every meaningful clause of the user's expression is accounted for as a typed field, a soft preference, or an explicit unhandled entry surfaced in the contract review.

Predictable missing data is collected during setup. Live interruption is reserved for a gate the provider actually raises.

### 2. Capability induction and promotion

```text
restricted evidence-bearing probe
  → capability candidates
  → open semantic IR
  → declarative adapter draft
  → static verification
  → fixture replay and counterexamples
  → quarantine or observed registry entry
  → sandbox tests and promotion evidence
  → bounded production capability
```

The inducer may propose `extension.*` when semantics do not match the reviewed effect vocabulary. Such a proposal is quarantined. New effect power requires a separate reviewed registry release with authority, schema, retry, reconciliation, and adversarial-test evidence.

Promotion is monotonic and evidence-gated:

```text
unsupported → observed → prepared → supervised
            → bounded autonomous → serviced
```

Pause or prohibition takes effect immediately and independently of the stored promotion level. Re-promotion never trusts caller-supplied booleans, predicate-name lists, or a self-digested report and never advances a paused capability. The release builder schema-validates the fixed pack and every snapshot, runs the real recognizer before the lodging, scheduling, or generic extraction interpreter, proves the exact paused snapshot is included, and enforces every evidence requirement through the retained level. Fresh extension and hosted snapshots carry a value-free recognition ABI—only the matched pack-selector names and an ordered predicate-boolean vector—so a typed vertical fixture can reconstruct and re-run state recognition without retaining filled fields. Generic extraction fixtures retain a separately sanitized surface because their selector text is itself replay input. Each report row binds both the snapshot digest and the complete fixture digest. The builder emits a report plus a pack attestation binding the paused version, current version, failure digest, retained level, and report digest. Re-promotion restores only that level after a newer installed adapter release carries the exact reviewed attestation, preventing an API or options-page caller from manufacturing promotion evidence.

### Generalized website execution

The target is a new website, not merely a preinstalled provider connector. The system handles it by generating a small, capability-specific artifact inside a stable architecture:

1. The restricted explorer navigates only reversible/public or user-authorized states and stops before suspected commitment.
2. Capability disambiguation identifies the exact task; one domain may expose unrelated purchase, subscription, appointment, application, or servicing flows.
3. Semantic induction models parties, states, fields, current and future liabilities, principal-only gates, proof, reconciliation, and servicing.
4. The compiler maps known semantics to reviewed typed effects and generic constrained actions such as navigate, select, fill via broker handle, submit one typed effect, read proof, and query status.
5. Static verification rejects hidden/unknown effects, missing constraints, unstable origins, unrecognized consequential states, missing proof, or unsafe retry behavior.
6. Captured fixtures replay success, no-match, drift, duplicate, timeout, and counterexample paths without performing the effect.
7. Only a verified adapter can receive a short-lived grant and invoke the generic executor. The executor cannot improvise beyond the adapter's allowed states, fields, origins, and action.
8. The resulting adapter is content-addressed, case-pinned, observable, centrally pausable, and reusable for the same capability while its evidence remains fresh.

An unseen website can therefore be understood and operated without hand-writing a new product flow. It cannot silently introduce a new kind of authority or liability; genuinely novel effects remain quarantined until reviewed.

### Pack, vertical, and kernel split

Browser execution now has three explicit artifact layers:

| Layer | Owns | Must not own |
|---|---|---|
| Site pack | Origins and entry URLs, bounded patterns, DOM predicates, extraction rules, URL templates, step graph, control bindings, cross-check declarations, disclosure vocabulary, receipts, guards, and promotion evidence | Credentials, grants, free-form code, or model-derived authority |
| Vertical module | Stable typed facts and deterministic evaluation for one semantic family, such as lodging price/liability math or scheduling slot/timezone/free-price equality | Provider hostnames, provider selectors, or session policy |
| Safety kernel | Lifecycle, exact effect checkpoints, one-use confirmation, disclosure receipts, origin/purpose scope, unknown/reconciliation semantics, pause and recovery | Provider-specific state recognition or prose interpretation |

The canonical pack schema is `packs/schemas/site-pack.schema.json`; page evidence uses `packs/schemas/page-snapshot.schema.json`. Snapshot recognition evidence is bounded to 1,000 unique selector names and 1,000 booleans, rejects extra value-bearing keys, and is calculated from the same predicate evaluation that decides the observed state. Browser-neutral recognition, extraction, cross-checking, and step lookup live in `packs/runtime/`. Cross-checks declare both their comparison mechanism and their load-bearing authority role, so a visible datetime, duration, timezone, or bounded pattern can satisfy the same mandatory identity/money gate without weakening it to prose. Direct contract URLs can also be constrained by a pack-declared path pattern in addition to exact HTTPS origin. The extension receives pack fragments through the generic provider protocol, while the hosted driver maps the same pack actions to Playwright. Provider projections under `extension/packs/` are generated data wrappers, not imperative adapters. A static test fails if any registered provider hostname appears in the imperative extension/runtime sources or in the web engine outside `web/lib/verticals/`.

The hosted path now enters through `pack-driver.mjs`: `browser-session.mjs` loads the checked-in pack and dispatches by `pack.vertical` to a registered vertical session. The pack driver owns URL construction, interprets `step_graph.expected_state` and `on_unrecognized` at each provider boundary, performs recognition and blocked-page checks, and executes exact controls and cross-checks. Snapshot state hints on the default path are derived from those same steps rather than re-authored in the lodging vertical. A consequential unrecognized state attaches the pack step and a sanitized, query-free failing snapshot to the error; the hosted session pauses that exact capability/version before profile release or submit and persists its digest for replay-bound re-promotion. API admission derives provider/capability identity, supervised promotion, currencies, and room/night ceilings from that same generated pack manifest; enabled confirmed action IDs/boundaries and the disclosure origin/purpose/field set are also manifest-derived, so the INR-only and guest-profile live-effect boundaries are not duplicated as server prose. After the disclosure grant is consumed, a Firestore transaction consumes and erases the encrypted profile envelope exactly once and persists only a value-free receipt. Checkout navigation, multi-field disclosure, and final submit are explicit in-flight states: stop is effective before them and cannot falsely report cancellation after one begins. The direct selector/action fallback is reachable only when `WINDOW_LEGACY_SESSION=1`; it remains a one-release rollback shim inside the lodging session. Deleting that fallback is gated on a supervised real-provider hosted run, not only intercepted fixtures.

Prepared-to-supervised evaluation uses a separate provider-neutral attended session, not a silently enabled production action. It accepts only a `prepared` pack whose sole contractual action remains disabled and whose guards declare both user presence and stop-before-submit. Before navigation, pack semantics must declare recognized details/confirmed states, one deterministic pattern-bound provider-reference extraction, one exact disclosure and final action, a final binding with identity and money authority, identity-bearing success proof, a safe exact target URL, and well-typed inputs for every final/proof cross-check. Pack data must also bind every disclosed profile field to one exact control. An expiring broker first returns only an opaque handle, field names, scope, and salted binding; after the disclosure challenge is consumed it releases the exact purpose/origin/action-bound values once and returns a value-free receipt. The session creates separate digest/nonce/opaque-profile-bound one-use challenges for disclosure and commitment, commits a disclosure checkpoint before the first field is filled, revalidates exact date/time/duration/timezone/free facts, creates a stable one-attempt effect, commits it through an atomic private file-and-directory-fsynced store before the click, strips URL query material from persisted evidence, and accepts success only with the pack-declared provider reference plus exact appointment date/timezone proof. A post-click mismatch is `unknown`; it is never retried. This harness can produce promotion evidence, but it does not change the checked-in pack level or ordinary runtime enablement.

### Model extraction boundary

Gemini/Vertex is an untrusted semantic and extraction worker. `services/extraction-broker/` accepts only schema-valid, sanitized snapshot envelopes through an exact loopback bearer/origin boundary, calls Vertex `generateContent` with temperature zero and a strict response schema, hard-normalizes the result, and falls back deterministically when unavailable. Shadow output may create disagreement evidence and non-load-bearing annotations; it cannot enter grant material. Static verification rejects `llm_fallback` authority fields, and runtime assertions reject tagged LLM/shadow facts before checkout or final-confirmation digests are built.

The Python `VertexSemanticInducer` has the same normalize-before-influence boundary. It can propose semantic IR and pack layers, but the ordinary compiler, verifier, quarantine, fixture replay, and promotion registry remain authoritative. A real long-tail induction run consumed a sanitized read-only snapshot envelope and proposed one exact selector-backed state/extraction layer; normalization discarded any selector absent from that envelope. Its semantic IR still landed in quarantine because it proposed unsupported effect/state vocabulary. A separate review accepted only the exact snapshot-backed project-grid anchor, rebuilt a read-only adapter with the reviewed effect vocabulary, passed static verification and its captured fixture replay, compiled a browser manifest, and registered it at `observed`. The shipped long-tail pack has no consequential runtime authority.

### 3. Opportunity evaluation and execution

```text
provider event or permitted poll
  → signed/captured observation
  → typed candidate and canonical deduplication
  → freshness and hard-constraint evaluation
  → soft-preference ranking (satisfied / unsatisfied / unverifiable per candidate)
  → policy decision
  → stable effect + exact signed grant
  → committed ledger/outbox checkpoint
  → privileged dispatch or user-presence wait
  → provider proof, definite failure, or unknown
  → reconciliation and servicing
  → ledger-derived receipt
```

Messages may be delivered more than once, so candidate and effect uniqueness is enforced transactionally. External side effects are made effectively-once through stable IDs, provider idempotency when available, and reconciliation—not by assuming the queue is exactly once.

## State machines

### Intent

```mermaid
stateDiagram-v2
    [*] --> Draft
    Draft --> AwaitingApproval
    AwaitingApproval --> Active
    Active --> Paused
    Paused --> Active
    Active --> Completed
    Active --> Expired
    Active --> Revoked
    Paused --> Revoked
    Paused --> Expired
```

Only the current version of an `Active` intent may begin a new effect.

### Adapter

```mermaid
stateDiagram-v2
    [*] --> Unsupported
    Unsupported --> Observed: safe structure
    Observed --> Prepared: fixture evidence
    Prepared --> Supervised: sandbox evidence
    Supervised --> BoundedAutonomous: fault + policy evidence
    BoundedAutonomous --> Serviced: servicing evidence
    Observed --> Paused
    Prepared --> Paused
    Supervised --> Paused
    BoundedAutonomous --> Paused
    Serviced --> Paused
    Paused --> Observed: newer release attests exact green replay + observed evidence
    Paused --> Prepared: newer release attests exact green replay + prepared evidence
    Paused --> Supervised: newer release attests exact green replay + supervised evidence
    Paused --> BoundedAutonomous: newer release attests exact green replay + fault/policy evidence
    Paused --> Serviced: newer release attests exact green replay + servicing evidence
    Paused --> Prohibited
```

### Effect

```mermaid
stateDiagram-v2
    [*] --> Proposed
    Proposed --> Authorized
    Proposed --> Denied
    Authorized --> AwaitingUser
    Authorized --> Dispatching
    AwaitingUser --> Dispatching: proof + revalidation
    AwaitingUser --> Expired
    Dispatching --> Succeeded: provider proof
    Dispatching --> DefiniteFailure
    Dispatching --> Unknown: timeout or contradiction
    Unknown --> Succeeded: reconciliation proof
    Unknown --> Retryable: non-commit proven
    Retryable --> Authorized: fresh grant
    Succeeded --> Servicing
    Servicing --> Closed
```

There is intentionally no direct `Unknown → Dispatching` transition.

## Policy and authority

The policy decision is default deny. It evaluates at least:

- principal, intent ID/version/status, approved digest, and expiry;
- provider capability status, permission review, adapter digest, and promotion;
- exact action, resource, recipient, amount/liability bounds, and occurrence count;
- candidate and context freshness;
- prior logical effects and stop conditions;
- confirmation or principal-presence requirements;
- kill switches, revocation, drift, and incident state.

Confirmation binds a nonce to the effect digest. After confirmation the workflow reloads authoritative state, refreshes expiring facts, reruns policy, and issues a new short-lived grant. “Yes” cannot authorize changed parameters.

Rehearsal uses the same intent, evaluator, policy request, workflow template, and planned-effect digest, but a simulator-only connector and effect sink. It can never mint a production grant.

## Broker and secret boundary

The model, observer, evaluator, general workflow state, and normal logs see opaque handles only.

- **Profile broker:** releases specific provenance-bearing claims to one origin/purpose/effect for a limited time and use count.
- **Credential broker:** stores reusable secrets separately and mints exact one-purpose bindings; revocation destroys access.
- **Account broker:** prevents duplicate accounts, binds terms and recovery ownership, and distinguishes marketing/social/legal choices from ordinary setup.
- **Payment broker:** accepts provider/network tokens rather than raw card or bank data; enforces merchant origin, currency, quote and terms digests, per-effect and aggregate caps, recurrence, deposit, and contingent exposure.
- **Presence broker:** checkpoints OTP, passkey, CAPTCHA, 3DS, bank-app, biometric, signature, attestation, interview, or physical handoff state without persisting the secret challenge value.

A conditional provider challenge resumes through reconciliation after the user completes it. The original effect is not dispatched a second time.

## Failure semantics

| Failure or ambiguity | Required behavior |
|---|---|
| Invalid webhook signature or evidence reference | Reject the observation and create no candidate. |
| Required fact missing or stale | Mark ineligible/needs refresh; never guess. |
| Rate limit | Respect provider policy and back off without changing truth. |
| Candidate expires in queue | Revalidate or skip. |
| Schema, origin, state-recognition, or terms drift | Pause that capability version and enumerate affected intents. |
| Provider access review expires | Disable new observation/action until reviewed. |
| Policy, ledger, signer, or broker unavailable | Deny or pause before external effect. |
| User revokes or provider is paused before dispatch | Deny at the final execution gate. |
| Required user gate | Persist a wait; resume only with proof and fresh policy. |
| Conditional live gate | Checkpoint the started effect and reconcile after completion; do not redispatch. |
| Timeout after possible commit | Set `unknown`; reconcile provider state; retry only after proven non-commit with a fresh grant. |
| Provider evidence contradicts response/UI | Keep `unknown`, preserve safe options, and report uncertainty. |
| Notification failure | Retry notification independently; never roll back or repeat the provider effect. |

## Product capability strategy

The architecture may use observation and qualification internally, but the product outcome is completed execution or an explicit fail-closed result. Notifications are reserved for required user-presence interventions, material failures, and receipts; they are not a substitute for fulfillment.

| Product mode | Capability requirement | Typical result |
|---|---|---|
| Discover/qualify | Evidence-backed opportunity pattern and applicability | Internally identify a capability eligible for activation. |
| Observe | Current permitted source and observation adapter | Produce typed candidates for an active intent; not a delivered alert product. |
| Principal handoff | Typed non-delegable gate | Ask only for the required user act, then autonomously resume the same effect. |
| Hold/confirm | Verified reversible capability and release/expiry semantics | Secure an option and ask at the commitment boundary. |
| Bounded action | Production permission, promoted adapter, exact grant, executor, reconciler, and proof | Perform one limited effect and issue a receipt. |
| Serviced action | All bounded-action requirements plus cancellation/refund/renewal/dispute paths | Maintain the case beyond initial success. |

No vertical is the product. Domain registration, host-authorized scheduling, commerce, applications, reservations, and safe replacement are evaluation families for the same generalized runtime. A convincing generality test spans multiple effect shapes: an irreversible capped action, a reversible booking/hold, a principal-gated flow, and a multi-step serviced case.

## Reference production deployment

The logical architecture is cloud-neutral. A production deployment can map it as follows:

| Concern | Production shape |
|---|---|
| Capture/review APIs, compiler, registry, evaluator, policy, receipts | Separately identified stateless services |
| Authoritative state and uniqueness | Transactional relational database with outbox/inbox patterns |
| Event delivery | At-least-once event bus with idempotent consumers |
| Provider polling | Per-provider rate/concurrency queues |
| Durable cases and human waits | Versioned durable workflow engine or equivalent persisted case workers |
| Profile/account/payment/credential brokers | Private least-privilege services with separate identities |
| Secrets and grant signing | Managed secret store, envelope encryption/KMS, and non-exportable signing keys |
| Evidence | Content-addressed encrypted object storage with retention and redaction metadata |
| Product projections | Rebuildable read models for active state, interventions, and receipts |
| Operations | Capability-scoped telemetry, kill switches, affected-intent queries, and incident runbooks |

The current repository implements a local SQLite/WAL and in-memory-secret reference slice. It is not the production topology.

## Repository implementation map

| Architecture component | Current implementation |
|---|---|
| Shared semantic and adapter contracts | `src/tbd_agent/models.py` |
| Canonical digests, stable IDs, timestamps | `src/tbd_agent/canonical.py` |
| Deterministic and Vertex semantic induction plus adapter compilation | `src/tbd_agent/induction.py`, `src/tbd_agent/llm_inducer.py`, and `scripts/run_vertex_induction.py` |
| Verified adapter to browser-manifest compilation | `src/tbd_agent/browser_manifest.py` |
| Typed effect registry and exact grants | `src/tbd_agent/effects.py` |
| Static/replay verification, quarantine, promotion, pause | `src/tbd_agent/verification.py` |
| Coalesced website observation, adaptive scheduling, provider rate governance, and observation outbox | `src/tbd_agent/fetch_transport.py` and `src/tbd_agent/observation_gateway.py` |
| Durable case, event ledger, outbox, waits, reconciliation, receipts | `src/tbd_agent/case_engine.py` |
| Profile, credential, account, payment, readiness, intervention brokers | `src/tbd_agent/brokers.py` |
| Run-bound email aliases, Gmail/fake transports, confirmation parsing, relay, and Firestore evidence | `src/tbd_agent/email_broker.py` and `src/tbd_agent/mail_service.py` |
| Purpose-bound ProfileVault plus email-alias disclosure and loopback privileged service | `src/tbd_agent/guest_disclosure.py` and `src/tbd_agent/guest_broker_service.py` |
| Local persistence helper | `src/tbd_agent/database.py` |
| Architecture evaluation corpus | `evals/architecture_cases.yaml` |
| Runtime verification | `tests/` and `scripts/audit_runtime_foundation.py` |
| Voice/text capture, contract review, execution trace, receipts | `web/app/page.tsx` |
| Artifact-driven multi-capability product contract, vertical schemas, promotion levels, rehearsals, and unknown-site quarantine | `web/lib/window-engine.ts` and `web/lib/verticals/` |
| Canonical site-pack and page-snapshot schemas | `packs/schemas/site-pack.schema.json` and `packs/schemas/page-snapshot.schema.json` |
| Checked-in provider packs, fixtures, and promotion data | `packs/booking.com/`, `packs/calendly.com/`, and `packs/kickstarter.com/` |
| Chrome-free pack recognition, extraction, cross-check, and step engine | `packs/runtime/` |
| Generic capability-scoped extension worker and content interpreter | `extension/background.js`, `extension/content/site-runtime.js`, and `extension/lib/capability-runtime.js` |
| Data-only extension pack projections | `extension/packs/booking.js` and `extension/packs/calendly.js` |
| Provider-neutral vertical evaluators | `extension/lib/verticals/lodging-core.js` and `extension/lib/verticals/scheduling-core.js` |
| Shared snapshot ABI, pack validation/projection, and primitive interpreter | `extension/lib/page-snapshot-core.js`, `extension/lib/site-pack-core.js`, and `extension/lib/pack-interpreter-core.js` |
| Browser-side durable logical effect and reconcile-before-retry state machine | `extension/lib/effect-core.js` |
| Generic exact principal-action challenge | `extension/lib/principal-action-core.js` |
| Provider-neutral UI reload recovery and terminal acknowledgement | `extension/lib/session-recovery-core.js` |
| Session-only guest profile and exact checkout authorization | `extension/lib/profile-core.js`, `extension/lib/authorization-core.js`, and `extension/options/` |
| Live real-profile disclosure and attended final-reservation authority | `extension/background.js`, `extension/lib/disclosure-core.js`, and `extension/lib/reservation-core.js` |
| Disabled opaque payment-binding/reconciliation scaffold | `extension/lib/payment-broker-core.js` |
| Dormant PII-free exact-effect reservation reconciliation | `extension/lib/reservation-reconciliation-core.js` |
| Dormant PII-free exact-reservation servicing observation | `extension/lib/reservation-servicing-core.js` |
| Vertex extraction shadow service, sanitizer, deterministic fallback, and disagreement log | `services/extraction-broker/` and `research/extraction-shadow/` |
| Hosted manifest policy, pack driver, vertical session dispatch, exact-failure-bound replay promotion and release-attestation production, one-use hosted/attended profile brokers, attended promotion session, durable checkpoint store, fixture recorder, and explicit one-release rollback shim | `deploy/booking-api/capability-policy.mjs`, `deploy/booking-api/pack-driver.mjs`, `deploy/booking-api/replay-promotion.mjs`, `scripts/build_replay_attestation.mjs`, `deploy/booking-api/hosted-profile-release.mjs`, `deploy/booking-api/attended-profile-broker.mjs`, `deploy/booking-api/attended-pack-session.mjs`, `deploy/booking-api/durable-checkpoint-store.mjs`, `deploy/booking-api/browser-session.mjs`, `deploy/booking-api/lodging-session.mjs`, and `deploy/booking-api/fixture-recorder.mjs` |
| Durable web run projection | `web/app/api/runs/route.ts`, `web/db/schema.ts`, and `web/drizzle/` |
| Web, schema, parity, replay, no-imperative-site, worker, and intercepted browser checks | `web/tests/` and `extension/tests/` |
| Google Cloud deployment scaffold | `deploy/email-broker/` and `scripts/deploy_email_broker.sh` |

Implemented today in three data packs and two executable browser surfaces: Booking lodging at `supervised`, Calendly scheduling at `prepared`, and Kickstarter public project observation at `observed`. Booking and Calendly fixtures replay through the same recognizer/extraction interfaces and separate vertical evaluators; the long-tail pack replays through the generic extractor. The extension and hosted suites both run fully intercepted Booking flows through exact confirmation with zero real provider requests. A generic intercepted Calendly promotion candidate additionally proves exact disclosure, one checkpointed final submit, provider-reference/date/timezone proof, and proof-drift-to-unknown without contacting the provider; it does not promote the pack. A historical signed-out live check reached current `/book.html` guest details but failed closed on a reserved `.invalid` placeholder alias; that effect remains non-retryable.

The browser bridge is a capability registry plus a generic job/step protocol, not a provider singleton. Static content-script matches remain origin scoped, but site state, selectors, URL construction, controls, and receipt vocabulary come from pack data. A prepared capability may enter a live read/preparation path without gaining supervised effect authority: Calendly requires an exact contract-bound in-scope event URL, opens only that URL, and stops at `details_ready` because its final action remains disabled. After a separate explicit review, the Booking capability can fetch a one-use real-profile release from a bearer-protected loopback broker, fill only five exact guest fields, and use only the recognized non-final continuation. A second short-lived confirmation binds the exact final property, room, dates, total, cancellation exposure, payment timing, profile receipt, and provider proof; the safety kernel revalidates, commits one checkpoint, and can then press the recognized final control once. Saving a session profile grants no authority.

The guest-details recognizer no longer conflates the initial form, final review, and confirmation. It requires the exact `/book.html` route, property/amount/liability evidence, five required fields, and a non-final continuation; final review separately requires a final-review heading and exact final control; success separately requires a Booking confirmation state, exact property/amount, and provider reference. The intercepted flow proves all three states. The architecture forbids changing identity and retrying an ambiguous effect.

The browser capability runtime now mirrors the durable-case invariant at its external boundary: it records a stable logical effect, request/grant digests, and committed dispatch checkpoint before a hold-capable command. Identical provider success proof is idempotent. Any unrecognized post-dispatch state becomes `unknown`, never failure; it cannot dispatch again unless authoritative non-commit proof moves it to `retryable` and a fresh grant binds the unchanged request. Fully intercepted browser replays prove the recognized and drifted paths without contacting a provider, and the one authorized live navigation independently proved the same one-dispatch/no-retry invariant against current Booking state.

The extension session ledger is also the source for UI reload recovery. A provider-neutral recovery core selects only the newest unacknowledged job for the exact product tab inside a bounded age window, reconstructs its existing trace, candidates, effect state, and receipt, and never creates a new dispatch. Provider outcome evidence is deliberately structural and redacted: origin/path without query parameters, present field names without values, deterministic recognition booleans, and rejection reasons without page text. The web projection is revision-aware and upserts a later `unknown_live` or checkout-ready state over the same run's earlier preparation receipt. A terminal job is acknowledged only after its current projection is accepted; starting a separately authorized follow-up clears the intermediate acknowledgement so the new effect remains recoverable. A fixture that interrupts persistence and destroys the UI proves the same unknown effect returns after reload with one dispatch. Acknowledged, stale, future-dated, and other-tab jobs are not hydrated.

The live real-profile release composes `ProfileVault` claims with a revocable run-bound email alias in the same Firestore project used by the deployed Gmail service. Its receipt lists fields, purposes, bindings, and reasons without raw values. The final authority binds checkout/disclosure proofs, terms, exact liability, payment timing, stable effect, and a reconciliation method; the profile handle is removed after final success or ambiguity. Reconciliation and servicing accept opaque identifiers rather than raw identity. The payment scaffold validates an opaque intent/effect/category/ceiling binding but refuses resolution and never retries an unknown outcome. The final-reservation manifest action is attended and enabled; payment remains disabled.

A fully intercepted final-action browser fixture composes those dormant models with the checkout recognizer and effect state machine. It proves one release of the reviewed guest-field set, post-fill checkout revalidation, an exact explicit final challenge, a committed checkpoint before one fixture-only submit, provider-reference proof, idempotent duplicate proof, and rejection of another dispatch. A lost post-commit response becomes `unknown` and an exact account lookup reconciles that same effect to success without another submit. The same proof then anchors an exact active-reservation servicing observation with bounded cancellation liability and no cancellation dispatch. The test performs zero real provider requests. It is promotion evidence only: it neither imports the cores into the live worker nor enables their manifest actions.

Verified adapter drafts can now be projected into the same browser manifest schema through `browser_manifest.py`. The compiler normalizes versioned capability/action identifiers and exact HTTPS origins, carries DOM predicates, extraction rules, steps, bindings, cross-checks, guards, brokers, and proof forward, and derives action enablement from authoritative promotion state. Observation stays available at `observed`; side effects remain disabled until the required promotion, and any adapter unknown, principal-only gate, unknown reversibility, missing effect, or non-agent actor prevents autonomous enablement. Generated commerce and appointment manifests register together in the JavaScript runtime. Three checked-in packs validate and replay, while the no-imperative-site gate proves provider hostnames remain confined to data/vertical artifacts. Consequential recognition drift records a bounded sanitized failing snapshot, structural recognition evidence, and its digest; pauses the exact capability/version; and blocks new runs. Re-promotion preserves the prior level only when a newer installed pack release attests the exact green report and failure digest, every report row binds the full fixture, and the report satisfies the complete level-specific evidence set.

The Python observation gateway is a deterministic reference slice of the watcher scheduler. Intent subscriptions coalesce on a stable provider/capability/resource/query key, so one public fetch serves all subscribers. Conditional validators or explicit feed surfaces provide the cheap change signal; a changed cheap signal is emitted with a typed `needs_render` escalation for the Node/extension layer rather than starting Chromium in Python. No-change widens a bounded, jittered interval; event windows tighten it. A persistent per-provider/source token bucket honors `Retry-After`, applies provider-wide cooldown, and pauses repeated hard limits without changing observed truth. Real HTTP is opt-in, body-capped, credential-free, and disabled in ordinary tests. IP rotation, residential proxies, fingerprint evasion, evaluation, grants, brokers, and effects are outside this component by design.

Not implemented: production operations for the observation gateway and extraction broker, dynamic extension host registration, deletion of the explicit hosted no-pack rollback shim, production credential/payment resolution, authoritative reconciliation/servicing plugins wired into the live `unknown → retryable` path, a production policy service, a real principal-presence channel, and broad production operations. The dormant reconciliation and servicing cores remain parameterized and tested by design; wiring them into the generic step graph is the next safety-kernel task. Real-provider promotion evidence is also incomplete: no new supervised hosted Booking run and no attended self-owned Calendly event were performed during this migration.

## Acceptance gates before real action

No unattended real-money capability may be enabled until all applicable gates are evidenced. The objective is not an impossible mathematical claim of zero external risk; it is near-zero unauthorized/duplicate action probability, enforceably bounded loss, immediate drift/revocation response, and honest uncertainty:

1. A committed target cohort understands and accepts the exact delegation model.
2. The provider permits the operation and has dated access, rate, pricing, terms, and regional evidence.
3. The adapter passes static checks, captured fixtures, sandbox observation/action, ambiguity, duplicate, drift, revocation, and kill-switch tests.
4. Every typed liability and principal-only boundary is represented in the contract and effect graph.
5. Provider commit can be reconciled after timeout without duplicate action.
6. Rehearsal and live dry-run produce identical eligibility, policy, and planned-effect digests.
7. No model or observation worker can reach credentials or production action tools.
8. Every success and non-success receipt is reconstructable from the ledger and evidence.
9. Cancellation, refund, renewal, dispute, or other servicing limitations are explicit.
10. Operations can pause one capability, stop queued work, identify affected cases, and recover without changing authority semantics.
11. Monetary exposure, effect count, provider scope, resource scope, and concurrency have independent hard ceilings outside model control.
12. The complete failure suite proves that invalid, stale, mutated, duplicated, revoked, drifted, or unprovable work produces no new effect.

## Recorded architecture decisions

- Build a generalized standing-intent product whose delivered value is autonomous execution across websites, using on-demand capability adapters rather than a fixed vertical or unrestricted browser agent.
- Select an adapter-first durable option engine over a general scheduled browser agent.
- Compile language into typed, versioned contracts; never execute prose directly.
- Keep a stable open semantic IR and an extensible but reviewed typed-effect registry.
- Enforce default-deny one-effect authority independently of models and webpages.
- Use durable cases, stable logical effects, outbox checkpoints, and reconciliation instead of whole-agent retries.
- Let provider evidence determine completion.
- Keep profile, account, payment, credentials, and user-presence behind privileged brokers.
- Quarantine unknown semantics and promote adapters only through evidence.
- Treat servicing as part of the transaction lifecycle, not postscript documentation.

These decisions should be changed in this file, with the reason and migration consequence, rather than by creating a parallel architecture document.
