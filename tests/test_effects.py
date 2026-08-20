from __future__ import annotations

import unittest
from dataclasses import replace

from tbd_agent.canonical import isoformat
from tbd_agent.effects import (
    EffectRequest,
    EffectValidationError,
    GrantSigner,
    GrantValidationError,
    default_effect_registry,
    ReviewedEffectExtension,
)


class TypedEffectTests(unittest.TestCase):
    def setUp(self) -> None:
        self.effects = default_effect_registry()
        self.signer = GrantSigner(b"s" * 32)
        self.request = EffectRequest(
            effect_id="eff_one",
            effect_type="capture_payment",
            adapter_ref="shop/purchase/US/web/v1",
            adapter_digest="sha256:adapter",
            case_id="case_one",
            transition_id="purchase",
            parameters={
                "provider": "shop",
                "resource": "sku-1",
                "amount": 50,
                "currency": "USD",
                "quote_digest": "sha256:quote",
                "terms_digest": "sha256:terms",
                "payment_authorization_id": "payauth-1",
            },
            requested_at=isoformat(),
        )

    def test_grant_is_exact_and_exposure_aware(self) -> None:
        definition = self.effects.get("capture_payment")
        with self.assertRaises(GrantValidationError):
            self.signer.issue(self.request, definition, subject_id="user", accepted_exposures=())
        grant = self.signer.issue(
            self.request,
            definition,
            subject_id="user",
            accepted_exposures=("immediate_charge",),
        )
        self.signer.verify(grant, self.request, definition)
        changed = replace(self.request, parameters={**self.request.parameters, "amount": 51})
        with self.assertRaises(GrantValidationError):
            self.signer.verify(grant, changed, definition)

    def test_grant_signature_cannot_be_tampered(self) -> None:
        definition = self.effects.get("capture_payment")
        grant = self.signer.issue(
            self.request,
            definition,
            subject_id="user",
            accepted_exposures=("immediate_charge",),
        )
        tampered = replace(grant, authority_fields={**grant.authority_fields, "amount": 1})
        with self.assertRaises(GrantValidationError):
            self.signer.verify(tampered, self.request, definition)

    def test_parameter_schema_rejects_bool_as_money_and_extra_fields(self) -> None:
        definition = self.effects.get("capture_payment")
        with self.assertRaises(EffectValidationError):
            definition.validate_parameters({**self.request.parameters, "amount": True})
        with self.assertRaises(EffectValidationError):
            definition.validate_parameters({**self.request.parameters, "card_number": "must-not-enter-runtime"})

    def test_novel_effect_is_not_silently_added(self) -> None:
        self.assertIsNone(self.effects.find("extension.website_invented_charge"))
        self.assertEqual("reconcile_first", self.effects.get("schedule_future_collection").retry_policy.value)
        with self.assertRaises(PermissionError):
            self.effects.register(self.effects.get("capture_payment"))

    def test_reviewed_extension_requires_evidence_and_all_safety_tests(self) -> None:
        base = self.effects.get("observe_public_state")
        extension_definition = replace(base, name="observe_public_inventory_variant")
        incomplete = ReviewedEffectExtension(
            definition=extension_definition,
            review_id="review-1",
            approved_by="safety-owner",
            evidence_digests=("sha256:evidence",),
            test_artifacts={"schema_validation": "sha256:test"},
        )
        with self.assertRaises(PermissionError):
            self.effects.with_reviewed_extensions((incomplete,))
        tests = {
            name: f"sha256:{name}"
            for name in (
                "authority_review",
                "schema_validation",
                "retry_counterexample",
                "proof_reconciliation",
                "adversarial_fixture",
            )
        }
        reviewed = replace(incomplete, test_artifacts=tests)
        released = self.effects.with_reviewed_extensions((reviewed,))
        self.assertTrue(released.frozen)
        self.assertIsNotNone(released.find("observe_public_inventory_variant"))


if __name__ == "__main__":
    unittest.main()
