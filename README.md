# The Window: a standing-intent agent that safely acts on websites

> **Say the outcome once. The agent waits for the right moment, acts exactly
> once within limits you set, verifies the result, and gives you a receipt.**
>
> Hackathon build, Aug 2026. Python safety core · Next.js product UI · Chrome
> extension runtime · Google Cloud email broker.

![Intent capture and compiled contract](docs/assets/intent_contract.jpg)

---

## TL;DR

| | |
| --- | --- |
| **Thesis** | Autonomous *execution*, not alerts. A plain-language intent compiles into a typed contract with hard limits. The runtime observes the provider, qualifies options, issues a **one-effect grant**, executes, reconciles and verifies |
| **Generality** | Website behavior lives in **data-only "site packs"**: recognizers, a step graph, extraction and cross-checks. There is no per-site imperative code. Packs exist for Booking.com, Calendly and Kickstarter |
| **Safety model** | Exact one-use grants, purpose-bound disclosure of personal data, durable checkpoints before every consequential step, fail-closed on drift, `unknown` (never retry) on ambiguous outcomes, hash-chained receipts |
| **Verification** | 75 Python tests · ~99 web/extension tests · intercepted browser end-to-end runs with **0 real provider requests** |
| **Status** | Booking.com runs end to end against intercepted fixtures and one real signed-out hold step. **No real reservation has been completed**, by design: the final submit and payment stay disabled until attended promotion |

## 1. The product

| Contract | Autonomous run | Verified receipt |
| --- | --- | --- |
| ![](docs/assets/intent_contract.jpg) | ![](docs/assets/autonomous_run.jpg) | ![](docs/assets/verified_receipt.jpg) |

**Example intent:**

> *Book me a 4-star hotel in Tokyo near Shinjuku for 2 adults, Oct 12–15,
> under ₹18,000/night, free cancellation, no prepayment, breakfast included,
> rating above 8.5. Choose the best match and complete it.*

The system compiles this into a **bounded contract**:

- nightly and total ceilings;
- quality floor;
- required inclusions;
- cancellation and payment terms;
- authority level: *tell me*, *prepare*, *confirm* or *do one exact action*.

It then runs **Observe → Qualify → Authorize → Execute → Reconcile → Verify**.

In the rehearsal shown above:

- Four candidates were normalized.
- Three were rejected with explicit reasons: price over the ceiling, no
  breakfast, rating too low.
- A single grant was bound to one property, room, amount and use.
- The receipt is accepted only when the provider's proof matches the grant.

## 2. Architecture

```mermaid
flowchart TB
    subgraph UX["Product (web/ · Next.js)"]
        V[Voice / text intent] --> C[Typed contract review]
        C --> R[Run view · emergency stop · receipts]
    end
    subgraph Core["Safety core (src/tbd_agent · Python)"]
        E[Effect registry<br/>typed effects + liabilities]
        G[Exact one-use grants]
        K[Case engine<br/>hash-chained events]
        I[Capability induction<br/>LLM proposes → verify → quarantine → promote]
    end
    subgraph Runtime["Site runtime (extension/ + packs/)"]
        P[Site packs: data only<br/>recognize · step graph · extract · cross-check]
        X[Generic pack worker]
    end
    subgraph Brokers["Privileged brokers"]
        D[Purpose-bound disclosure<br/>5 exact guest fields]
        M[Email identity broker<br/>run-bound aliases · Gmail · Firestore]
        PAY[Payment binding<br/>resolution disabled]
    end
    C --> G --> X
    P --> X
    X <--> D
    X --> K --> R
    M --> K
    I --> P
    E -.-> G
```

**Key invariants** (see [`docs/architecture.md`](docs/architecture.md)):

1. No consequential action without an **exact, unconsumed grant** that binds
   the provider, resource, amount and count.
2. Personal data is released **per purpose and per origin**. A receipt stores
   digests of what was released, never the raw values.
3. A **durable checkpoint** is written before data is disclosed and before
   submit. A worker restart never re-dispatches blindly.
4. A proof mismatch or ambiguous outcome sets the state to `unknown`, with **no
   automatic retry**.
5. An unknown or unverified site stays **quarantined**: activation is disabled.

## 3. Unseen-site capability induction

The long-term goal is to operate sites the system has never seen:

1. An LLM (Vertex, zero temperature) proposes a state and extraction layer from
   a **sanitized page snapshot**.
2. Anything unsupported stays quarantined.
3. Only anchors backed by the snapshot are accepted, then statically verified
   and replayed against captured fixtures.

The Kickstarter pack was produced this way and registered as observe-only.

The supporting research is in [`research/`](research/):

- **Intent Atlas:** 13,031 intent records across 17 regions.
- **Execution Atlas:** 100 provider capabilities inspected; 35 reached the last
  safe step before any real effect, with **zero** submissions.

## 4. Evidence

| Check | Result |
| --- | --- |
| Python core (`unittest`) | **75 pass**, 1 opt-in Google emulator test skipped |
| Web and extension unit and build tests | ~99 pass (`cd web && npm test`) |
| Intercepted Booking.com end to end | Reaches `armed`. 5 purpose-bound items released, final control recognized but **not pressed**, ₹0 charged, 0 real provider requests |
| Calendly attended fixture | Exact name/email disclosure, two one-use confirmations, one checkpointed submit; contradictory proof correctly becomes `unknown` |
| Real provider | One signed-out Booking.com hold step reached the guest-details page with the exact liability summary, then stopped |

## 5. Honest status and known gaps

- **No real end-to-end transaction yet.** The final reservation submit and
  payment resolution are deliberately disabled until a supervised promotion run.
- **Only Booking.com is executable today.** Calendly is at `prepared`
  (rehearsal and fixtures) and Kickstarter is observe-only. The claim of
  cross-site generality is designed for but not yet proven on real providers.
- An internal review of the latest work found integrity issues still to fix:
  - **Receipt states:** a generic step handler must not be able to jump
    straight to `succeeded`.
  - **Disclosure wording:** stopping during disclosure must not produce a
    "no personal data transmitted" receipt.
  - **Final-submit control:** its matching must be anchored.

  These are tracked before any promotion.
- No demand or commercial validation (pilots, pricing) has been done.

## 6. Run it

```bash
# Python safety core
uv sync && uv run python -m unittest discover -s tests

# Product UI (Node ≥ 22.13)
cd web && npm install && npm run dev      # rehearsal mode: no real effects
npm test && npm run lint
```

Live mode needs the unpacked `extension/` and the attended setup in
[`MORNING-SETUP.md`](MORNING-SETUP.md). Cloud deployment scripts are in
`scripts/` and `deploy/`; set `GOOGLE_CLOUD_PROJECT` to your own project.

## 7. Repository map

| Path | Contents |
| --- | --- |
| `src/tbd_agent/` | Effects, grants, induction, verification and quarantine, case engine, brokers, mail service |
| `packs/` | Site packs (Booking, Calendly, Kickstarter) + JSON schemas + generic pack runtime |
| `extension/` | Chrome MV3 capability runtime, attended confirmation UI, browser end-to-end tests |
| `web/` | Next.js product: intent capture, contract review, run view, receipts |
| `services/`, `deploy/` | Extraction broker, Cloud Run email broker, booking API scaffold |
| `docs/` | [Project status](docs/project-status.md) · [architecture](docs/architecture.md) |
| `research/` | Intent Atlas, Execution Atlas, adapter-induction experiments |
