# Execution adapter archetypes

Status: synthesis from the 100-site Execution Coverage Atlas

## The unit of integration

The correct unit is a **versioned provider capability**, not a website and not a
general browser session.

- One website can expose several incompatible capabilities. Nintendo combines
  account-bound digital licenses, shipped physical goods, and recurring
  memberships.
- One brand can route to several downstream systems. JR East routes purchase to
  Eki-net; Aster routes appointment execution to myAster; Rusutsu separates
  hotel, pass, and lesson systems.
- Different websites can implement the same commitment machine. Eat App and a
  guest-capable venue reservation share more execution semantics than Eat App
  and food delivery on the same restaurant domain.

The registry key should therefore look like:

```text
provider + capability + region + channel + version
```

For example, `peerspace.booking_request.us.web.v3` and
`peerspace.instant_book.us.web.v2` are separate capabilities because acceptance,
charging, cancellation, and reconciliation differ.

## Eleven reusable archetypes

| Archetype | Typical sites in the sample | Binding event | Special state or liability | Required proof |
|---|---|---|---|---|
| Observe / notify | blocked or discovery-only surfaces, price and slot monitoring | none | freshness and false-positive risk | current provider observation |
| Account bootstrap | SmartEX, Strava, most subscriptions and marketplaces | account creation and terms acceptance | duplicate account, recovery ownership, social visibility, eligibility | verified account ID controlled by user |
| Instant inventory reservation | tickets, courts, dining, day workspace, medical slots | confirmation or payment submission | expiring inventory hold, quantity defaults, timezone, cancellation | reservation ID plus current provider status |
| Counterparty request | Airbnb, Hot Pepper request reservations, Peerspace requests, host/community requests | request submission; a later acceptance may bind or charge | pending state can become a commitment while user is offline | request ID, acceptance state, charge state |
| Physical order | Amazon, Flipkart, Noon, Rakuten, Walmart | Place Order | seller, destination, landed cost, substitutions, returns, delivery | order ID, amount, seller, fulfillment status |
| Travel itinerary | IRCTC, Emirates, JR East, Trainline, Amtrak | ticket issuance or reservation confirmation | named traveler, fare rules, passport/railcard, schedule changes | ticket/PNR plus traveler and itinerary match |
| Auction / offer | eBay, Catawiki, Whatnot, Heritage, Mandarake | bid, max bid, binding offer, or delayed invoice | future spend, premiums, shipping, app-only/KYC, auction result | bid/offer ID, outcome, invoice and landed total |
| Subscription / trial | Spotify, Netflix, Skillshare, Coursera, Crunchyroll | trial or membership activation | scheduled future charge, eligibility, household rules, cancellation effect | entitlement plus next-charge schedule |
| Account-bound digital license | Steam, PlayStation Store, Nintendo digital | license purchase | region, device, edition, DLC dependency, consumption-sensitive refund | library entitlement and exact SKU/region |
| Regulated application / case | VFS, BLS, ICP, GDRFA, Japan eVISA, passports, DMV | legal submission, payment, or document handoff | attestations, identity, biometrics, signatures, custody, agency decision | case ID plus authoritative status |
| Contractual or contingent-liability service | office memberships, legal addresses, venue events, finance/BNPL | signed agreement or booking with deposit/damage exposure | recurring term, insurance, deposits, overtime, damage, credit | executed agreement plus liability schedule |

Social actions form an additional **visibility and communication overlay** across
several archetypes. RSVP, joining a group, publishing a trip, messaging a host,
and exposing activity/location are different effects even when no money moves.

Health forms a **sensitive eligibility overlay** on inventory reservation. The
slot mechanism is familiar, but patient/proxy identity, insurer plan, provider
licensing, urgency, and clinical consent prohibit treating it as ordinary
dining inventory.

## Common capability lifecycle

Not every adapter uses every phase, but every adapter maps its provider flow to
this common vocabulary:

```mermaid
stateDiagram-v2
  [*] --> Observed
  Observed --> PreflightRequired
  PreflightRequired --> Ready
  Ready --> Quoted
  Quoted --> Held
  Quoted --> ApprovalRequired
  Held --> ApprovalRequired
  ApprovalRequired --> Authorized
  Authorized --> Dispatching
  Dispatching --> PendingExternal
  Dispatching --> Succeeded
  Dispatching --> Unknown
  PendingExternal --> Succeeded
  PendingExternal --> Declined
  PendingExternal --> Unknown
  Unknown --> ReconciledSucceeded
  Unknown --> ReconciledFailed
  Succeeded --> Servicing
  ReconciledSucceeded --> Servicing
  Servicing --> Cancelled
  Servicing --> Refunded
  Servicing --> Completed
```

Two extra states are essential:

- `committed_unpaid`: the user is liable but payment is deferred, as with some
  marketplace orders or pay-at-property bookings.
- `scheduled_liability`: a future charge can occur without another user action,
  as with trials, subscriptions, accepted requests, and maximum bids.

This is why a payment ledger alone cannot represent what the agent has done.

## Required adapter manifest

Each capability adapter must declare all of the following before it can be
promoted beyond observation:

```yaml
provider_capability:
  id: peerspace.booking_request.us.web
  version: 3
  access:
    channel: web                 # official_api | partner_api | web | app
    status: observation_only     # sandbox | supervised | production | paused
    allowed_hosts: [peerspace.com]
    policy_review_expires_at: 2026-11-01T00:00:00Z

  effect:
    class: counterparty_request
    operation: venue.request_booking
    input_schema: venue_booking_request_v2
    idempotency: reconcile_before_retry
    binding_event: host_acceptance
    can_bind_while_user_offline: true
    can_charge_while_user_offline: true

  prerequisites:
    account: required
    profile_claims: [legal_name, email, phone]
    additional: [event_type, guest_count, host_rules, insurance]
    user_presence_gates: [captcha, otp, identity_challenge]

  quote:
    ttl_seconds: provider_reported
    required_components: [base, fees, taxes, add_ons]
    contingent_components: [overtime, damage_deposit]

  authorization:
    mandate_schema: venue_booking_mandate_v2
    terms_digest_required: true
    confirmation_modes: [exact_effect, bounded_standing]

  proof:
    initial: [provider_request_id]
    committed: [provider_booking_id, provider_status]
    financial: [charge_or_authorization_status]
    reconciliation: booking_lookup_v2

  servicing:
    operations: [message_host, add_guest, cancel, dispute_damage]
    cancellation_policy_is_instance_specific: true
```

## Promotion levels

Coverage must be reported per capability, never as a binary claim that a site is
“supported.”

1. `observed`: current public facts can be read.
2. `prepared`: the agent can produce a complete preflight package.
3. `supervised`: a human is present for the final provider interaction.
4. `bounded_autonomous`: the capability can execute inside a signed mandate.
5. `serviced`: cancellation, refund, reschedule, delivery, or dispute is also
   supported.

A capability cannot be called autonomous if it can purchase but cannot determine
whether a timeout committed, or if it cannot service the resulting obligation.

