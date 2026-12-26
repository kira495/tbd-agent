#!/usr/bin/env python3
"""Bind an observed site pack to induced layers, replay it, and compile it."""

from __future__ import annotations

import argparse
import json
import tempfile
from pathlib import Path
from urllib.parse import urlparse

from tbd_agent.browser_manifest import compile_browser_manifest
from tbd_agent.canonical import digest, jsonable
from tbd_agent.effects import default_effect_registry
from tbd_agent.models import (
    Actor,
    AdapterDraft,
    AdapterKey,
    Binding,
    DomPredicate,
    EffectTemplate,
    ExtractionRule,
    PromotionLevel,
    Reversibility,
    SiteObservation,
    StateRecognizer,
    StateSpec,
    StepSpec,
    TransitionSpec,
    ir_from_dict,
)
from tbd_agent.verification import AdapterRegistry, AdapterReplayVerifier, AdapterVerifier, ReplayFixture


def _predicate_signal(state: str, predicate: dict, index: int) -> str:
    return f"{state}:{predicate['kind']}:{index}"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pack", type=Path, required=True)
    parser.add_argument("--fixtures", type=Path, required=True)
    parser.add_argument("--observation", type=Path, required=True)
    parser.add_argument("--vertex-proposal", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()

    pack = json.loads(args.pack.read_text(encoding="utf-8"))
    fixture_bundle = json.loads(args.fixtures.read_text(encoding="utf-8"))
    observation = SiteObservation.from_dict(json.loads(args.observation.read_text(encoding="utf-8")))
    vertex = json.loads(args.vertex_proposal.read_text(encoding="utf-8"))
    proposed = vertex.get("proposed_pack_layers", {})

    proposed_anchors = {
        (item.get("state"), predicate.get("selector"))
        for item in proposed.get("state_recognizers", [])
        for predicate in item.get("predicates", [])
        if predicate.get("selector")
    }
    reviewed_anchors = {
        (item.get("state"), predicate.get("selector"))
        for item in pack.get("state_recognizers", [])
        for predicate in item.get("predicates", [])
        if predicate.get("selector")
    }
    accepted_anchors = sorted(proposed_anchors & reviewed_anchors)
    if not accepted_anchors:
        raise RuntimeError("reviewed pack has no state/selector anchor from the normalized Vertex proposal")

    fixture_signals: dict[str, tuple[str, ...]] = {
        item["expected_state"]: tuple(item.get("matched_predicates", ()))
        for item in fixture_bundle.get("fixtures", [])
    }
    recognizers = tuple(
        StateRecognizer(
            state=item["state"],
            signals=fixture_signals.get(item["state"], tuple(
                _predicate_signal(item["state"], predicate, index)
                for index, predicate in enumerate(item.get("predicates", ()))
            )),
            confidence=float(item["confidence"]),
            predicates=tuple(DomPredicate(
                kind=predicate["kind"], selector=predicate.get("selector"),
                pattern_ref=predicate.get("pattern_ref"), field=predicate.get("field"),
            ) for predicate in item.get("predicates", ())),
        )
        for item in pack["state_recognizers"]
    )
    initial = pack["step_graph"][0]["expected_state"]
    terminal = f"{initial}_observed"
    transition_id = f"observe_{initial}"
    origin_url = urlparse(pack["scope"]["entry_urls"][0])
    allowed_origin = f"{origin_url.scheme}://{origin_url.netloc}"
    transition = TransitionSpec(
        id=transition_id, from_state=initial, to_state=terminal, actor=Actor.AGENT,
        side_effect=False, binding=Binding.NONE, reversibility=Reversibility.READ_ONLY,
        effect=EffectTemplate(
            effect_type="observe_public_state",
            parameters={"provider": pack["provider"], "resource": initial},
            proof_requirements=("observation_evidence",),
        ),
        evidence_indices=(0,),
    )
    ir_digest = ir_from_dict(vertex["ir"]).ir_digest
    adapter = AdapterDraft(
        adapter_version=pack["adapter_version"],
        key=AdapterKey(pack["provider"], pack["capability"], pack["scope"]["region"], pack["scope"]["channel"], f"pack-{pack['pack_version']}"),
        ir_digest=ir_digest,
        allowed_origins=(allowed_origin,), entry_urls=tuple(pack["scope"]["entry_urls"]),
        operation="observe_public_state", subject_type=pack["vertical"],
        required_constraints=tuple(sorted(pack.get("hard_constraints", {}))),
        initial_state=initial, states=(StateSpec(initial, "observed"), StateSpec(terminal, "observed", terminal=True)),
        state_recognizers=recognizers, transitions=(transition,),
        guards=tuple(pack["guards"]), brokers=tuple(pack["brokers"]),
        proof_signals=tuple(pack["receipt"]["success_proof"]), servicing=tuple(pack["servicing"]),
        requested_maximum_level=PromotionLevel.OBSERVED, unknowns=tuple(pack["unknowns"]),
        evidence=observation.evidence,
        extraction_rules=tuple(ExtractionRule(
            state=item["state"], field=item["field"], selector=item["selector"], source=item["source"],
            pattern_ref=item.get("pattern_ref"), primitive=item.get("primitive"), multiple=item.get("multiple", False),
            authority_source=item["authority_source"],
        ) for item in pack["extraction"]),
        step_specs=tuple(StepSpec(
            stage=item["stage"], command=item["command"], expected_state=item["expected_state"],
            on_unrecognized=item["on_unrecognized"], boundary=item["boundary"],
            success_stage=item.get("success_stage"), live_boundary=item.get("live_boundary"),
        ) for item in pack["step_graph"]),
    )
    effects = default_effect_registry()
    verification = AdapterVerifier(effects).verify(adapter)
    if not verification.accepted:
        raise RuntimeError(f"static adapter verification failed: {verification.to_dict()}")

    replay_fixtures = []
    for item in fixture_bundle.get("fixtures", []):
        snapshot_url = urlparse(item["snapshot"]["url"])
        replay_fixtures.append(ReplayFixture(
            name=item["name"], origin=f"{snapshot_url.scheme}://{snapshot_url.netloc}",
            observed_signals=tuple(item.get("matched_predicates", ())),
            expected_state=item.get("expected_state"),
            expected_transition=item.get("expected_transition") or transition_id,
            expect_actionable=bool(item.get("expect_actionable", False)),
            resolved_parameters=item.get("resolved_parameters"),
            snapshot_digest=digest(item["snapshot"]),
        ))
    replay = AdapterReplayVerifier(effects).run(adapter, replay_fixtures)
    if not replay.passed:
        raise RuntimeError(f"adapter replay failed: {jsonable(replay)}")
    manifest = compile_browser_manifest(adapter, current_level=PromotionLevel.OBSERVED)
    with tempfile.TemporaryDirectory(prefix="window-induced-registry-") as directory:
        registry = AdapterRegistry(Path(directory) / "registry.db")
        registry_status = registry.submit(adapter, verification)
        registry_record = registry.record(adapter.key.ref)

    evidence = {
        "evidence_version": "1.0",
        "source_pack": str(args.pack), "source_fixtures": str(args.fixtures),
        "source_observation": str(args.observation), "source_vertex_proposal": str(args.vertex_proposal),
        "accepted_vertex_anchors": accepted_anchors,
        "adapter": adapter.to_dict(), "static_verification": verification.to_dict(),
        "adapter_replay": jsonable(replay),
        "browser_manifest": manifest,
        "registry": {"status": registry_status, "current_level": registry_record["current_level"], "maximum_level": registry_record["maximum_level"]},
        "authority": "observed_read_only_no_consequential_runtime_authority",
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(evidence, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(json.dumps({
        "adapter_ref": adapter.key.ref, "static_verification": verification.accepted,
        "replay": replay.passed, "registry": evidence["registry"], "manifest_digest": manifest["manifestDigest"],
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
