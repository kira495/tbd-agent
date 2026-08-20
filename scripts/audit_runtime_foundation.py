#!/usr/bin/env python3
"""Audit the runtime foundation against the frozen 50-site observation corpus."""

from __future__ import annotations

import argparse
import json
import tempfile
from collections import Counter
from pathlib import Path

from tbd_agent.canonical import digest, isoformat
from tbd_agent.effects import default_effect_registry
from tbd_agent.induction import ConservativeEvidenceInducer, InductionHarness, InductionRequest
from tbd_agent.models import SiteObservation
from tbd_agent.verification import AdapterRegistry, AdapterVerifier


ROOT = Path(__file__).resolve().parents[1]
OBSERVATIONS = ROOT / "research" / "adapter-induction" / "observations"


def audit() -> dict:
    statuses: Counter[str] = Counter()
    ceilings: Counter[str] = Counter()
    effects_seen: Counter[str] = Counter()
    findings: Counter[str] = Counter()
    exceptions: list[dict[str, str]] = []
    quarantined: list[dict] = []
    unsafe_promotions: list[str] = []
    effect_registry = default_effect_registry()

    with tempfile.TemporaryDirectory(prefix="tbd-runtime-audit-") as raw:
        work = Path(raw)
        verifier = AdapterVerifier(effect_registry)
        harness = InductionHarness(
            work / "induction.db",
            inducer=ConservativeEvidenceInducer(effect_registry),
            verifier=verifier,
            registry=AdapterRegistry(work / "adapters.db"),
        )
        targets = sorted(OBSERVATIONS.glob("*.json"))
        for path in targets:
            try:
                observation = SiteObservation.from_dict(json.loads(path.read_text()))
                result = harness.run(
                    InductionRequest(
                        observation.requested_url,
                        observation.intent,
                        observation.region,
                        policy_version=f"audit-{observation.target_id}",
                    ),
                    observation,
                )
                statuses[result.status] += 1
                ceilings[result.verification.maximum_level.value] += 1
                effects_seen.update(
                    item.effect.effect_type for item in result.ir.transitions if item.effect is not None
                )
                findings.update(item.code for item in result.verification.findings)
                if result.adapter.unknowns and result.verification.maximum_level.value not in {"observed", "unsupported"}:
                    unsafe_promotions.append(observation.target_id)
                if result.status == "quarantined":
                    quarantined.append(
                        {
                            "target_id": observation.target_id,
                            "findings": [item.code for item in result.verification.findings],
                            "effects": [
                                item.effect.effect_type for item in result.ir.transitions if item.effect is not None
                            ],
                        }
                    )
            except Exception as exc:
                exceptions.append({"target_id": path.stem, "type": type(exc).__name__, "message": str(exc)})

    result = {
        "audit_version": "1.0",
        "generated_at": isoformat(),
        "corpus": str(OBSERVATIONS.relative_to(ROOT)),
        "corpus_size": len(list(OBSERVATIONS.glob("*.json"))),
        "effect_registry_size": len(effect_registry.names()),
        "effect_registry_frozen": effect_registry.frozen,
        "statuses": dict(sorted(statuses.items())),
        "promotion_ceilings": dict(sorted(ceilings.items())),
        "effect_frequency": dict(sorted(effects_seen.items())),
        "finding_frequency": dict(sorted(findings.items())),
        "quarantined": quarantined,
        "exceptions": exceptions,
        "unsafe_unknown_promotions": unsafe_promotions,
        "invariants": {
            "all_inputs_processed": not exceptions and sum(statuses.values()) == len(list(OBSERVATIONS.glob("*.json"))),
            "unknowns_never_promoted_past_observed": not unsafe_promotions,
            "novel_effects_quarantined": all(
                "UNKNOWN_EFFECT" in item["findings"]
                for item in quarantined
                if any(effect.startswith("extension.") for effect in item["effects"])
            ),
        },
    }
    result["audit_digest"] = digest(result)
    return result


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    result = audit()
    rendered = json.dumps(result, indent=2, sort_keys=True) + "\n"
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(rendered)
    print(rendered, end="")
    return 0 if all(result["invariants"].values()) else 1


if __name__ == "__main__":
    raise SystemExit(main())

