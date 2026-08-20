from __future__ import annotations

from pathlib import Path

from tbd_agent.effects import EffectRegistry
from tbd_agent.models import (
    Actor,
    AdapterDraft,
    AdapterKey,
    Binding,
    EffectTemplate,
    EvidenceRef,
    PromotionLevel,
    Reversibility,
    StateRecognizer,
    StateSpec,
    TransitionSpec,
)
from tbd_agent.verification import AdapterRegistry, AdapterVerifier, PROMOTION_TESTS


def purchase_adapter(policy_version: str = "test-v1") -> AdapterDraft:
    return AdapterDraft(
        adapter_version="2.0",
        key=AdapterKey("example_shop", "purchase_exact_item", "US", "web", policy_version),
        ir_digest="sha256:test-ir",
        allowed_origins=("https://shop.example",),
        entry_urls=("https://shop.example/checkout",),
        operation="purchase",
        subject_type="item",
        required_constraints=("provider", "resource", "amount", "currency"),
        initial_state="ready",
        states=(StateSpec("ready", "ready"), StateSpec("succeeded", "succeeded", terminal=True)),
        state_recognizers=(StateRecognizer("ready", ("checkout:ready",), 0.99),),
        transitions=(
            TransitionSpec(
                id="purchase",
                from_state="ready",
                to_state="succeeded",
                actor=Actor.AGENT,
                side_effect=True,
                binding=Binding.IMMEDIATE,
                reversibility=Reversibility.IRREVERSIBLE,
                effect=EffectTemplate(
                    effect_type="capture_payment",
                    parameters={
                        "provider": "example_shop",
                        "resource": "$intent.resource",
                        "amount": "$intent.amount",
                        "currency": "$intent.currency",
                        "quote_digest": "sha256:test-quote",
                        "terms_digest": "sha256:test-terms",
                        "payment_authorization_id": "payauth-test",
                    },
                    authority_fields=(
                        "provider",
                        "resource",
                        "amount",
                        "currency",
                        "quote_digest",
                        "terms_digest",
                        "payment_authorization_id",
                    ),
                    proof_requirements=("transaction_id", "provider_status"),
                    reconciliation_method="account_history",
                ),
                evidence_indices=(0,),
            ),
        ),
        guards=(
            "provider_permission_required",
            "reconcile_before_retry",
            "stop_on_price_drift",
            "stop_on_terms_drift",
            "stop_on_unknown_effect",
        ),
        brokers=("payment", "reconciliation"),
        proof_signals=("transaction_id", "provider_status"),
        servicing=(),
        requested_maximum_level=PromotionLevel.SUPERVISED,
        unknowns=(),
        evidence=(EvidenceRef("https://shop.example/checkout", "exact checkout and account-history proof"),),
    )


def register_and_promote_purchase(path: Path, effects: EffectRegistry) -> tuple[AdapterRegistry, AdapterDraft]:
    registry = AdapterRegistry(path)
    adapter = purchase_adapter()
    report = AdapterVerifier(effects).verify(adapter)
    assert report.accepted, report.findings
    assert registry.submit(adapter, report) == "verified"
    evidence = {
        test: True
        for level in (PromotionLevel.OBSERVED, PromotionLevel.PREPARED, PromotionLevel.SUPERVISED)
        for test in PROMOTION_TESTS[level]
    }
    registry.promote(adapter.key.ref, PromotionLevel.SUPERVISED, evidence)
    return registry, adapter
