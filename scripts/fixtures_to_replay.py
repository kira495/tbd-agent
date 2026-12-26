#!/usr/bin/env python3
"""Convert sanitized site-pack fixtures into inert AdapterReplayVerifier inputs."""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
from urllib.parse import urlparse


def convert(path: Path) -> list[dict]:
    bundle = json.loads(path.read_text(encoding="utf-8"))
    output = []
    for fixture in bundle.get("fixtures", []):
        snapshot = fixture["snapshot"]
        parsed = urlparse(snapshot.get("url", ""))
        output.append({
            "name": fixture["name"],
            "origin": f"{parsed.scheme}://{parsed.netloc}",
            "observed_signals": fixture.get("matched_predicates", []),
            "expected_state": fixture.get("expected_state"),
            "expected_transition": fixture.get("expected_transition"),
            "expect_actionable": fixture.get("expect_actionable", False),
            "resolved_parameters": fixture.get("resolved_parameters"),
            "snapshot_digest": "sha256:" + hashlib.sha256(
                json.dumps(snapshot, sort_keys=True, separators=(",", ":")).encode("utf-8")
            ).hexdigest(),
        })
    return output


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("fixtures", type=Path, nargs="+")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    result = [item for path in args.fixtures for item in convert(path)]
    encoded = json.dumps({"fixtures": result}, indent=2, sort_keys=True)
    if args.output:
        args.output.write_text(encoded + "\n", encoding="utf-8")
    else:
        print(encoded)


if __name__ == "__main__":
    main()
