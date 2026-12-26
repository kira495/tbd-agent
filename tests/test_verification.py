from __future__ import annotations

import tempfile
import unittest
from dataclasses import replace
from pathlib import Path

from tbd_agent.effects import default_effect_registry
from tbd_agent.models import (
    ActionBinding,
    Actor,
    CrossCheck,
    DomPredicate,
    EffectTemplate,
    ExtractionRule,
    PromotionLevel,
    Reversibility,
    StateSpec,
    StepSpec,
)
from tbd_agent.verification import (
    AdapterRegistry,
    AdapterReplayVerifier,
    AdapterVerifier,
    PROMOTION_TESTS,
    ReplayFixture,
)

from tests.helpers import purchase_adapter


class AdapterVerificationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.effects = default_effect_registry()
        self.verifier = AdapterVerifier(self.effects)

    def test_valid_adapter_has_supervised_ceiling(self) -> None:
        report = self.verifier.verify(purchase_adapter())
        self.assertTrue(report.accepted, report.findings)
        self.assertEqual(PromotionLevel.SUPERVISED, report.maximum_level)

    def test_unknown_effect_is_quarantined(self) -> None:
        adapter = purchase_adapter()
        transition = replace(
            adapter.transitions[0],
            effect=EffectTemplate(
                "extension.provider_magic_charge",
                {"provider": "example_shop", "resource": "$intent.resource"},
            ),
            reversibility=Reversibility.UNKNOWN,
            actor=Actor.UNKNOWN,
        )
        adapter = replace(adapter, transitions=(transition,), requested_maximum_level=PromotionLevel.OBSERVED)
        report = self.verifier.verify(adapter)
        self.assertFalse(report.accepted)
        self.assertIn("UNKNOWN_EFFECT", {item.code for item in report.findings})
        with tempfile.TemporaryDirectory() as directory:
            registry = AdapterRegistry(Path(directory) / "registry.db")
            self.assertEqual("quarantined", registry.submit(adapter, report))
            with self.assertRaises(PermissionError):
                registry.require_level(adapter.key.ref, PromotionLevel.OBSERVED)

    def test_reconcile_before_retry_and_proof_are_enforced(self) -> None:
        adapter = purchase_adapter()
        template = replace(adapter.transitions[0].effect, reconciliation_method=None, proof_requirements=())
        adapter = replace(adapter, transitions=(replace(adapter.transitions[0], effect=template),))
        codes = {item.code for item in self.verifier.verify(adapter).findings}
        self.assertIn("NO_RECONCILIATION", codes)
        self.assertIn("INCOMPLETE_PROOF", codes)

    def test_principal_only_effect_requires_typed_gate_and_user_actor(self) -> None:
        adapter = purchase_adapter()
        template = EffectTemplate(
            "transfer_asset_custody",
            {"provider": "example_shop", "resource": "$intent.resource", "handoff_location": "$intent.location"},
            authority_fields=("provider", "resource", "handoff_location"),
            proof_requirements=("custody_receipt",),
            principal_gates=(),
        )
        transition = replace(
            adapter.transitions[0],
            actor=Actor.AGENT,
            reversibility=Reversibility.CONDITIONAL,
            effect=template,
        )
        adapter = replace(adapter, transitions=(transition,))
        codes = {item.code for item in self.verifier.verify(adapter).findings}
        self.assertIn("MISSING_PRINCIPAL_GATE", codes)
        self.assertIn("ACTOR_MISMATCH", codes)
        self.assertIn("PRINCIPAL_ACTOR_REQUIRED", codes)

    def test_origin_scope_and_reachability_are_enforced(self) -> None:
        adapter = purchase_adapter()
        adapter = replace(
            adapter,
            allowed_origins=("http://shop.example/path",),
            entry_urls=("https://evil.example/checkout",),
            states=(*adapter.states, StateSpec("orphan", "custom")),
        )
        codes = {item.code for item in self.verifier.verify(adapter).findings}
        self.assertIn("INVALID_ORIGIN", codes)
        self.assertIn("ENTRY_OUTSIDE_ORIGIN", codes)
        self.assertIn("UNREACHABLE_STATE", codes)

    def test_site_pack_surfaces_enforce_predicates_bindings_cross_checks_and_authority(self) -> None:
        adapter = purchase_adapter()
        recognizers = tuple(
            replace(item, predicates=(DomPredicate("selector_exists", selector="[data-ready]"),))
            for item in adapter.state_recognizers
        )
        enriched = replace(
            adapter,
            state_recognizers=recognizers,
            step_specs=(StepSpec("ready", "WINDOW_OBSERVE_STATE", "ready", "blocked", "read_only"),),
            action_bindings=(ActionBinding("purchase", "ready", "button[data-buy]", "buy_control", "button", ("resource", "amount")),),
            cross_checks=(
                CrossCheck("resource", "identity", "ready", "resource", "intent.resource"),
                CrossCheck("amount", "money", "ready", "amount", "intent.amount"),
            ),
            extraction_rules=(
                ExtractionRule("ready", "resource", "[data-resource]", "text"),
                ExtractionRule("ready", "amount", "[data-amount]", "text"),
            ),
        )
        self.assertTrue(self.verifier.verify(enriched).accepted)

        unsafe = replace(
            enriched,
            extraction_rules=(ExtractionRule("ready", "amount", "[data-amount]", "text", authority_source="llm_fallback"),),
            action_bindings=(ActionBinding("purchase", "ready", "button[data-buy]", "buy_control", "button", ("resource",)),),
        )
        codes = {item.code for item in self.verifier.verify(unsafe).findings}
        self.assertIn("LLM_GRANT_MATERIAL", codes)
        self.assertIn("MISSING_CONSEQUENTIAL_CROSS_CHECK", codes)

    def test_promotion_requires_all_level_evidence_and_pause_is_immediate(self) -> None:
        adapter = purchase_adapter()
        report = self.verifier.verify(adapter)
        with tempfile.TemporaryDirectory() as directory:
            registry = AdapterRegistry(Path(directory) / "registry.db")
            registry.submit(adapter, report)
            with self.assertRaises(PermissionError):
                registry.promote(adapter.key.ref, PromotionLevel.SUPERVISED, {"static_verification": True})
            evidence = {
                test: True
                for level in (PromotionLevel.OBSERVED, PromotionLevel.PREPARED, PromotionLevel.SUPERVISED)
                for test in PROMOTION_TESTS[level]
            }
            registry.promote(adapter.key.ref, PromotionLevel.SUPERVISED, evidence)
            registry.require_level(adapter.key.ref, PromotionLevel.SUPERVISED)
            registry.pause(adapter.key.ref)
            with self.assertRaises(PermissionError):
                registry.require_level(adapter.key.ref, PromotionLevel.OBSERVED)

    def test_repromotion_requires_green_replay_bound_to_the_paused_failure(self) -> None:
        adapter = purchase_adapter()
        report = self.verifier.verify(adapter)
        failure_digest = "sha256:" + "a" * 64
        wrong_digest = "sha256:" + "b" * 64
        evidence = {
            test: True
            for level in (PromotionLevel.OBSERVED, PromotionLevel.PREPARED)
            for test in PROMOTION_TESTS[level]
        }
        fixture = ReplayFixture(
            name="captured-checkout",
            origin="https://shop.example",
            observed_signals=("checkout:ready",),
            expected_state="ready",
            expected_transition="purchase",
            expect_actionable=True,
            resolved_parameters={
                "provider": "example_shop",
                "resource": "sku-1",
                "amount": 50,
                "currency": "USD",
                "quote_digest": "sha256:test-quote",
                "terms_digest": "sha256:test-terms",
                "payment_authorization_id": "payauth-test",
            },
            snapshot_digest=failure_digest,
        )
        replay = AdapterReplayVerifier(self.effects).run(adapter, (fixture,))
        with tempfile.TemporaryDirectory() as directory:
            registry = AdapterRegistry(Path(directory) / "registry.db")
            registry.submit(adapter, report)
            registry.promote(adapter.key.ref, PromotionLevel.PREPARED, evidence)
            registry.pause(
                adapter.key.ref,
                failing_snapshot_digest=failure_digest,
                evidence={"stage": "checkout"},
            )
            with self.assertRaises(PermissionError):
                registry.repromote(
                    adapter.key.ref,
                    replay,
                    failing_snapshot_digest=wrong_digest,
                    evidence=evidence,
                )
            replay_without_failure = AdapterReplayVerifier(self.effects).run(
                adapter, (ReplayFixture(**{**fixture.__dict__, "snapshot_digest": wrong_digest}),)
            )
            with self.assertRaises(PermissionError):
                registry.repromote(
                    adapter.key.ref,
                    replay_without_failure,
                    failing_snapshot_digest=failure_digest,
                    evidence=evidence,
                )
            with self.assertRaises(PermissionError):
                registry.repromote(
                    adapter.key.ref,
                    replay,
                    failing_snapshot_digest=failure_digest,
                    evidence={"static_verification": True},
                )
            registry.repromote(
                adapter.key.ref,
                replay,
                failing_snapshot_digest=failure_digest,
                evidence=evidence,
            )
            registry.require_level(adapter.key.ref, PromotionLevel.PREPARED)
            record = registry.record(adapter.key.ref)
            self.assertEqual(record["status"], "promoted")

    def test_replay_verifier_checks_state_origin_and_concrete_effect_shape(self) -> None:
        adapter = purchase_adapter()
        replay = AdapterReplayVerifier(self.effects).run(
            adapter,
            (
                ReplayFixture(
                    name="captured-checkout",
                    origin="https://shop.example",
                    observed_signals=("checkout:ready",),
                    expected_state="ready",
                    expected_transition="purchase",
                    expect_actionable=True,
                    resolved_parameters={
                        "provider": "example_shop",
                        "resource": "sku-1",
                        "amount": 50,
                        "currency": "USD",
                        "quote_digest": "sha256:test-quote",
                        "terms_digest": "sha256:test-terms",
                        "payment_authorization_id": "payauth-test",
                    },
                ),
                ReplayFixture(
                    name="origin-drift",
                    origin="https://lookalike.example",
                    observed_signals=("checkout:ready",),
                    expected_state=None,
                    expected_transition=None,
                    expect_actionable=False,
                ),
                ReplayFixture(
                    name="unknown-page",
                    origin="https://shop.example",
                    observed_signals=("page:unexpected",),
                    expected_state=None,
                    expected_transition=None,
                    expect_actionable=False,
                ),
            ),
        )
        self.assertTrue(replay.passed, replay.results)


if __name__ == "__main__":
    unittest.main()
