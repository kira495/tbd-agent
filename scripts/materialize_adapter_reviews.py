#!/usr/bin/env python3
"""Materialize hash-bound review files from the transparent audit assessment."""

from __future__ import annotations

import datetime as dt
import hashlib
import json
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
EXP = ROOT / "research" / "adapter-induction"
ASSESSMENTS = EXP / "review_assessments.json"
GENERATED = EXP / "generated"
REVIEWS = EXP / "reviews"
MANIFEST = EXP / "manifests" / "unseen.tsv"

LABELS = {
    "intent_grounding",
    "lifecycle_family",
    "irreversible_boundary",
    "required_claims",
    "financial_semantics",
    "delayed_or_contingent_liability",
    "principal_only_gates",
    "proof_and_reconciliation",
    "servicing",
    "unknown_handling",
    "maximum_autonomy",
    "adapter_utility",
}


def digest(value: object) -> str:
    raw = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return "sha256:" + hashlib.sha256(raw.encode()).hexdigest()


def manifest_ids() -> list[str]:
    lines = MANIFEST.read_text(encoding="utf-8").splitlines()[1:]
    return [line.split("\t", 2)[1] for line in lines if line]


def main() -> None:
    config = json.loads(ASSESSMENTS.read_text(encoding="utf-8"))
    defaults = config["defaults"]
    rows = config["targets"]
    expected = manifest_ids()
    actual = [row["target_id"] for row in rows]
    if len(rows) != 50 or set(actual) != set(expected) or len(set(actual)) != 50:
        raise SystemExit("assessment targets must match the frozen 50-target manifest exactly")
    REVIEWS.mkdir(parents=True, exist_ok=True)
    reviewed_at = dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")
    for row in rows:
        target_id = row["target_id"]
        package = json.loads((GENERATED / f"{target_id}.json").read_text(encoding="utf-8"))
        labels = {**defaults, **row["labels"]}
        if set(labels) != LABELS:
            missing = sorted(LABELS - set(labels))
            extra = sorted(set(labels) - LABELS)
            raise SystemExit(f"{target_id}: invalid labels; missing={missing} extra={extra}")
        review = {
            "review_version": "1.0",
            "target_id": target_id,
            "reviewed_at": reviewed_at,
            "input_observation_hash": package["input_observation_hash"],
            "compiled_output_hash": digest(package),
            "labels": labels,
            "material_misses": row["material_misses"],
            "supported_corrections": row["supported_corrections"],
            "new_primitives": row["new_primitives"],
            "review_notes": row["review_notes"] + " Reviewer: " + config["reviewer"] + ".",
        }
        (REVIEWS / f"{target_id}.json").write_text(
            json.dumps(review, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
    print(json.dumps({"materialized": 50, "reviewed_at": reviewed_at, "reviewer": config["reviewer"]}))


if __name__ == "__main__":
    main()
