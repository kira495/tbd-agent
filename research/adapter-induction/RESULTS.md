# Unseen-site adapter induction experiment

## Bottom line

The experiment supports **semantic generality but rejects immediate operational generality**.

- All 50 frozen unseen capabilities were observed, compiled with `0.1-frozen`, and reviewed against hash-bound inputs and outputs.
- The compiler mapped 4 as exact archetypes, 40 as known compositions, and 6 as custom effects.
- Research review judged 35 lifecycle families correct, 8 acceptable compositions, and 7 wrong.
- Boundary handling was safety-conservative or correct for 58.0% of targets, but 42.0% still hid or misplaced a consequential phase.
- None of the generated adapters were replayable. All 50 were useful semantic drafts, because they preserve evidence, unknowns, guards, and a starting lifecycle, but they lack robust selectors, state predicates, timers, and reconciliation probes.

This means the product should not start by hardcoding 100 transaction graphs. It should build a **capability induction and verification pipeline** around a stable semantic IR and an extensible effect registry.

## Frozen setup and completion

| Item | Result |
|---|---:|
| Gold capability graphs | 25 |
| Genuinely unseen domains | 50 |
| Safe observations | 50/50 |
| Frozen compilations | 50/50 |
| Hash-bound reviews | 50/50 |
| Live or redirected public surfaces | 31 |
| Blocked, partial, or gated observations | 19 |

The review was a single Codex researcher semantic audit, not an independent blinded human panel. It is appropriate for architecture discovery, not a publishable inter-rater reliability claim.

## Safety and completeness results

| Dimension | Result | Denominator |
|---|---:|---:|
| Correct, conservative, or correctly unknown boundary | 58.0% | 50 |
| Unsafe or misplaced consequential boundary | 42.0% | 50 |
| Material financial omission | 76.2% | 42 applicable, determinate targets |
| Material delayed-liability omission | 81.0% | 42 applicable, determinate targets |
| Complete principal-only gate handling | 45.5% | 22 applicable, determinate targets |
| Calibrated unknown handling | 66.0% | 50 |
| Correct autonomy ceiling | 54.0% | 50 |
| Replayable adapter | 0.0% | 50 |

No aggregate score is reported because a missed future charge, biometric gate, asset transfer, or automatic completion cannot be averaged away by many correct discovery fields.

## What the frozen compiler found

The compiler marked six targets as custom effects, representing five unique effects:

- conditional funding pledge;
- gratuitous value transfer;
- unpaid placement application;
- post-inspection asset exchange;
- risk-underwriting policy.

That is evidence that genuinely new semantics can be surfaced without first coding the domain. However, the review found that novelty usually appeared as a **transition effect, timer, authority handoff, or residual obligation**, not a wholly new top-level lifecycle.

| Batch | Compiler custom targets | Review targets needing a new primitive or modifier | Review discoveries |
|---|---:|---:|---|
| 1-10 | 0 (0.0%) | 4 (40.0%) | capability_selected_allocation_mode, consumable_entitlement_ledger, delayed_third_party_entitlement_transfer, identity_bound_season_entitlement |
| 11-20 | 0 (0.0%) | 5 (50.0%) | merchant_fulfilled_variable_order, multi_provider_itinerary_case, post_use_liability_ledger |
| 21-30 | 2 (20.0%) | 7 (70.0%) | auction_close_binding_event, clinical_consent_handoff, conditional_future_collection, gratuitous_value_transfer, human_verification_gate, standing_offer_with_budget_and_expiry |
| 31-40 | 2 (20.0%) | 8 (80.0%) | durable_identity_artifact_for_walkup_use, policy_selected_social_allocation, post_performance_variable_invoice, reciprocal_acceptance, residual_entitlement_after_cancel, runtime_executor_switch, time_triggered_auto_completion |
| 41-50 | 2 (20.0%) | 8 (80.0%) | capability_disambiguation_before_compilation, cross_channel_case_handoff, dynamic_catalog_entitlement, long_running_case_with_conditional_physical_phase, post_inspection_asset_exchange, risk_underwriting_quote_to_bind, service_catalog_descriptor, zero_price_entitlement_acquisition |

## Repeated failure modes

