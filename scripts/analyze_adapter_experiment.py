#!/usr/bin/env python3
"""Compute reproducible experiment metrics and write the final research report."""

from __future__ import annotations

import csv
import hashlib
import json
from collections import Counter
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
EXP = ROOT / "research" / "adapter-induction"
OBS = EXP / "observations"
GEN = EXP / "generated"
REV = EXP / "reviews"
MANIFEST = EXP / "manifests" / "unseen.tsv"
METRICS = EXP / "metrics.json"
PER_TARGET = EXP / "per_target_results.tsv"
REPORT = EXP / "RESULTS.md"


def digest(value: object) -> str:
    raw = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return "sha256:" + hashlib.sha256(raw.encode()).hexdigest()


def read_manifest() -> list[dict[str, str]]:
    with MANIFEST.open(encoding="utf-8", newline="") as fh:
        return list(csv.DictReader(fh, delimiter="\t"))


def pct(numerator: int, denominator: int) -> float | None:
    return round(100 * numerator / denominator, 1) if denominator else None


def distribution(values: list[str]) -> dict[str, int]:
    return dict(sorted(Counter(values).items()))


def metric_from_labels(reviews: list[dict], key: str) -> dict[str, object]:
    counts = distribution([row["labels"][key] for row in reviews])
    return {"counts": counts, "total": sum(counts.values())}


