# Execution architecture after 100 live-site studies

Status: recommended logical architecture; no implementation

## Decision

Build a **policy-governed transaction engine with capability adapters**, not an
agent that owns an email address, a browser profile, and a wallet and pretends to
be a person everywhere.

The model may discover, interpret, map fields, compare candidates, and explain.
It must not hold reusable secrets, invent missing personal facts, expand its own
authority, decide that an ambiguous transaction succeeded, or accept
principal-only declarations.

Low-friction autonomy comes from one reusable profile plus a **bounded standing
mandate**, not from eliminating security boundaries. Inside the mandate the
system acts without asking. Outside it, the system requests a step-up or does not
act.

## System view

```mermaid
flowchart LR
  subgraph Client["User trust surface"]
    Capture["Intent capture"]
    Preflight["Reusable preflight card"]
    Approval["Passkey / device approval"]
    Activity["Receipts and servicing"]
  end

  subgraph Control["Credential-free control plane"]
    Compiler["Intent compiler"]
    Matcher["Atlas and capability matcher"]
    Registry["Capability registry"]
    Policy["Mandate policy engine"]
    Workflow["Durable workflow"]
    Lifecycle["Commitment and lifecycle manager"]
  end

  subgraph Brokers["Privileged broker plane"]
    Profile["Profile/context broker"]
    Account["Identity/account broker"]
    Payment["Payment broker"]
    Consent["Consent/attestation broker"]
    Document["Document/custody broker"]
  end

  subgraph Execution["Isolated execution plane"]
    Observer["Read-only observer"]
    Adapter["Versioned capability adapter"]
    Reconciler["Provider reconciler"]
  end

  External["Untrusted provider pages / APIs"]
  Ledger["Append-only authority, effect, evidence ledgers"]

  Capture --> Compiler --> Matcher
  Registry --> Matcher --> Workflow
  Workflow --> Preflight --> Policy
  Approval --> Policy
  Policy --> Workflow --> Adapter --> External
  External --> Observer --> Matcher
  External --> Reconciler --> Lifecycle --> Activity
  Profile --> Policy
  Account --> Adapter
  Payment --> Adapter
  Consent --> Policy
  Document --> Adapter
  Workflow --> Ledger
  Adapter --> Ledger
  Reconciler --> Ledger
```

Raw page content is untrusted. It can reach the observation/extraction path, but
it cannot reach secrets or an unrestricted action tool. The privileged adapter
receives a schema-validated request and a signed one-effect grant.

## The middle layer

The minimum useful middle layer has twelve responsibilities.

| Component | Responsibility | Why the corpus requires it |
|---|---|---|
| Capability registry | Version access, region, channel, operation, prerequisites, commit semantics, proof, servicing, and kill switch | “The site works” is too coarse; capabilities drift independently |
| Intent compiler | Convert user language into typed constraints, preferences, authority, and lifecycle | Reinterpreting language during each run changes behavior |
| Preflight/schema broker | Merge adapter-required fields with reusable claims and ask only for missing/stale items | Nearly every flow requests overlapping but non-identical data |
| Profile/context broker | Release purpose-bound contact, address, traveler, household, accessibility, preference, and eligibility claims | Copying a full profile into each agent or log creates needless exposure |
| Identity/account broker | Create and recover user-owned accounts, manage aliases, sessions, passwords/passkeys, and duplicate detection | Account setup is a consequential idempotent transaction, not form filling |
| Consent/attestation ledger | Record exact commercial terms, privacy/social visibility consent, and principal-only declarations separately | A marketing checkbox, host message, health consent, and visa attestation are not interchangeable |
| Mandate policy engine | Decide whether this exact live effect is inside preapproved authority and issue a short-lived grant | Broad credentials must not imply broad spending or communication authority |
| Quote/hold manager | Normalize live price, taxes, fees, inventory TTL, cancellation, refund, deposit, and contingent exposure | Defaults, price drift, holds, and pay-later commitments appeared across domains |
| Payment broker | Use tokenized instruments, caps, step-up handling, charge/authorization reconciliation, and renewal schedules | Payment may be immediate, delayed, recurring, held, refunded, or contingent |
| Durable workflow engine | Checkpoint before effects, preserve stable effect IDs, wait for external events, and never replay a whole agent trajectory | Host acceptance, application review, issuer delays, and timeouts outlive browser sessions |
| Commitment/evidence ledger | Track non-financial and financial commitments, provider IDs, terms digests, and proof | Liability can exist before payment and continue after checkout |
| Servicing manager | Cancel, refund, return, reschedule, renew, track delivery/cases, and resolve disputes | Purchase-only autonomy leaves the user holding unmanaged obligations |

Location/timezone, communications, risk/eligibility, and document custody can
begin as modules inside these brokers, but their data and permissions must remain
typed. They should not become generic “agent memory.”

## Do not build one giant vault

Use separate security domains with opaque handles:

| Store | May contain | Must not expose to model or page observer |
|---|---|---|
| Profile claims | names, contacts, addresses, traveler data, preferences, verified eligibility claims | unrelated claims and raw source documents |
| Credential vault | password/passkey handles, OAuth tokens, session references, recovery metadata | reusable secret values |
| Payment vault/broker | network tokens, merchant-bound virtual-card references, billing-address claim | PAN, bank login, unrestricted instrument |
| Document vault | encrypted passport/visa/insurance files and derived field claims | whole documents unless a capability explicitly needs upload |
| Consent ledger | signed contract digest, purpose, fields released, authority and expiry | mutable prose presented after approval |
| Evidence ledger | redacted page/provider evidence and transaction IDs | passwords, OTPs, CVV, full card or unredacted identity document |

