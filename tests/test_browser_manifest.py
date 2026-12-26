from __future__ import annotations

import json
import subprocess
import unittest
from dataclasses import replace
from pathlib import Path

from tbd_agent.browser_manifest import compile_browser_manifest
from tbd_agent.models import ActionBinding, AdapterKey, Binding, CrossCheck, DomPredicate, EffectTemplate, ExtractionRule, PromotionLevel, Reversibility, StepSpec

from tests.helpers import purchase_adapter


class BrowserManifestCompilerTests(unittest.TestCase):
    def scheduling_adapter(self):
        base = purchase_adapter(policy_version="schedule-v1")
        transition = replace(
            base.transitions[0],
            id="reserve_slot",
            binding=Binding.CONDITIONAL,
            reversibility=Reversibility.REVERSIBLE,
            effect=EffectTemplate(
                effect_type="reserve_appointment",
                parameters={
                    "provider": "appointment_provider",
                    "slot": "$intent.slot",
                    "patient": "$intent.patient",
                },
                authority_fields=("provider", "slot", "patient"),
                proof_requirements=("appointment_reference", "provider_status"),
                reconciliation_method="appointment_lookup",
            ),
        )
        return replace(
            base,
            key=AdapterKey("appointment_provider", "book_appointment", "IN", "web", "schedule-v1"),
            allowed_origins=("https://appointments.example",),
            entry_urls=("https://appointments.example/calendar",),
            operation="schedule",
            subject_type="appointment",
            required_constraints=("provider", "slot", "patient"),
            transitions=(transition,),
            proof_signals=("appointment_reference", "provider_status"),
            requested_maximum_level=PromotionLevel.BOUNDED_AUTONOMOUS,
        )

    def test_projects_a_verified_adapter_into_the_browser_registry_shape(self) -> None:
        adapter = purchase_adapter()
        manifest = compile_browser_manifest(adapter, current_level=PromotionLevel.SUPERVISED)
        self.assertEqual("shop.example", manifest["provider"])
        self.assertEqual("purchase_exact_item.v1", manifest["capability"])
        self.assertEqual("2.0.0", manifest["adapterVersion"])
        self.assertEqual(["https://shop.example"], manifest["allowedOrigins"])
        self.assertEqual(["XXX"], manifest["limits"]["currencies"])
        self.assertEqual("https://shop.example", manifest["disclosure"]["origin"])
        self.assertEqual(manifest["purposes"]["guestDetails"], manifest["disclosure"]["purpose"])
        self.assertTrue(manifest["actions"][0]["enabled"])
        self.assertFalse(manifest["actions"][1]["enabled"])
        self.assertTrue(manifest["actions"][1]["requiresConfirmation"])
        self.assertEqual("capture_payment", manifest["actions"][1]["effectClass"])
        self.assertTrue(manifest["manifestDigest"].startswith("sha256:"))

    def test_side_effects_require_bounded_promotion_and_no_unknowns(self) -> None:
        adapter = replace(purchase_adapter(), requested_maximum_level=PromotionLevel.BOUNDED_AUTONOMOUS)
        bounded = compile_browser_manifest(adapter, current_level=PromotionLevel.BOUNDED_AUTONOMOUS)
        self.assertTrue(bounded["actions"][1]["enabled"])
        unknown = compile_browser_manifest(
            replace(adapter, unknowns=("provider_commit_semantics",)),
            current_level=PromotionLevel.BOUNDED_AUTONOMOUS,
        )
        self.assertFalse(unknown["actions"][1]["enabled"])

    def test_two_structurally_different_adapters_keep_independent_keys_and_origins(self) -> None:
        commerce = replace(purchase_adapter(), requested_maximum_level=PromotionLevel.BOUNDED_AUTONOMOUS)
        scheduling = self.scheduling_adapter()
        first = compile_browser_manifest(commerce, current_level=PromotionLevel.BOUNDED_AUTONOMOUS)
        second = compile_browser_manifest(scheduling, current_level=PromotionLevel.BOUNDED_AUTONOMOUS)
        self.assertNotEqual((first["provider"], first["capability"]), (second["provider"], second["capability"]))
        self.assertEqual(["https://appointments.example"], second["allowedOrigins"])
        self.assertEqual("book_appointment.v1", second["capability"])
        self.assertEqual("reserve_appointment", second["actions"][1]["effectClass"])

    def test_projects_dom_predicates_extraction_steps_bindings_and_cross_checks(self) -> None:
        adapter = purchase_adapter()
        adapter = replace(
            adapter,
            state_recognizers=tuple(replace(item, predicates=(DomPredicate("selector_exists", selector="[data-ready]"),)) for item in adapter.state_recognizers),
            extraction_rules=(ExtractionRule("ready", "amount", "[data-amount]", "text"),),
            step_specs=(StepSpec("ready", "WINDOW_OBSERVE_STATE", "ready", "blocked", "read_only"),),
            action_bindings=(ActionBinding("purchase.v1", "ready", "button[data-buy]", "buy_control", "button", ("resource", "amount")),),
            cross_checks=(CrossCheck("resource", "identity", "ready", "resource", "intent.resource"), CrossCheck("amount", "money", "ready", "amount", "intent.amount")),
        )
        manifest = compile_browser_manifest(adapter, current_level=PromotionLevel.SUPERVISED)
        self.assertEqual("selector_exists", manifest["stateRecognizers"][0]["predicates"][0]["kind"])
        self.assertEqual("amount", manifest["extraction"][0]["field"])
        self.assertEqual("ready", manifest["stepGraph"][0]["expectedState"])
        self.assertEqual(["resource", "amount"], manifest["actionBindings"][0]["crossChecks"])

    def test_generated_commerce_and_scheduling_manifests_register_in_the_js_runtime(self) -> None:
        commerce = compile_browser_manifest(
            replace(purchase_adapter(), requested_maximum_level=PromotionLevel.BOUNDED_AUTONOMOUS),
            current_level=PromotionLevel.BOUNDED_AUTONOMOUS,
        )
        scheduling = compile_browser_manifest(
            self.scheduling_adapter(),
            current_level=PromotionLevel.BOUNDED_AUTONOMOUS,
        )
        root = Path(__file__).resolve().parents[1]
        script = r"""
const fs = require('fs');
const vm = require('vm');
const source = fs.readFileSync('extension/lib/capability-runtime.js', 'utf8');
const context = vm.createContext({ URL, structuredClone });
context.self = context;
context.globalThis = context;
vm.runInContext(source, context);
const manifests = JSON.parse(fs.readFileSync(0, 'utf8'));
const registry = context.WindowCapabilityRuntime.createRegistry(manifests);
process.stdout.write(JSON.stringify(registry.describe()));
"""
        completed = subprocess.run(
            ["node", "-e", script],
            cwd=root,
            input=json.dumps([commerce, scheduling]),
            text=True,
            capture_output=True,
            check=True,
        )
        descriptions = json.loads(completed.stdout)
        self.assertEqual(2, len(descriptions))
        self.assertEqual({"shop.example", "appointments.example"}, {item["provider"] for item in descriptions})

    def test_rejects_unsupported_over_promoted_or_path_scoped_exports(self) -> None:
        adapter = purchase_adapter()
        with self.assertRaises(PermissionError):
            compile_browser_manifest(adapter, current_level=PromotionLevel.UNSUPPORTED)
        with self.assertRaises(PermissionError):
            compile_browser_manifest(adapter, current_level=PromotionLevel.BOUNDED_AUTONOMOUS)
        with self.assertRaises(ValueError):
            compile_browser_manifest(
                replace(adapter, allowed_origins=("https://shop.example/checkout",)),
                current_level=PromotionLevel.SUPERVISED,
            )


if __name__ == "__main__":
    unittest.main()