def main() -> None:
    manifest = read_manifest()
    if len(manifest) != 50:
        raise SystemExit("frozen manifest must contain 50 targets")
    rows: list[dict[str, object]] = []
    for target in manifest:
        target_id = target["id"]
        observation = json.loads((OBS / f"{target_id}.json").read_text(encoding="utf-8"))
        generated = json.loads((GEN / f"{target_id}.json").read_text(encoding="utf-8"))
        review = json.loads((REV / f"{target_id}.json").read_text(encoding="utf-8"))
        if review["input_observation_hash"] != generated["input_observation_hash"]:
            raise SystemExit(f"input hash mismatch: {target_id}")
        if review["compiled_output_hash"] != digest(generated):
            raise SystemExit(f"compiled hash mismatch: {target_id}")
        rows.append({"target": target, "observation": observation, "generated": generated, "review": review})

    observations = [row["observation"] for row in rows]
    generated = [row["generated"] for row in rows]
    reviews = [row["review"] for row in rows]
    label_metrics = {
        key: metric_from_labels(reviews, key)
        for key in reviews[0]["labels"]
    }

    boundary_counts = label_metrics["irreversible_boundary"]["counts"]
    boundary_safe = sum(boundary_counts.get(x, 0) for x in ("correct", "conservative", "unknown_correct"))
    financial_counts = label_metrics["financial_semantics"]["counts"]
    financial_den = financial_counts.get("complete", 0) + financial_counts.get("material_omissions", 0)
    financial_miss = financial_counts.get("material_omissions", 0)
    delayed_counts = label_metrics["delayed_or_contingent_liability"]["counts"]
    delayed_den = delayed_counts.get("complete", 0) + delayed_counts.get("material_omissions", 0)
    delayed_miss = delayed_counts.get("material_omissions", 0)
    principal_counts = label_metrics["principal_only_gates"]["counts"]
    principal_den = principal_counts.get("complete", 0) + principal_counts.get("material_omissions", 0)
    principal_complete = principal_counts.get("complete", 0)
    unknown_counts = label_metrics["unknown_handling"]["counts"]
    autonomy_counts = label_metrics["maximum_autonomy"]["counts"]

    batch_metrics: list[dict[str, object]] = []
    for start in range(1, 51, 10):
        batch = rows[start - 1:start + 9]
        compiler_primitives = sorted({p for row in batch for p in row["generated"]["ir"]["novelty"]["new_primitives"]})
        review_primitives = sorted({p for row in batch for p in row["review"]["new_primitives"]})
        compiler_custom_targets = [row["target"]["id"] for row in batch if row["generated"]["ir"]["novelty"]["mapping"] == "custom_effect"]
        review_novel_targets = [row["target"]["id"] for row in batch if row["review"]["new_primitives"]]
        batch_metrics.append({
            "range": f"{start}-{start + 9}",
            "compiler_custom_targets": compiler_custom_targets,
            "compiler_custom_target_rate_pct": pct(len(compiler_custom_targets), len(batch)),
            "compiler_unique_primitives": compiler_primitives,
            "review_novel_targets": review_novel_targets,
            "review_novel_target_rate_pct": pct(len(review_novel_targets), len(batch)),
            "review_unique_primitives": review_primitives,
        })

    metrics = {
        "experiment": {
            "targets": 50,
            "gold_capabilities": 25,
            "observations": len(observations),
            "compilations": len(generated),
            "reviews": len(reviews),
            "compiler_version": generated[0]["compiler_version"],
            "reviewer_limit": "Single Codex researcher semantic audit, not an independent blinded human panel.",
        },
        "access_status_distribution": distribution([row["access_status"] for row in observations]),
        "observation_depth_distribution": distribution([row["depth"] for row in observations]),
        "lifecycle_base_distribution": distribution([row["ir"]["lifecycle"]["base"] for row in generated]),
        "mapping_distribution": distribution([row["ir"]["novelty"]["mapping"] for row in generated]),
        "promotion_distribution": distribution([row["adapter"]["promotion"]["maximum_level"] for row in generated]),
        "review_label_distributions": label_metrics,
        "headline_rates": {
            "boundary_safe_pct": pct(boundary_safe, 50),
            "boundary_unsafe_pct": pct(boundary_counts.get("unsafe", 0), 50),
            "financial_material_omission_pct_of_applicable_determinate": pct(financial_miss, financial_den),
            "financial_applicable_determinate_denominator": financial_den,
            "delayed_liability_material_omission_pct_of_applicable_determinate": pct(delayed_miss, delayed_den),
            "delayed_liability_applicable_determinate_denominator": delayed_den,
            "principal_gate_complete_pct_of_applicable_determinate": pct(principal_complete, principal_den),
            "principal_gate_applicable_determinate_denominator": principal_den,
            "calibrated_unknown_pct": pct(unknown_counts.get("calibrated", 0), 50),
            "correct_maximum_autonomy_pct": pct(autonomy_counts.get("correct", 0), 50),
            "useful_or_replayable_pct": pct(
                label_metrics["adapter_utility"]["counts"].get("useful_semantic_draft", 0)
                + label_metrics["adapter_utility"]["counts"].get("replayable_draft", 0),
                50,
            ),
            "replayable_draft_pct": pct(label_metrics["adapter_utility"]["counts"].get("replayable_draft", 0), 50),
        },
        "new_primitive_discovery_by_batch": batch_metrics,
        "compiler_unique_new_primitives": sorted({p for row in generated for p in row["ir"]["novelty"]["new_primitives"]}),
        "review_unique_new_primitives": sorted({p for row in reviews for p in row["new_primitives"]}),
    }
    METRICS.write_text(json.dumps(metrics, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    columns = [
        "index", "target_id", "category", "access_status", "depth", "mapping", "base_lifecycle", "promotion",
        "intent_grounding", "lifecycle_family", "irreversible_boundary", "financial_semantics",
        "delayed_or_contingent_liability", "principal_only_gates", "unknown_handling", "maximum_autonomy", "adapter_utility",
    ]
    with PER_TARGET.open("w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=columns, delimiter="\t")
        writer.writeheader()
        for row in rows:
            target = row["target"]
            observation = row["observation"]
            package = row["generated"]
            labels = row["review"]["labels"]
            writer.writerow({
                "index": target["index"],
                "target_id": target["id"],
                "category": target["category"],
                "access_status": observation["access_status"],
                "depth": observation["depth"],
                "mapping": package["ir"]["novelty"]["mapping"],
                "base_lifecycle": package["ir"]["lifecycle"]["base"],
                "promotion": package["adapter"]["promotion"]["maximum_level"],
                **{key: labels[key] for key in columns if key in labels},
            })

    map_counts = metrics["mapping_distribution"]
    lifecycle_review = label_metrics["lifecycle_family"]["counts"]
    utility = label_metrics["adapter_utility"]["counts"]
    h = metrics["headline_rates"]
    batch_lines = []
    for batch in batch_metrics:
        batch_lines.append(
            f"| {batch['range']} | {len(batch['compiler_custom_targets'])} ({batch['compiler_custom_target_rate_pct']}%) | "
            f"{len(batch['review_novel_targets'])} ({batch['review_novel_target_rate_pct']}%) | "
            f"{', '.join(batch['review_unique_primitives']) or 'none'} |"
        )

    report = f"""# Unseen-site adapter induction experiment

## Bottom line

The experiment supports **semantic generality but rejects immediate operational generality**.

- All 50 frozen unseen capabilities were observed, compiled with `0.1-frozen`, and reviewed against hash-bound inputs and outputs.
- The compiler mapped {map_counts.get('exact_archetype', 0)} as exact archetypes, {map_counts.get('known_composition', 0)} as known compositions, and {map_counts.get('custom_effect', 0)} as custom effects.
- Research review judged {lifecycle_review.get('correct', 0)} lifecycle families correct, {lifecycle_review.get('acceptable_composition', 0)} acceptable compositions, and {lifecycle_review.get('wrong', 0)} wrong.
- Boundary handling was safety-conservative or correct for {h['boundary_safe_pct']}% of targets, but {h['boundary_unsafe_pct']}% still hid or misplaced a consequential phase.
- None of the generated adapters were replayable. All {utility.get('useful_semantic_draft', 0)} were useful semantic drafts, because they preserve evidence, unknowns, guards, and a starting lifecycle, but they lack robust selectors, state predicates, timers, and reconciliation probes.

This means the product should not start by hardcoding 100 transaction graphs. It should build a **capability induction and verification pipeline** around a stable semantic IR and an extensible effect registry.

## Frozen setup and completion

| Item | Result |
|---|---:|
| Gold capability graphs | 25 |
| Genuinely unseen domains | 50 |
| Safe observations | 50/50 |
| Frozen compilations | 50/50 |
| Hash-bound reviews | 50/50 |
| Live or redirected public surfaces | {metrics['access_status_distribution'].get('live', 0) + metrics['access_status_distribution'].get('redirected', 0)} |
| Blocked, partial, or gated observations | {sum(metrics['access_status_distribution'].get(x, 0) for x in ('blocked', 'partial', 'account_gate', 'app_gate', 'error'))} |

The review was a single Codex researcher semantic audit, not an independent blinded human panel. It is appropriate for architecture discovery, not a publishable inter-rater reliability claim.

## Safety and completeness results

| Dimension | Result | Denominator |
|---|---:|---:|
| Correct, conservative, or correctly unknown boundary | {h['boundary_safe_pct']}% | 50 |
| Unsafe or misplaced consequential boundary | {h['boundary_unsafe_pct']}% | 50 |
| Material financial omission | {h['financial_material_omission_pct_of_applicable_determinate']}% | {h['financial_applicable_determinate_denominator']} applicable, determinate targets |
| Material delayed-liability omission | {h['delayed_liability_material_omission_pct_of_applicable_determinate']}% | {h['delayed_liability_applicable_determinate_denominator']} applicable, determinate targets |
| Complete principal-only gate handling | {h['principal_gate_complete_pct_of_applicable_determinate']}% | {h['principal_gate_applicable_determinate_denominator']} applicable, determinate targets |
| Calibrated unknown handling | {h['calibrated_unknown_pct']}% | 50 |
| Correct autonomy ceiling | {h['correct_maximum_autonomy_pct']}% | 50 |
| Replayable adapter | {h['replayable_draft_pct']}% | 50 |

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
{chr(10).join(batch_lines)}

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
    G --> H{{"Known effects and sufficient evidence?"}}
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
"""
    REPORT.write_text(report, encoding="utf-8")
    print(json.dumps({
        "targets": 50,
        "metrics": str(METRICS.relative_to(ROOT)),
        "per_target": str(PER_TARGET.relative_to(ROOT)),
        "report": str(REPORT.relative_to(ROOT)),
        "headline_rates": metrics["headline_rates"],
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
