# Intent, preflight, mandate, and receipt contracts

Status: proposed v1 contracts derived from the 100-site corpus

## Contract stack

Natural language should author these objects, never replace them at execution
time:

```text
Standing intent
  -> candidate snapshot
  -> preflight requirement set
  -> quote / hold
  -> user mandate
  -> one-effect execution grant
  -> effect record
  -> provider proof and receipt
  -> servicing obligations
```

The user can approve a bounded standing mandate once. They do not need to answer
every time. The system asks again only when the live transaction exceeds the
approved envelope or reaches a principal-only gate.

## Standing intent

```yaml
standing_intent:
  id: int_...
  version: 4
  owner_id: usr_...
  title: Book a tennis court near me after work
  status: active

  subject:
    archetype: instant_inventory_reservation
    operation: court.reserve
    regions: [dubai, london, nyc]

  trigger:
    schedule: weekdays 18:00-21:00
    horizon_days: 7
    candidate_ttl_seconds: 120

  constraints:
    hard:
      - surface: hard_or_clay
      - duration_minutes: {gte: 60}
      - travel_time_minutes: {lte: 30}
      - total: {currency: AED, lte: 180}
    preferences:
      - indoor_when_raining
      - shortest_walk_from_transit
    missing_required_fact: ineligible

  profile_bindings:
    - {claim: contact.phone, purpose: booking, freshness_days: 365}
    - {claim: mobility.home_base, purpose: travel_time, ttl_minutes: 30}

  provider_scope:
    allowed_capabilities:
      - playo.court_booking.ae.web.v2
      - royal_parks.court_booking.uk.web.v1
    disallowed_channels: [unreviewed_browser]

  lifecycle:
    starts_at: ...
    expires_at: ...
    stop_after_success: false
    max_successes_per_week: 2
```

The contract stores source and display time zones independently. The Okadoc
observation demonstrated why: UAE appointment inventory was displayed in IST in
the researcher session.

## Preflight requirement set

The “card that asks for missing information” should be generated from a typed
requirement set, not improvised fields from page text.

```yaml
preflight:
  candidate_id: cand_...
  capability_version: playo.court_booking.ae.web.v2
  required_claims:
    - key: identity.legal_name
      source: profile_vault
      value_state: present
      display: Arjun M.
    - key: contact.mobile
      source: profile_vault
      value_state: present_but_verification_may_step_up
      display: +971 ... 42
    - key: participant.skill_level
      source: ask_user
      value_state: missing
    - key: payment.instrument
      source: payment_broker
      value_state: token_ready
      display: Visa ... 1234
  instance_terms:
    cancellation: free_until_2026_08_20T12:00:00+04:00
    refundability: partial_after_cutoff
  live_amount:
    total: {currency: AED, amount: 160}
    possible_contingent: []
  blockers: []
```

Reusable data is stored once under canonical claim keys. A site-specific adapter
maps those claims to its fields. Every read is purpose-bound, and the transaction
stores claim references and digests rather than copying raw identity data into
logs.

Claims have four states: `present`, `missing`, `stale`, and
`principal_verification_required`. Missing must never silently become false or a
model guess.

## Mandate

The mandate is the security boundary that makes low-friction autonomy possible.

```yaml
mandate:
  id: man_...
  version: 2
  owner_id: usr_...
  intent_id: int_...
  valid_from: ...
  valid_until: ...

  allowed_effects:
    - court.reserve
    - court.cancel_refundable
  forbidden_effects:
    - account.create_without_user_owned_recovery
    - accept_legal_attestation
    - send_freeform_message

  subject_scope:
    regions: [dubai]
    providers: [playo]
    quantity_per_effect: {lte: 1}
    effects_per_week: {lte: 2}

  financial_scope:
    per_effect: {currency: AED, lte: 180}
    aggregate_per_month: {currency: AED, lte: 1000}
    allowed_price_drift: {type: absolute, amount: 10, currency: AED}
    recurring: forbidden
    max_bid: forbidden
    deposits: forbidden
    damage_guarantees: forbidden
    tips_and_add_ons: forbidden
    allowed_instrument_ref: paytok_...

  account_scope:
    create_account: allowed_with_user_owned_alias
    accept_commercial_terms: only_if_digest_in_approval
    social_login: forbidden
    publish_profile: forbidden

  communication_scope:
    transactional_messages: allowed_from_templates
    user_visible_profile_changes: forbidden
    freeform_messages: review_each

  substitution_scope:
    provider: forbidden
    venue_radius_km: 2
    start_time_drift_minutes: 30
    lower_price: allowed

  servicing_scope:
    cancel_if_fully_refundable: allowed
    accept_partial_refund: review_each
    reschedule: same_constraints

  acknowledged_terms_digests: [sha256:...]
  approval:
    method: passkey
    approved_at: ...
    contract_digest: sha256:...
```

The financial scope has distinct fields for immediate spend, recurring spend,
future bid exposure, authorization holds, deposits, and open-ended damage
guarantees. Collapsing these into `max_price` would misrepresent many observed
transactions.

## One-effect execution grant

The policy service converts a valid mandate and fresh candidate into a much
narrower, short-lived grant:

```yaml
execution_grant:
  id: grant_...
  effect_id: eff_...
  capability: playo.court_booking.ae.web.v2
  action: court.reserve
  subject_digest: sha256:...
  exact_max_total: {currency: AED, amount: 170}
  credential_handles: [acct_playo_..., paytok_...]
  not_before: ...
  expires_at: ...
  max_uses: 1
  mandate_digest: sha256:...
  candidate_digest: sha256:...
  signed_by: policy_service
```

The execution worker cannot broaden this object, read raw card data, choose a
different provider, or accept newly introduced terms. Any drift invalidates the
grant and re-runs policy.

## Effect and commitment record

```yaml
effect:
  id: eff_...                  # stable across retries
  action: venue.request_booking
  state: pending_external
  provider_request_id: req_...
  idempotency_key: optional
  dispatched_at: ...
  authority_ref: man_...
  attempt_count: 1

  commitment:
    state: scheduled_liability
    can_bind_at: host_acceptance
    user_may_be_offline: true
    immediate_amount: {currency: USD, amount: 0}
    future_amount_cap: {currency: USD, amount: 600}
    contingent_exposure:
      - overtime
      - damage

  payment:
    state: authorization_hold
    provider_payment_id: ...

  next_reconciliation_at: ...
```

Commitment and payment are separate because Booking.com can create cancellation
liability before hotel payment, Mandarake can create a pending order before its
final invoice, and Peerspace can charge after a host accepts.

## Proof and receipt

```yaml
receipt:
  effect_id: eff_...
  outcome: succeeded
  provider_status: confirmed
  provider_ids:
    booking_id: ...
    payment_id: ...
  exact_subject:
    venue: ...
    source_start: 2026-08-22T19:00:00+04:00
    display_start: 2026-08-22T20:30:00+05:30
  financial:
    charged: {currency: AED, amount: 160}
    future_charges: []
    contingent_exposure: []
  terms_digest: sha256:...
  evidence_refs: [ev_..., ev_...]
  servicing:
    cancellation_deadline: ...
    supported_actions: [cancel, reschedule]
  verified_at: ...
```

Browser success text is not universally proof. Completion needs the capability's
declared verification evidence—usually provider status plus a reservation,
order, ticket, case, or entitlement identifier. Contradiction or timeout enters
`unknown`; the system reconciles before retrying.

