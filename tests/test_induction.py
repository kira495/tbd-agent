from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from tbd_agent.effects import default_effect_registry
from tbd_agent.induction import ConservativeEvidenceInducer, InductionHarness, InductionRequest
from tbd_agent.models import EvidenceRef, ObservationFact, SiteObservation
from tbd_agent.verification import AdapterRegistry, AdapterVerifier


ROOT = Path(__file__).resolve().parents[1]


class InductionHarnessTests(unittest.TestCase):
    def _harness(self, directory: Path) -> InductionHarness:
        effects = default_effect_registry()
        return InductionHarness(
            directory / "induction.db",
            inducer=ConservativeEvidenceInducer(effects),
            verifier=AdapterVerifier(effects),
            registry=AdapterRegistry(directory / "registry.db"),
        )

    def test_research_failure_modes_become_typed_effect_compositions(self) -> None:
        expectations = {
            "kickstarter": {"schedule_future_collection"},
            "taskrabbit": {"book_service", "record_variable_invoice"},
            "apple_trade_in": {"transfer_asset_custody", "accept_revised_value"},
        }
        for target, expected in expectations.items():
            with self.subTest(target=target), tempfile.TemporaryDirectory() as raw:
                observation = SiteObservation.from_dict(
                    json.loads((ROOT / "research" / "adapter-induction" / "observations" / f"{target}.json").read_text())
                )
                result = self._harness(Path(raw)).run(
                    InductionRequest(observation.requested_url, observation.intent, observation.region),
                    observation,
                )
                effects = {item.effect.effect_type for item in result.ir.transitions if item.effect}
                self.assertTrue(expected <= effects, effects)
                if target == "taskrabbit":
                    invoice = next(
                        item.effect
                        for item in result.ir.transitions
                        if item.effect and item.effect.effect_type == "record_variable_invoice"
                    )
                    self.assertEqual("$provider.amount", invoice.parameters["amount"])
                self.assertEqual("registered", result.status)
                # Research unknowns correctly cap these drafts; registration is not execution permission.
                self.assertEqual("observed", result.verification.maximum_level.value)

    def test_reciprocal_acceptance_is_not_flattened_to_one_click(self) -> None:
        observation = SiteObservation(
            target_id="house-sit",
            requested_url="https://sits.example/listing/1",
            final_url="https://sits.example/listing/1",
            page_title="House sit",
            access_status="live",
            depth="flow",
            intent="Apply and wait until the host accepts",
            region="UK",
            facts=(
                ObservationFact("commitment", "Applicant sends a message; counterparty accepts later", "documented", 0),
                ObservationFact("proof", "Counterparty event and confirmed dates appear in account history", "documented", 0),
            ),
            evidence=(EvidenceRef("https://sits.example/listing/1", "reciprocal acceptance flow"),),
        )
        with tempfile.TemporaryDirectory() as raw:
            result = self._harness(Path(raw)).run(
                InductionRequest(observation.requested_url, observation.intent, observation.region), observation
            )
        effects = [item.effect.effect_type for item in result.ir.transitions if item.effect]
        self.assertIn("send_message", effects)
        self.assertIn("record_counterparty_acceptance", effects)

    def test_unrecognized_boundary_is_quarantined_not_added_to_effect_registry(self) -> None:
        observation = SiteObservation(
            target_id="strange",
            requested_url="https://strange.example/start",
            final_url="https://strange.example/start",
            page_title="Strange",
            access_status="live",
            depth="safe_boundary",
            intent="Perform a novel quantum allocation",
            region="global",
            facts=(ObservationFact("commitment", "A novel consequential transition occurs", "observed", 0),),
            evidence=(EvidenceRef("https://strange.example/start", "novel transition"),),
        )
        with tempfile.TemporaryDirectory() as raw:
            result = self._harness(Path(raw)).run(
                InductionRequest(observation.requested_url, observation.intent, observation.region), observation
            )
            self.assertEqual("quarantined", result.status)
            self.assertIn("UNKNOWN_EFFECT", {item.code for item in result.verification.findings})
            self.assertTrue(result.ir.new_primitives)

    def test_run_is_idempotent_and_progress_is_durable(self) -> None:
        observation = SiteObservation(
            target_id="shop",
            requested_url="https://shop.example/item",
            final_url="https://shop.example/item",
            page_title="Item",
            access_status="live",
            depth="flow",
            intent="Buy the item",
            region="US",
            facts=(
                ObservationFact("payment", "Exact checkout price", "observed", 0),
                ObservationFact("proof", "Account history contains provider status and transaction ID", "documented", 0),
            ),
            evidence=(EvidenceRef("https://shop.example/item", "checkout and proof"),),
        )
        with tempfile.TemporaryDirectory() as raw:
            harness = self._harness(Path(raw))
            request = InductionRequest(observation.requested_url, observation.intent, observation.region)
            first = harness.run(request, observation)
            second = harness.run(request, observation)
            self.assertEqual(first.run_id, second.run_id)
            self.assertEqual(first.adapter.adapter_digest, second.adapter.adapter_digest)
            event_types = [item["event_type"] for item in harness.events(first.run_id)]
            self.assertIn("ir_proposed", event_types)
            self.assertIn("adapter_compiled", event_types)
            self.assertIn("verified", event_types)
            self.assertIn("registered", event_types)

    def test_discover_uses_unprivileged_probe_and_rejects_bad_evidence_links(self) -> None:
        observation = SiteObservation(
            target_id="shop-probe",
            requested_url="https://probe.example/item",
            final_url="https://probe.example/item",
            page_title="Item",
            access_status="live",
            depth="flow",
            intent="Buy the item",
            region="US",
            facts=(ObservationFact("payment", "Exact checkout", "observed", 0),),
            evidence=(EvidenceRef("https://probe.example/item", "checkout"),),
        )

        class Probe:
            calls = 0

            def observe(self, request):
                self.calls += 1
                return observation

        with tempfile.TemporaryDirectory() as raw:
            harness = self._harness(Path(raw))
            probe = Probe()
            request = InductionRequest(observation.requested_url, observation.intent, observation.region)
            harness.discover(request, probe)
            self.assertEqual(1, probe.calls)
            invalid = SiteObservation(
                **{
                    **observation.__dict__,
                    "facts": (ObservationFact("payment", "Bad reference", "observed", 4),),
                }
            )
            with self.assertRaises(ValueError):
                harness.run(request, invalid)


if __name__ == "__main__":
    unittest.main()
