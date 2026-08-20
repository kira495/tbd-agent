# Execution Coverage Atlas — findings

Generated: 2026-08-17

## Research result

The corpus contains exactly 100 current website assessments across 13 categories
and six region groupings. Every target has a structured record; the canonical
SQLite database contains 100 assessments and 155 evidence entries.

| Evidence depth | Sites | Meaning |
|---|---:|---|
| `commit_ready` | 35 | flow observed to the last safe pre-effect boundary or equivalent current first-party semantics established |
| `flow` / `flow_surface` | 44 | material flow stages observed but not the complete pre-commit sequence |
| `surface` | 16 | public action entry and relevant controls observed |
| limited/blocked | 5 | block, account gate, or discovery-only outcome is itself recorded |

Of the evidence entries, 143 are live-browser observations and 12 supplement the
flow with current official provider documentation. Research stopped before
account creation, personal-data transmission, CAPTCHA solving, purchases,
bookings, bids, applications, or legal acceptance.

Depth is an observation measure, not an autonomy score. A `commit_ready` record
still needs permission, credentials, typed semantics, proof, and a servicing
path before production execution.

## Sample coverage

| Category | Sites | Category | Sites |
|---|---:|---|---:|
| Events | 10 | Sports/activity | 10 |
| Travel | 10 | Retail | 10 |
| Collectibles | 10 | Dining | 8 |
| Health | 8 | Community | 8 |
| Government/admin | 8 | Education | 6 |
| Workspace | 6 | Digital subscriptions | 3 |
| Digital goods | 3 |  |  |

| Region grouping | Sites |
|---|---:|
| Global/cross-region | 27 |
| Japan | 19 |
| New York City / US-local | 16 |
| UAE | 13 |
| London / UK-local | 13 |
| India | 12 |

The target set is deliberately stratified, not a popularity estimate. It tests
the user's regions and interests while adding high-value counterexamples:
auctions, health, visas, government identity, social actions, offices, education
trials, and digital licenses.

## Twelve conclusions

### 1. Website is not the adapter boundary

The minimum reusable unit is a versioned provider capability. Brands frequently
route to downstream systems, and one store can expose digital, physical,
subscription, finance, and service-appointment transactions with incompatible
semantics.

### 2. Account creation is already an external effect

It can accept terms, publish identity, trigger marketing, create recovery risk,
or invalidate an older identity. It needs duplicate detection, a user-owned
recovery address, consent digests, idempotency, verification, and a receipt.
“Fill signup form” is not a harmless prelude.

### 3. Payment and commitment are different ledgers

Several flows create obligations before or after the visible payment moment:

- Booking.com can confirm a pay-at-property stay with cancellation liability.
- Hot Pepper requests become confirmed only after restaurant acceptance.
- Peerspace can charge in full when a host later accepts.
- Mandarake can create a pending order before availability and shipping produce
  a final invoice.
- A maximum bid authorizes future spend without an immediate charge.
- A free trial schedules a future charge while today's amount is zero.

The system must track `commitment_state`, `payment_state`, and
`servicing_state` independently.

### 4. The final total is not one number

Base price, tax, fees, shipping, premium, insurance, tip, deposit, damage
guarantee, renewal, overtime, and landed cost have different certainty and
authorization meanings. A single `max_price` field cannot safely cover them.

### 5. Provider defaults must not become user intent

Observed pages supplied defaults such as ticket quantity, adult count, date,
country, and product option. An agent can read them but cannot treat them as the
user's choice. Every behavior-affecting default must either match a typed
constraint or become a missing preflight field.

### 6. Region affects more than currency

Region changes catalog, seller and shipping eligibility, account identity,
phone/card requirements, payment methods, refund rules, tax, app/web channel,
and even whether a visible lot can be purchased. Timezone also needs two fields:
source timezone and user display timezone. Okadoc visibly converted UAE slots to
the researcher's IST session.

### 7. Pending counterparty actions are scheduled liabilities

A request is not simply “not yet booked.” The user may be offline when a host,
restaurant, seller, or institution accepts, charges, or advances it. The mandate
must state whether later acceptance may bind and how long the request may remain
live.

### 8. Auctions require a separate authority primitive

Maximum bid, live bid, offer, buy-now, auction premium, delayed invoice, local
pickup/shipping, authenticity, and KYC cannot be represented by retail checkout.
`max_bid` is a durable future-spend authorization and landed-cost cap.