Raw biometrics should not be a reusable vault field. Passkeys should remain
non-exportable on a user or platform-controlled authenticator. Selfie/liveness,
fingerprint, government identity assertions, medical consent, and legal
signatures remain principal-present unless a provider supplies an explicit
delegation mechanism.

## Secure account creation

The agent should **not create an independent email identity and masquerade as a
human**. Accounts must belong to the user and remain recoverable by the user.

A safe automated account-bootstrap capability does this:

1. Check the account registry for an existing provider identity and test whether
   recovery is possible. SmartEX showed that duplicate registration can
   invalidate an earlier member ID.
2. Allocate a user-owned relay alias or use the user's chosen email. Mail to the
   alias remains visible and exportable to the user.
3. Fill only verified profile claims needed for this provider and purpose.
4. Compare the current terms/consent digest with the approved account-creation
   mandate. Do not silently accept new marketing, social visibility, recurring,
   or legal terms.
5. Generate a unique credential in the credential broker or enroll a supported
   passkey. The model never sees it.
6. Pause for provider-required CAPTCHA, personal SMS/WhatsApp, device approval,
   biometric, liveness, or non-delegable attestation unless an official delegated
   mechanism exists.
7. Verify the provider account ID and recovery path, then write a receipt and
   account capability state.

Account creation can be autonomous for low-risk sites when all required facts
are present, recovery remains user-owned, the provider permits the channel, and
the terms fall inside a prior mandate. It cannot be made universally autonomous
without either bypassing security controls or falsely representing the agent as
the person.

## Secure payment execution

The payment page may receive user data, but it should receive it from a broker,
not from model context.

1. The adapter produces a structured final quote including taxes, fees, shipping,
   cancellation, renewal, deposit, maximum-bid, and damage exposure.
2. Policy compares that quote against per-effect, aggregate, recurring, merchant,
   region, and contingent-liability limits.
3. The payment broker releases a provider token or creates a merchant-/amount-
   bound virtual instrument. It does not release a general card to the agent.
4. A privileged field injector supplies only the required values to the intended
   origin. Sensitive fields are excluded from screenshots, DOM snapshots,
   telemetry, and model messages.
5. A 3-D Secure, bank-app, issuer, CVV, or device challenge becomes a user
   step-up. The workflow remains checkpointed while it waits.
6. After submission, the reconciler checks both provider transaction state and
   payment/authorization state before retrying or reporting success.

Email is useful for notification, but an email click alone is a weak approval
channel. The link should open an authenticated approval object whose digest,
amount, merchant, recurring terms, and expiry are signed with a passkey or
trusted device. For zero-touch operation, the user approves a bounded standing
mandate ahead of time; the system does not weaken authentication on the day of
purchase.

## Human involvement policy

There are three classes of gate.

### Pre-authorizable

The agent may act unattended when the live instance fits the mandate:

- create a low-risk user-owned account;
- use approved profile and address claims;
- reserve, purchase, or pay under exact caps;
- accept a previously reviewed commercial-terms digest;
- send fixed transactional fields or messages;
- cancel when the guaranteed refund is inside policy;
- renew only when recurring amount, cadence, and stop conditions were approved.

### Step-up only when encountered

The workflow can wait without losing progress:

- CAPTCHA or bot challenge;
- SMS/WhatsApp/email OTP intended as personal authentication;
- passkey, device, 3-D Secure, bank-app, or CVV challenge;
- price/fee/terms drift beyond tolerance;
- new deposit, damage guarantee, subscription, auction, or credit exposure;
- an ambiguous choice that changes the subject or obligation.

### Principal-only

The agent prepares but does not impersonate:

- selfie/liveness and biometrics;
- truth or eligibility attestations whose signer is the user;
- visa, passport, residency, voting, licensing, and similar legal submissions
  unless law and provider flow explicitly recognize the representative;
- medical consent and clinical judgment;
- original-document custody, interviews, exams, or in-person identity checks;
- personal social messages or profile publication outside an explicit template.

No architecture can honestly remove all of these. The product advantage is to
finish everything before the gate, preserve the state, present one precise
step-up, and resume automatically afterward.

## Execution and failure rules

- Checkpoint before every external write.
- Assign one stable logical `effect_id`; retries never create a new intent.
- Prefer provider idempotency keys. Otherwise reconcile before retry.
- Treat timeout-after-submit as `unknown`, not failed.
- Record commitment separately from payment.
- Never use a default quantity, adult count, timezone, tip, add-on, recurring
  option, insurance, or protection plan unless it is in the contract.
- Store the current terms and quote digest at authorization and dispatch.
- Re-evaluate policy immediately before the irreversible boundary.
- Require provider evidence for success; model confidence is not proof.
- Continue until cancellation/refund/return/delivery/case obligations are closed.
- Pause a capability centrally when its access, selectors, terms, or semantics
  drift.

## Practical product boundary

The initial product should expose four visibly different levels on every intent
card:

1. `Watch` — observation only.
2. `Prepare` — fills the reusable preflight package.
3. `Approve once` — user confirms this exact effect.
4. `Autopilot within limits` — standing mandate with explicit caps and step-up
   rules.

This preserves the dream of unattended execution where it is defensible, while
making the remaining user involvement predictable rather than surprising.

