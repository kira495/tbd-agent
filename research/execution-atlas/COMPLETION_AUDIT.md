# Execution Coverage Atlas — completion audit

Audit date: 2026-08-17

## Result

The 100-site research run is complete and internally consistent.

| Check | Result |
|---|---:|
| Manifest targets | 100 |
| SQLite site rows | 100 |
| Structured assessments | 100 |
| Per-site JSON records | 100 |
| Researched site states | 100 |
| Queued site states | 0 |
| Evidence rows | 155 |
| Live-browser evidence | 143 |
| Official-document evidence | 12 |
| Checkpoints | 101 (100 site completions plus one corrected-record re-ingest) |
| Latest checkpoint | `nintendo_store`, completed 100, remaining 0 |
| SQLite `integrity_check` | `ok` |
| Duplicate canonical target URLs | 0 |
| Orphan assessments | 0 |
| Orphan evidence rows | 0 |
| Missing required scalar fields | 0 |

The append-only journal contains initialization, one successful completion event
for each site, and one corrected-record re-ingest. SQLite uses WAL mode, and every
assessment write was committed with a checkpoint, so an interrupted run would
have retained the last completed site.

## Evidence-depth distribution

| Depth | Count |
|---|---:|
| `commit_ready` | 35 |
| `flow_surface` | 29 |
| `surface` | 16 |
| `flow` | 15 |
| `blocked` | 2 |
| `blocked_at_entry` | 1 |
| `account_gate` | 1 |
| `discovery_only` | 1 |

## Field audit

All 100 records contain non-empty values for:

- final URL and page title;
- live status and evidence depth;
- account requirement and guest-checkout state;
- pricing behavior and inventory-hold behavior;
- irreversible boundary and autonomy ceiling;
- notes, human gates, automation signals, underlying stack;
- preflight opportunities, required brokers, observed facts, inferences, and
  unknowns.

Some intentionally blocked or shallow observations have empty authentication,
verification, payment, terms, or post-purchase arrays. These are preserved as
unknown/absent observations and were not rewritten as negative claims.

## Reproducibility map

- [targets.tsv](targets.tsv) — fixed ordered target set
- [atlas.sqlite](atlas.sqlite) — canonical database
- [events.jsonl](events.jsonl) — append-only progress journal
- [records](records) — one human-readable record per target
- [README.md](README.md) — method and evidence definitions
- [FINDINGS.md](FINDINGS.md) — corpus synthesis
- [ADAPTER_ARCHETYPES.md](ADAPTER_ARCHETYPES.md) — reusable execution machines
- [CONTRACTS.md](CONTRACTS.md) — typed intent and authorization objects
- [EXECUTION_ARCHITECTURE.md](EXECUTION_ARCHITECTURE.md) — recommended middle layer

## Known limitations

- The sample is intentionally varied and user-relevant, not statistically
  representative of global website traffic.
- Signed-out and public flow observations cannot reveal every authenticated,
  paid, KYC, app-only, or post-purchase state.
- Website behavior, prices, terms, bot controls, and regional availability can
  change after the audit date.
- First-party documentation was used where a live root or downstream stage was
  inaccessible; this is labeled per evidence item.
- No transaction was submitted, so production idempotency, timeout,
  reconciliation, and cancellation behavior remains to be characterized through
  official sandboxes, partner APIs, or authorized test accounts.