### 9. Trials and subscriptions require future-state review

The approval must show the first future charge, normal renewal amount, cadence,
eligibility, cancellation deadline, and the effect of cancellation on current
access. “Free” describes today's charge, not the obligation.

### 10. Regulated flows contain principal-only boundaries

The agent can classify eligibility, collect requirements, prepare fields, check
photos, monitor slots, book appointments under mandate, and track cases. It
cannot truthfully replace the person for biometrics, liveness, signatures,
medical consent, interviews, original-document custody, or personal legal
attestations unless the provider and law expose an explicit representative path.

### 11. Success is provider state, not a click

A UI success message, HTTP response, email, bank authorization, and provider
account status can disagree. A timeout after submit is `unknown`. The agent must
reconcile using provider IDs and status before retrying; otherwise “autonomy” can
create duplicate bookings, bids, orders, or applications.

### 12. Servicing is part of execution

The transaction is not finished at checkout. Cancellation, rescheduling,
renewal, returns, delivery, refunds, host communication, ticket access,
application review, overtime, damage, and disputes are part of the same durable
workflow. An adapter without servicing support should advertise that limitation.

## Domain-specific findings

### Tickets, sports, dining, and workspace

These mostly reuse expiring inventory, quote/hold, party/participant, policy,
payment, and confirmation primitives. The exceptions matter: request inventory,
membership-only access, insurance, guest lists, damage exposure, and workspace
contracts create higher ceilings than an ordinary reservation.

### Travel

The executable subject is an itinerary plus named traveler, product/fare rules,
documents, regional channel, and post-booking obligations. A search result is
not a stable quote. Accounts may themselves be consequential, and product
families on the same brand need separate adapters.

### Retail and collectibles

Retail needs offer/seller, variant, destination, fulfillment, optional service,
returns, and landed-cost normalization. Collectibles add provenance claims,
condition, authenticity uncertainty, premiums, future bids, branch-specific
availability, specialist shipping, and high-value KYC. Platform, expert, seller,
certificate, and image claims must retain separate provenance.

### Health

Appointment inventory is reusable, but it is gated by patient/proxy identity,
provider jurisdiction, insurer and exact plan, visit mode, consent, and clinical
urgency. The recommendation layer cannot silently make a clinical routing
decision, and sensitive health facts must not leak into general profile matching.

### Community

RSVP, paid admission, actual attendance, group membership, profile publication,
and messaging are different effects. Social visibility and communication consent
are first-class even when no money moves. A matching product such as Timeleft
also creates venue-spend uncertainty after the booking itself.

### Government/admin

The system can provide substantial value before the legal boundary: eligibility
classification, document readiness, photo checks, slot monitoring, field mapping,
appointment booking, fee preparation, and case tracking. Country-pair and
service-type semantics are more useful than one generic VFS/BLS adapter.

### Education and digital products

Course purchase, subscription, certificate upgrade, degree application, gift,
and assessment are distinct. The agent must never complete academic work or
identity checks for the user. Digital game purchases add account region, hardware,
edition/DLC dependencies, and refund conditions that can change after download,
play, consumption, modification, or transfer.

## Architecture implication

The product should keep these objects separate:

```text
user goal
  != provider candidate
  != required personal claims
  != account credential
  != payment instrument
  != user mandate
  != provider commitment
  != payment event
  != proof of success
  != remaining service obligation
```

The detailed system design is in [EXECUTION_ARCHITECTURE.md](EXECUTION_ARCHITECTURE.md),
the reusable machines are in [ADAPTER_ARCHETYPES.md](ADAPTER_ARCHETYPES.md), and
the typed objects are in [CONTRACTS.md](CONTRACTS.md).

## What this research does not establish

- It does not establish that a provider permits automated transaction execution.
- It does not claim API availability merely because a web flow was observable.
- It does not test authenticated, identity-verified, paid, or app-only states.
- It does not compare every payment method, refund exception, price, or regional
  variant.
- It does not turn browser reachability into a production reliability estimate.
- It does not prove user demand for pre-authorized autonomy.

Those are the right subjects for the next phase: provider-contract and
authenticated sandbox pilots against a small number of high-value archetypes,
with success measured by semantic completeness, reconciliation, and servicing—not
by how many pages an agent can click.

