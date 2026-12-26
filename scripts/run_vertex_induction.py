#!/usr/bin/env python3
"""Run one quarantined Vertex semantic-induction proposal from checked-in evidence."""

from __future__ import annotations

import argparse
import json
import subprocess
import tempfile
from pathlib import Path

from tbd_agent.canonical import isoformat, jsonable
from tbd_agent.effects import default_effect_registry
from tbd_agent.induction import InductionHarness, InductionRequest
from tbd_agent.llm_inducer import VertexSemanticInducer
from tbd_agent.models import SiteObservation
from tbd_agent.verification import AdapterRegistry, AdapterVerifier


ROOT = Path(__file__).resolve().parents[1]


def gcloud_token() -> str:
    result = subprocess.run(
        ["gcloud", "auth", "print-access-token"], check=True, capture_output=True, text=True,
    )
    token = result.stdout.strip()
    if not token:
        raise RuntimeError("gcloud returned an empty access token")
    return token


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--project", required=True)
    parser.add_argument("--observation", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--model", default="gemini-2.5-flash-lite")
    args = parser.parse_args()

    observation = SiteObservation.from_dict(json.loads(args.observation.read_text()))
    request = InductionRequest(
        observation.requested_url, observation.intent, observation.region,
        channel=observation.channel, capability_hint="observe_public_state",
        policy_version=f"vertex-observed-{observation.target_id}",
    )
    effects = default_effect_registry()
    inducer = VertexSemanticInducer(project=args.project, model=args.model, token_provider=gcloud_token)
    with tempfile.TemporaryDirectory(prefix="window-vertex-induction-") as raw:
        work = Path(raw)
        result = InductionHarness(
            work / "runs.db", inducer=inducer, verifier=AdapterVerifier(effects),
            registry=AdapterRegistry(work / "registry.db"),
        ).run(request, observation)
    evidence = {
        "evidence_version": "1.0", "generated_at": isoformat(), "model": args.model,
        "source_observation": str(args.observation), "run_id": result.run_id,
        "status": result.status, "registry_status": result.registry_status,
        "ir": jsonable(result.ir), "proposed_pack_layers": jsonable(inducer.last_pack_layers),
        "adapter": result.adapter.to_dict(), "verification": result.verification.to_dict(),
        "authority": "proposal_only_no_runtime_authority",
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(evidence, indent=2, sort_keys=True) + "\n")
    print(json.dumps({key: evidence[key] for key in ("run_id", "status", "registry_status", "authority")}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
