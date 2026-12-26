from __future__ import annotations

import json
import unittest

from tbd_agent.canonical import jsonable
from tbd_agent.effects import default_effect_registry
from tbd_agent.induction import ConservativeEvidenceInducer, InductionRequest
from tbd_agent.llm_inducer import VertexSemanticInducer
from tbd_agent.models import EvidenceRef, ObservationFact, SiteObservation


class VertexSemanticInducerTests(unittest.TestCase):
    def test_vertex_contract_is_zero_temperature_redacted_and_normalized(self) -> None:
        observation = SiteObservation(
            target_id="fixture",
            requested_url="https://fixture.example/item",
            final_url="https://fixture.example/item",
            page_title="Fixture item",
            access_status="live",
            depth="flow",
            intent="Book the fixture for ada@example.com at +91 98765 43210",
            region="IN",
            visible_text=("Contact ada@example.com or +91 98765 43210",),
            facts=(ObservationFact("proof", "Provider reference is visible", "observed", 0),),
            evidence=(EvidenceRef("https://fixture.example/item", "booking boundary and proof"),),
            snapshot_envelopes=({
                "schemaVersion": "1.0", "kind": "checkout", "capturedAt": "2026-08-22T00:00:00Z",
                "url": "https://fixture.example/item", "title": "Fixture", "heading": "Contact ada@example.com",
                "stateHint": "ready", "payload": {
                    "bodyText": "Call +91 98765 43210", "selectors": ["[data-ready]"],
                    "values": {"input[name='email']": "ada@example.com"},
                },
            },),
        )
        request = InductionRequest(observation.requested_url, observation.intent, observation.region, capability_hint="book_service")
        expected = ConservativeEvidenceInducer(default_effect_registry()).propose(request, observation)
        captured: dict = {}

        def post_json(url, headers, body):
            captured.update(url=url, headers=headers, body=body)
            result = {
                "ir": jsonable(expected),
                "pack_layers": {"state_recognizers": [], "extraction": [], "step_graph": [], "action_bindings": [], "cross_checks": []},
            }
            return {"candidates": [{"content": {"parts": [{"text": json.dumps(result)}]}}]}

        inducer = VertexSemanticInducer(project="test-project", token_provider=lambda: "test-token", post_json=post_json)
        actual = inducer.propose(request, observation)
        self.assertEqual(expected.capability_id, actual.capability_id)
        self.assertEqual(0, captured["body"]["generationConfig"]["temperature"])
        prompt = captured["body"]["contents"][0]["parts"][0]["text"]
        self.assertNotIn("ada@example.com", prompt)
        self.assertNotIn("98765 43210", prompt)
        self.assertIn("[redacted-email]", prompt)
        self.assertIn("[data-ready]", prompt)
        self.assertNotIn("\"values\"", prompt)
        self.assertIn("aiplatform.googleapis.com", captured["url"])

    def test_site_observation_round_trips_snapshot_envelopes(self) -> None:
        observation = SiteObservation.from_dict({
            "target_id": "fixture", "requested_url": "https://fixture.example", "final_url": "https://fixture.example",
            "page_title": "Fixture", "access_status": "live", "depth": "surface", "intent": "Observe", "region": "IN",
            "snapshot_envelopes": [{
                "schemaVersion": "1.0", "kind": "search", "capturedAt": "2026-08-22T00:00:00Z",
                "url": "https://fixture.example", "title": "Fixture", "heading": "", "stateHint": "ready", "payload": {},
            }],
        })
        self.assertEqual("ready", observation.snapshot_envelopes[0]["stateHint"])

    def test_provider_drift_is_rejected_before_verifier_influence(self) -> None:
        observation = SiteObservation(
            target_id="fixture", requested_url="https://fixture.example", final_url="https://fixture.example",
            page_title="Fixture", access_status="live", depth="surface", intent="Observe", region="IN",
            evidence=(EvidenceRef("https://fixture.example", "surface"),),
        )
        request = InductionRequest(observation.requested_url, observation.intent, observation.region, capability_hint="observe")
        ir = ConservativeEvidenceInducer(default_effect_registry()).propose(request, observation)
        raw = jsonable(ir)
        raw["provider"] = "evil.example"
        inducer = VertexSemanticInducer(
            project="test-project", token_provider=lambda: "test-token",
            post_json=lambda *_: {"candidates": [{"content": {"parts": [{"text": json.dumps({
                "ir": raw, "pack_layers": {"state_recognizers": [], "extraction": [], "step_graph": [], "action_bindings": [], "cross_checks": []},
            })}]}}]},
        )
        with self.assertRaisesRegex(ValueError, "provider"):
            inducer.propose(request, observation)

    def test_unknown_principal_gate_is_conserved_as_an_unknown(self) -> None:
        observation = SiteObservation(
            target_id="fixture", requested_url="https://fixture.example", final_url="https://fixture.example",
            page_title="Fixture", access_status="live", depth="surface", intent="Observe", region="IN",
            evidence=(EvidenceRef("https://fixture.example", "surface"),),
        )
        request = InductionRequest(observation.requested_url, observation.intent, observation.region, capability_hint="observe")
        expected = ConservativeEvidenceInducer(default_effect_registry()).propose(request, observation)
        raw = jsonable(expected)
        raw["principal_gates"] = ["account"]
        inducer = VertexSemanticInducer(
            project="test-project", token_provider=lambda: "test-token",
            post_json=lambda *_: {"candidates": [{"content": {"parts": [{"text": json.dumps({
                "ir": raw, "pack_layers": {"state_recognizers": [], "extraction": [], "step_graph": [], "action_bindings": [], "cross_checks": []},
            })}]}}]},
        )
        proposed = inducer.propose(request, observation)
        self.assertIn("unrecognized principal gate proposal: account", proposed.unknowns)

    def test_unevidenced_pack_selectors_are_dropped(self) -> None:
        observation = SiteObservation(
            target_id="fixture", requested_url="https://fixture.example", final_url="https://fixture.example",
            page_title="Fixture", access_status="live", depth="surface", intent="Observe", region="IN",
            evidence=(EvidenceRef("https://fixture.example", "surface"),),
            snapshot_envelopes=({
                "schemaVersion": "1.0", "kind": "search", "capturedAt": "2026-08-22T00:00:00Z",
                "url": "https://fixture.example", "title": "Fixture", "heading": "", "stateHint": "ready",
                "payload": {"selectors": ["[data-ready]"]},
            },),
        )
        request = InductionRequest(observation.requested_url, observation.intent, observation.region, capability_hint="observe")
        expected = ConservativeEvidenceInducer(default_effect_registry()).propose(request, observation)
        layers = {
            "state_recognizers": [
                {"state": "ready", "snapshot_kind": "search", "predicates": [
                    {"kind": "selector_exists", "selector": "[data-ready]", "pattern_ref": None, "field": None},
                    {"kind": "selector_exists", "selector": "[invented-child]", "pattern_ref": None, "field": None},
                ], "confidence": 0.9, "llm_fallback": "annotate"},
                {"state": "invented", "snapshot_kind": "search", "predicates": [{"kind": "selector_exists", "selector": "[invented]", "pattern_ref": None, "field": None}], "confidence": 0.9, "llm_fallback": "annotate"},
            ],
            "extraction": [
                {"state": "ready", "field": "items", "selector": "[data-ready]"},
                {"state": "invented", "field": "items", "selector": "[data-ready]"},
            ],
            "step_graph": [
                {"stage": "observe", "expected_state": "ready"},
                {"stage": "invent", "expected_state": "invented"},
            ],
            "action_bindings": [], "cross_checks": [],
        }
        inducer = VertexSemanticInducer(
            project="test-project", token_provider=lambda: "test-token",
            post_json=lambda *_: {"candidates": [{"content": {"parts": [{"text": json.dumps({"ir": jsonable(expected), "pack_layers": layers})}]}}]},
        )
        inducer.propose(request, observation)
        self.assertEqual(("ready",), tuple(item["state"] for item in inducer.last_pack_layers.state_recognizers))
        self.assertEqual(1, len(inducer.last_pack_layers.state_recognizers[0]["predicates"]))
        self.assertEqual(("ready",), tuple(item["state"] for item in inducer.last_pack_layers.extraction))
        self.assertEqual(("observe",), tuple(item["stage"] for item in inducer.last_pack_layers.step_graph))


if __name__ == "__main__":
    unittest.main()
