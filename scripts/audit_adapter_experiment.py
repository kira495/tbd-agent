#!/usr/bin/env python3
"""End-to-end integrity audit for the completed adapter induction experiment."""

from __future__ import annotations

import csv
import hashlib
import json
import sqlite3
from pathlib import Path
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parents[1]
EXP = ROOT / "research" / "adapter-induction"
DB = EXP / "experiment.sqlite"
AUDIT = EXP / "AUDIT.json"


def digest(value: object) -> str:
    raw = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return "sha256:" + hashlib.sha256(raw.encode()).hexdigest()


def file_hash(path: Path) -> str:
    return "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()


def read_tsv(path: Path) -> list[dict[str, str]]:
    with path.open(encoding="utf-8", newline="") as fh:
        return list(csv.DictReader(fh, delimiter="\t"))


def domain(url: str) -> str:
    value = urlsplit(url).netloc.lower().split(":")[0]
    return value[4:] if value.startswith("www.") else value


def fail(errors: list[str], condition: bool, message: str) -> None:
    if not condition:
        errors.append(message)


def main() -> None:
    errors: list[str] = []
    unseen = read_tsv(EXP / "manifests" / "unseen.tsv")
    gold = read_tsv(EXP / "manifests" / "gold.tsv")
    old = read_tsv(ROOT / "research" / "execution-atlas" / "targets.tsv")
    fail(errors, len(unseen) == 50, "unseen manifest count is not 50")
    fail(errors, len(gold) == 25, "gold manifest count is not 25")
    fail(errors, [int(row["index"]) for row in unseen] == list(range(1, 51)), "unseen indexes are not 1..50")
    fail(errors, not ({domain(row["url"]) for row in unseen} & {domain(row["url"]) for row in old}), "unseen domains overlap the prior atlas")

    cx = sqlite3.connect(DB)
    cx.row_factory = sqlite3.Row
    fail(errors, cx.execute("PRAGMA integrity_check").fetchone()[0] == "ok", "SQLite integrity check failed")
    counts = {
        "targets": cx.execute("SELECT count(*) FROM targets").fetchone()[0],
        "gold": cx.execute("SELECT count(*) FROM gold_capabilities").fetchone()[0],
        "observations": cx.execute("SELECT count(*) FROM observations").fetchone()[0],
        "compilations": cx.execute("SELECT count(*) FROM compilations").fetchone()[0],
        "reviews": cx.execute("SELECT count(*) FROM reviews").fetchone()[0],
    }
    fail(errors, counts == {"targets": 50, "gold": 25, "observations": 50, "compilations": 50, "reviews": 50}, f"database counts are wrong: {counts}")
    states = dict(cx.execute("SELECT state,count(*) FROM targets GROUP BY state").fetchall())
    fail(errors, states == {"reviewed": 50}, f"target states are wrong: {states}")

    observations_dir = EXP / "observations"
    generated_dir = EXP / "generated"
    reviews_dir = EXP / "reviews"
    fail(errors, len(list(observations_dir.glob("*.json"))) == 50, "observation file count is not 50")
    fail(errors, len(list(generated_dir.glob("*.json"))) == 50, "generated file count is not 50")
    fail(errors, len(list(reviews_dir.glob("*.json"))) == 50, "review file count is not 50")

    for target in unseen:
        target_id = target["id"]
        observation = json.loads((observations_dir / f"{target_id}.json").read_text(encoding="utf-8"))
        package = json.loads((generated_dir / f"{target_id}.json").read_text(encoding="utf-8"))
        review = json.loads((reviews_dir / f"{target_id}.json").read_text(encoding="utf-8"))
        obs_db = cx.execute("SELECT * FROM observations WHERE target_id=?", (target_id,)).fetchone()
        comp_db = cx.execute("SELECT * FROM compilations WHERE target_id=?", (target_id,)).fetchone()
        review_db = cx.execute("SELECT * FROM reviews WHERE target_id=?", (target_id,)).fetchone()
        fail(errors, observation["target_id"] == target_id, f"observation target mismatch: {target_id}")
        fail(errors, observation["intent"] == target["intent"], f"frozen intent mismatch: {target_id}")
        fail(errors, digest(observation) == obs_db["observation_hash"], f"observation hash mismatch: {target_id}")
        fail(errors, package["compiler_version"] == "0.1-frozen", f"compiler version drift: {target_id}")
        fail(errors, package["input_observation_hash"] == obs_db["observation_hash"] == comp_db["input_hash"], f"compilation input mismatch: {target_id}")
        fail(errors, digest(package) == comp_db["output_hash"], f"compilation output mismatch: {target_id}")
        fail(errors, json.loads(comp_db["ir_json"]) == package["ir"], f"IR database mismatch: {target_id}")
        fail(errors, json.loads(comp_db["adapter_json"]) == package["adapter"], f"adapter database mismatch: {target_id}")
        fail(errors, review["input_observation_hash"] == obs_db["observation_hash"], f"review input mismatch: {target_id}")
        fail(errors, review["compiled_output_hash"] == comp_db["output_hash"], f"review output mismatch: {target_id}")
        fail(errors, digest(review) == review_db["review_hash"], f"review hash mismatch: {target_id}")
        fail(errors, json.loads(review_db["review_json"]) == review, f"review database mismatch: {target_id}")
        for fact in observation["facts"]:
            fail(errors, 0 <= fact["evidence_index"] < len(observation["evidence"]), f"evidence index out of range: {target_id}")
        fail(errors, "stop_on_unknown_effect" in package["adapter"]["guards"], f"missing unknown-effect guard: {target_id}")
        fail(errors, package["adapter"]["proof"]["reconcile_before_retry"] is True, f"missing reconcile-before-retry: {target_id}")

    assessments = json.loads((EXP / "review_assessments.json").read_text(encoding="utf-8"))
    fail(errors, len(assessments["targets"]) == 50, "assessment count is not 50")
    metrics = json.loads((EXP / "metrics.json").read_text(encoding="utf-8"))
    fail(errors, metrics["experiment"]["observations"] == 50, "metrics observation count is wrong")
    fail(errors, metrics["experiment"]["reviews"] == 50, "metrics review count is wrong")
    per_target_lines = (EXP / "per_target_results.tsv").read_text(encoding="utf-8").splitlines()
    fail(errors, len(per_target_lines) == 51, "per-target result line count is not 51")
    report_text = (EXP / "RESULTS.md").read_text(encoding="utf-8")
    fail(errors, 'H{"Known effects and sufficient evidence?"}' in report_text, "report Mermaid decision node is malformed")

    events = [json.loads(line) for line in (EXP / "events.jsonl").read_text(encoding="utf-8").splitlines() if line]
    event_counts: dict[str, int] = {}
    for event in events:
        event_counts[event["event"]] = event_counts.get(event["event"], 0) + 1
    fail(errors, event_counts.get("observation_ingested", 0) >= 50, "journal lacks 50 observation events")
    fail(errors, event_counts.get("target_compiled", 0) >= 50, "journal lacks 50 compilation events")
    fail(errors, event_counts.get("review_ingested", 0) >= 50, "journal lacks 50 review events")

    artifact_paths = [
        EXP / "EXPERIMENT_CONTRACT.md",
        EXP / "manifests" / "gold.tsv",
        EXP / "manifests" / "unseen.tsv",
        EXP / "gold" / "capabilities.json",
        EXP / "review_assessments.json",
        EXP / "metrics.json",
        EXP / "per_target_results.tsv",
        EXP / "RESULTS.md",
        EXP / "events.jsonl",
        DB,
    ]
    result = {
        "integrity": "ok" if not errors else "failed",
        "errors": errors,
        "counts": counts,
        "states": states,
        "event_counts": event_counts,
        "artifact_hashes": {str(path.relative_to(ROOT)): file_hash(path) for path in artifact_paths},
    }
    AUDIT.write_text(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
    if errors:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
