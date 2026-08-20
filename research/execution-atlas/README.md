# Execution Coverage Atlas

This corpus measures what an autonomous consumer agent can actually do on real
websites. It is intentionally separate from the broader Intent Atlas: a live
homepage is not evidence that an account, reservation, purchase, cancellation,
or recovery flow is executable.

## Research question

What is the smallest set of reusable execution archetypes, brokers, provider
adapters, and authorization primitives that covers the useful actions in a
varied 100-site sample?

## Evidence depth

- `surface`: live page and action entry point inspected.
- `flow`: account/booking/checkout path inspected to the last safe boundary.
- `commit_ready`: all steps before an external side effect were observed.
- `documented`: first-party documentation supplements a live-flow observation.
- `blocked`: the access failure itself was observed and recorded.

Research never creates accounts, transmits personal information, accepts a
financial commitment, or solves a CAPTCHA. A flow stops at the final safe
boundary and records what prevented further inspection.

## Durable artifacts

- `targets.tsv`: fixed 100-site target manifest.
- `atlas.sqlite`: canonical SQLite database in WAL mode.
- `events.jsonl`: append-only event journal.
- `records/`: human-readable per-site evidence records.
- `evidence/`: screenshots or extracts when retained.
- `exports/`: generated tables and findings.

Every site record distinguishes observed facts from inference and unknowns.
`Unknown` is never converted to `no`.

## Results

- `FINDINGS.md`: cross-site findings and product implications.
- `ADAPTER_ARCHETYPES.md`: reusable transaction machines and capability manifest.
- `CONTRACTS.md`: standing intent, preflight, mandate, effect, and receipt schemas.
- `EXECUTION_ARCHITECTURE.md`: recommended brokers, trust boundaries, account and
  payment design, and human-gate policy.
- `COMPLETION_AUDIT.md`: integrity, coverage, and limitation audit.