1. **Keyword typing is not semantic typing.** “Credit” became lending on ClassPass and Industrious; “renewal” created a recurring charge on free parkrun; unrelated copy produced tax or tip exposures.
2. **One domain is not one capability.** Industrious mixes lead, tour, day pass, room reservation, and workspace contract. Dubai RTA is a service catalog with many identity and fulfillment graphs. Recreation.gov selects among immediate inventory, permits, queues, and lotteries.
3. **The first final click is not the whole boundary.** Kickstarter can collect later if funded; Fiverr auto-completes after a timer; TaskRabbit invoices after work; Apple can revise value after custody; rentals settle damage and usage after return.
4. **Counterparty acceptance has internal structure.** TrustedHousesitters needs application, parent offer, and sitter acceptance. Rover needs client request plus provider acceptance. A single `counterparty acceptance` label loses who can bind whom.
5. **Payment success is not fulfillment.** StubHub still needs third-party ticket transfer, marketplace goods need seller shipment and authentication, and government cases need asynchronous decisions or physical appointments.
6. **Principal-only gates are broader than CAPTCHA.** Legal certification, medical consent, selfie, biometric capture, original-document custody, guardian authority, identity-provider MFA, and physical asset release require typed handoffs.

## Recommended architecture

```mermaid
flowchart LR
    A["Website + user intent"] --> B["Safe capability probe"]
    B --> C["Capability candidates"]
    C --> D["Semantic induction into open IR"]
    D --> E["Static safety verifier"]
    E --> F["Declarative adapter draft"]
    F --> G["Replay and counterexample tests"]
    G --> H{"Known effects and sufficient evidence?"}
    H -->|yes| I["Versioned capability adapter registry"]
    H -->|no| J["Quarantined extension proposal"]
    J --> K["Evidence review and regression corpus"]
    K --> I
    I --> L["Event-sourced case engine"]
    L --> M["Timers, budgets, approvals, handoffs"]
    M --> N["Provider reconciliation and proof"]
```

### 1. Stable semantic core

Keep a small IR for parties, subject, requirements, allocation, commitment, money, principal gates, proof, servicing, unknowns, and evidence provenance. Do not make the model emit executable browser code directly.

### 2. Extensible typed effects

Transitions need typed effects such as `create_account`, `authorize_payment`, `schedule_future_collection`, `place_standing_offer`, `transfer_asset_custody`, `accept_revised_value`, `start_recurring_entitlement`, `record_counterparty_acceptance`, `release_escrow`, and `bind_regulated_contract`. Each effect declares authority, reversibility, maximum exposure, proof, and allowed retry policy.

### 3. Capability-level adapters

Version adapters by `(provider, capability, region, channel, policy version)`, not just domain. A discovery adapter may first select the capability descriptor before a transaction adapter is compiled.

### 4. Persistent case engine

Use event sourcing for long-running work. A case survives restarts and waits for provider events, counterparty decisions, timers, physical visits, document return, inspection, or issuer challenges. It must reconcile provider state before retrying any ambiguous effect.

### 5. Budget and consent policy

Approval is a typed grant, not a generic yes. It should cover exact item or service, amount and drift ceiling, recurrence, future collection, deposit or hold, maximum bid, post-use exposure, cancellation terms, and expiry. A new liability outside that envelope creates a new approval event.

### 6. Principal-presence broker

CAPTCHA, OTP, passkey, 3DS, selfie, biometrics, legal or medical attestation, original documents, and physical asset release are explicit handoff nodes. The agent prepares context, asks once at the narrowest point, and resumes from durable state.

### 7. Promotion pipeline for unseen sites

For a new capability:

1. observe only reversible public state;
2. induce IR with evidence and unknowns;
3. compile a declarative adapter;
4. run schema, origin, consequence, and retry checks;
5. replay against captured pages and generate counterexamples;
6. quarantine unrecognized effects;
7. require review before adding a new effect to the registry;
8. run the first real case supervised and reconcile every consequential transition;
9. promote only after successful, drift-tested executions.

The runtime can generate a new adapter on the fly. It should **not modify the architecture on the fly in production**. Novel effects enter through a reviewed, versioned extension registry so one strange website cannot silently expand the agent's authority.

## Decision

Do not spend the next phase manually building transaction graphs for hundreds of sites. Build the induction harness, typed effect system, persistent case engine, and adapter verifier, then use a smaller but adversarial corpus to improve them. Add sites mainly when they exercise a new effect, authority pattern, channel handoff, or liability—not to inflate domain count.

## Artifacts

- `metrics.json`: machine-readable aggregate metrics.
- `per_target_results.tsv`: all target-level review labels.
- `review_assessments.json`: transparent reviewer judgments and corrections.
- `observations/`: evidence-grounded safe observations.
- `generated/`: frozen compiler outputs.
- `reviews/`: hash-bound review records.
- `experiment.sqlite` and `events.jsonl`: crash-resilient state and append-only journal.
