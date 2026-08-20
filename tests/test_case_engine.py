from __future__ import annotations

import tempfile
import unittest
from dataclasses import replace
from datetime import timedelta
from pathlib import Path

from tbd_agent.canonical import digest, isoformat, utc_now
from tbd_agent.case_engine import CaseEngine, CaseEngineError, ExecutionOutcome
from tbd_agent.effects import GrantSigner, default_effect_registry
from tbd_agent.models import (
    Actor,
    EffectTemplate,
    PrincipalGate,
    PromotionLevel,
    Reversibility,
    StateSpec,
)
from tbd_agent.verification import AdapterRegistry, AdapterVerifier, PROMOTION_TESTS

from tests.helpers import purchase_adapter, register_and_promote_purchase


class QueueExecutor:
    def __init__(self, *outcomes: ExecutionOutcome) -> None:
        self.outcomes = list(outcomes)
        self.calls = 0

    def execute(self, request):
        self.calls += 1
        return self.outcomes.pop(0)


class QueueReconciler:
    def __init__(self, *outcomes: ExecutionOutcome) -> None:
        self.outcomes = list(outcomes)
        self.calls = 0

    def reconcile(self, request):
        self.calls += 1
        return self.outcomes.pop(0)


class DurableCaseEngineTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.directory = Path(self.temp.name)
        self.effects = default_effect_registry()
        self.registry, self.adapter = register_and_promote_purchase(self.directory / "registry.db", self.effects)
        self.signer = GrantSigner(b"g" * 32)
        self.engine = CaseEngine(
            self.directory / "cases.db",
            adapters=self.registry,
            effects=self.effects,
            grant_signer=self.signer,
            reconciliation_delay_seconds=0,
        )

    def tearDown(self) -> None:
        self.temp.cleanup()

    def _case_and_authorized_request(self):
        case = self.engine.create_case(
            self.adapter.key.ref,
            {"intent": {"resource": "sku-1", "amount": 50, "currency": "USD"}},
            subject_id="user-1",
        )
        request = self.engine.plan_transition(case.case_id, "purchase")
        grant = self.signer.issue(
            request,
            self.effects.get("capture_payment"),
            subject_id="user-1",
            accepted_exposures=("immediate_charge",),
        )
        self.engine.authorize_transition(request, grant)
        return case, request

    def test_verified_effect_executes_once_and_replays_from_ledger(self) -> None:
        case, _ = self._case_and_authorized_request()
        executor = QueueExecutor(ExecutionOutcome.succeeded({"transaction_id": "tx-1", "provider_status": "paid"}, "tx-1"))
        self.assertTrue(self.engine.run_dispatch_once("worker", executor))
        self.assertFalse(self.engine.run_dispatch_once("worker", executor))
        self.assertEqual(1, executor.calls)
        replayed = self.engine.replay(case.case_id)
        self.assertEqual("succeeded", replayed.current_state)
        self.assertEqual("completed", replayed.status)
        receipt = self.engine.receipt(case.case_id)
        self.assertEqual("tx-1", receipt["effects"][0]["provider_reference"])
        self.assertTrue(receipt["ledger_head"].startswith("sha256:"))

    def test_ambiguous_dispatch_reconciles_without_second_dispatch(self) -> None:
        case, _ = self._case_and_authorized_request()
        executor = QueueExecutor(ExecutionOutcome.ambiguous("timeout after request body sent"))
        self.engine.run_dispatch_once("worker", executor)
        self.assertEqual("waiting_reconciliation", self.engine.get_case(case.case_id).status)
        self.assertFalse(self.engine.run_dispatch_once("worker", executor))
        reconciler = QueueReconciler(
            ExecutionOutcome.succeeded({"transaction_id": "tx-existing", "provider_status": "paid"}, "tx-existing")
        )
        self.assertTrue(self.engine.run_reconciliation_once("reconciler", reconciler))
        self.assertEqual(1, executor.calls)
        self.assertEqual(1, reconciler.calls)
        self.assertEqual("completed", self.engine.replay(case.case_id).status)

    def test_worker_crash_after_dispatch_start_recovers_only_to_reconciliation(self) -> None:
        case, _ = self._case_and_authorized_request()
        work = self.engine._claim("dispatch", "dead-worker")
        self.assertIsNotNone(work)
        self.engine._mark_dispatch_started(work, "dead-worker")
        with self.engine._connect() as connection:
            connection.execute(
                "UPDATE outbox SET lease_until = ? WHERE outbox_id = ?",
                (isoformat(utc_now() - timedelta(seconds=1)), work.outbox_id),
            )
        self.assertEqual(1, self.engine.recover_expired_leases())
        executor = QueueExecutor(ExecutionOutcome.failed("must never dispatch"))
        self.assertFalse(self.engine.run_dispatch_once("new-worker", executor))
        reconciler = QueueReconciler(
            ExecutionOutcome.succeeded({"transaction_id": "tx-crash", "provider_status": "paid"}, "tx-crash")
        )
        self.assertTrue(self.engine.run_reconciliation_once("reconciler", reconciler))
        self.assertEqual(0, executor.calls)
        event_types = [item["event_type"] for item in self.engine.events(case.case_id)]
        self.assertIn("dispatch_lease_recovered_to_reconciliation", event_types)

    def test_provider_pause_blocks_queued_effect_before_executor(self) -> None:
        case, _ = self._case_and_authorized_request()
        self.registry.pause(self.adapter.key.ref)
        executor = QueueExecutor(ExecutionOutcome.succeeded({"transaction_id": "bad", "provider_status": "paid"}))
        self.engine.run_dispatch_once("worker", executor)
        self.assertEqual(0, executor.calls)
        self.assertEqual("ready", self.engine.replay(case.case_id).current_state)
        self.assertIn("predispatch_failed", [item["event_type"] for item in self.engine.events(case.case_id)])

    def test_grant_from_another_principal_is_rejected(self) -> None:
        case = self.engine.create_case(
            self.adapter.key.ref,
            {"intent": {"resource": "sku-1", "amount": 50, "currency": "USD"}},
            subject_id="user-1",
        )
        request = self.engine.plan_transition(case.case_id, "purchase")
        attacker_grant = self.signer.issue(
            request,
            self.effects.get("capture_payment"),
            subject_id="user-2",
            accepted_exposures=("immediate_charge",),
        )
        with self.assertRaises(PermissionError):
            self.engine.authorize_transition(request, attacker_grant)

    def test_missing_success_proof_becomes_unknown(self) -> None:
        case, _ = self._case_and_authorized_request()
        executor = QueueExecutor(ExecutionOutcome.succeeded({"provider_status": "paid"}))
        self.engine.run_dispatch_once("worker", executor)
        self.assertEqual("waiting_reconciliation", self.engine.get_case(case.case_id).status)

    def test_retry_requires_reconciled_non_commit_and_fresh_grant(self) -> None:
        _, request = self._case_and_authorized_request()
        self.engine.run_dispatch_once("worker", QueueExecutor(ExecutionOutcome.ambiguous("timeout")))
        self.engine.run_reconciliation_once(
            "reconciler",
            QueueReconciler(ExecutionOutcome.failed("lookup proves no order", non_commit_proven=True)),
        )
        with self.assertRaises(PermissionError):
            self.engine.retry_after_non_commit(request.effect_id)
        fresh = self.signer.issue(
            request,
            self.effects.get("capture_payment"),
            subject_id="user-1",
            accepted_exposures=("immediate_charge",),
        )
        self.engine.retry_after_non_commit(request.effect_id, fresh)
        executor = QueueExecutor(ExecutionOutcome.succeeded({"transaction_id": "tx-retry", "provider_status": "paid"}))
        self.assertTrue(self.engine.run_dispatch_once("worker-2", executor))
        self.assertEqual(1, executor.calls)

    def test_ledger_tamper_is_detected(self) -> None:
        case, _ = self._case_and_authorized_request()
        with self.engine._connect() as connection:
            connection.execute(
                "UPDATE case_events SET data_json = '{\"tampered\":true}' WHERE case_id = ? AND sequence = 1",
                (case.case_id,),
            )
        with self.assertRaises(CaseEngineError):
            self.engine.replay(case.case_id)

    def test_principal_effect_waits_durably_for_user_proof(self) -> None:
        adapter = purchase_adapter("asset-v1")
        transition = replace(
            adapter.transitions[0],
            id="handoff",
            actor=Actor.USER,
            reversibility=Reversibility.CONDITIONAL,
            effect=EffectTemplate(
                "transfer_asset_custody",
                {"provider": "example_shop", "resource": "$intent.resource", "handoff_location": "$intent.location"},
                authority_fields=("provider", "resource", "handoff_location"),
                proof_requirements=("custody_receipt",),
                principal_gates=(PrincipalGate.IN_PERSON,),
            ),
        )
        adapter = replace(
            adapter,
            transitions=(transition,),
            required_constraints=("resource", "location"),
            guards=(*adapter.guards, "user_presence_required"),
        )
        registry = self._register(adapter)
        engine = CaseEngine(self.directory / "principal.db", adapters=registry, effects=self.effects, grant_signer=self.signer)
        case = engine.create_case(
            adapter.key.ref,
            {"intent": {"resource": "phone", "location": "store-1"}},
            subject_id="user-1",
        )
        request = engine.plan_transition(case.case_id, "handoff")
        grant = self.signer.issue(
            request,
            self.effects.get("transfer_asset_custody"),
            subject_id="user-1",
            accepted_exposures=("asset_custody",),
        )
        engine.authorize_transition(request, grant)
        self.assertEqual("waiting_principal", engine.get_case(case.case_id).status)
        self.assertFalse(engine.run_dispatch_once("worker", QueueExecutor()))
        engine.complete_principal_handoff(request.effect_id, {"custody_receipt": "receipt-1"})
        self.assertEqual("completed", engine.replay(case.case_id).status)

    def test_typed_stepup_gate_pauses_agent_dispatch_without_storing_challenge_secret(self) -> None:
        adapter = purchase_adapter("three-ds-v1")
        transition = replace(
            adapter.transitions[0],
            effect=replace(adapter.transitions[0].effect, principal_gates=(PrincipalGate.THREE_DS,)),
        )
        adapter = replace(adapter, transitions=(transition,), guards=(*adapter.guards, "user_presence_required"))
        registry = self._register(adapter)
        engine = CaseEngine(self.directory / "stepup.db", adapters=registry, effects=self.effects, grant_signer=self.signer)
        case = engine.create_case(
            adapter.key.ref,
            {"intent": {"resource": "sku-1", "amount": 50, "currency": "USD"}},
            subject_id="user-1",
        )
        request = engine.plan_transition(case.case_id, "purchase")
        grant = self.signer.issue(
            request,
            self.effects.get("capture_payment"),
            subject_id="user-1",
            accepted_exposures=("immediate_charge",),
        )
        engine.authorize_transition(request, grant)
        executor = QueueExecutor(
            ExecutionOutcome.succeeded({"transaction_id": "tx-stepup", "provider_status": "paid"})
        )
        self.assertFalse(engine.run_dispatch_once("worker", executor))
        with self.assertRaises(PermissionError):
            engine.resume_after_principal_gates(request.effect_id, {})
        engine.resume_after_principal_gates(request.effect_id, {"3ds": "challenge-secret-must-not-persist"})
        self.assertTrue(engine.run_dispatch_once("worker", executor))
        rendered_events = str(engine.events(case.case_id))
        self.assertNotIn("challenge-secret-must-not-persist", rendered_events)
        self.assertEqual("completed", engine.replay(case.case_id).status)

    def test_conditional_stepup_interrupts_only_when_encountered_and_never_redispatches(self) -> None:
        adapter = purchase_adapter("dynamic-three-ds-v1")
        transition = replace(
            adapter.transitions[0],
            effect=replace(
                adapter.transitions[0].effect,
                possible_principal_gates=(PrincipalGate.THREE_DS, PrincipalGate.BANK_APP),
            ),
        )
        adapter = replace(adapter, transitions=(transition,), guards=(*adapter.guards, "user_presence_required"))
        registry = self._register(adapter)
        engine = CaseEngine(
            self.directory / "dynamic-stepup.db",
            adapters=registry,
            effects=self.effects,
            grant_signer=self.signer,
        )
        case = engine.create_case(
            adapter.key.ref,
            {"intent": {"resource": "sku-1", "amount": 50, "currency": "USD"}},
            subject_id="user-1",
        )
        request = engine.plan_transition(case.case_id, "purchase")
        grant = self.signer.issue(
            request,
            self.effects.get("capture_payment"),
            subject_id="user-1",
            accepted_exposures=("immediate_charge",),
        )
        engine.authorize_transition(request, grant)
        self.assertEqual("active", engine.get_case(case.case_id).status)

        executor = QueueExecutor(
            ExecutionOutcome.principal_required(
                (PrincipalGate.THREE_DS, PrincipalGate.BANK_APP),
                "opaque-issuer-continuation-secret",
            )
        )
        self.assertTrue(engine.run_dispatch_once("worker", executor))
        self.assertEqual("waiting_principal", engine.get_case(case.case_id).status)
        self.assertEqual(1, executor.calls)
        rendered_events = str(engine.events(case.case_id))
        self.assertNotIn("opaque-issuer-continuation-secret", rendered_events)

        engine.resume_after_principal_gates(
            request.effect_id,
            {"3ds": "challenge-proof-must-not-persist", "bank_app": True},
        )
        self.assertFalse(engine.run_dispatch_once("worker-2", executor))
        reconciler = QueueReconciler(
            ExecutionOutcome.succeeded(
                {"transaction_id": "tx-dynamic", "provider_status": "paid"},
                "tx-dynamic",
            )
        )
        self.assertTrue(engine.run_reconciliation_once("reconciler", reconciler))
        self.assertEqual(1, executor.calls)
        self.assertEqual("completed", engine.replay(case.case_id).status)
        self.assertNotIn("challenge-proof-must-not-persist", str(engine.events(case.case_id)))
        self.assertNotIn(
            digest({"3ds": "challenge-proof-must-not-persist", "bank_app": True}),
            str(engine.events(case.case_id)),
        )

    def test_timer_survives_and_requires_provider_proof_after_firing(self) -> None:
        adapter = purchase_adapter("timer-v1")
        transition = replace(
            adapter.transitions[0],
            id="auto_complete",
            actor=Actor.TIME,
            reversibility=Reversibility.CONDITIONAL,
            effect=EffectTemplate(
                "complete_after_timer",
                {"provider": "example_shop", "resource": "$intent.resource", "timer_id": "$provider.timer_id"},
                proof_requirements=("provider_status", "timer_expiry"),
            ),
        )
        adapter = replace(adapter, transitions=(transition,), required_constraints=("resource",))
        registry = self._register(adapter)
        engine = CaseEngine(self.directory / "timer.db", adapters=registry, effects=self.effects, grant_signer=self.signer)
        case = engine.create_case(adapter.key.ref, {"intent": {"resource": "job-1"}}, subject_id="user-1")
        timer_id = engine.schedule_timer(
            case.case_id,
            "auto_complete",
            isoformat(utc_now() - timedelta(seconds=1)),
            {"reason": "provider auto-completion window"},
            logical_key="job-1",
        )
        self.assertEqual(1, engine.fire_due_timers())
        self.assertEqual("waiting_external", engine.get_case(case.case_id).status)
        engine.record_external_transition(
            case.case_id,
            "auto_complete",
            {"timer_id": timer_id},
            {"provider_status": "completed", "timer_expiry": timer_id},
            logical_key="job-1-completion",
        )
        self.assertEqual("completed", engine.replay(case.case_id).status)

    def _register(self, adapter):
        registry = AdapterRegistry(self.directory / f"{adapter.key.policy_version}.db")
        report = AdapterVerifier(self.effects).verify(adapter)
        self.assertTrue(report.accepted, report.findings)
        registry.submit(adapter, report)
        evidence = {
            test: True
            for level in (PromotionLevel.OBSERVED, PromotionLevel.PREPARED, PromotionLevel.SUPERVISED)
            for test in PROMOTION_TESTS[level]
        }
        registry.promote(adapter.key.ref, PromotionLevel.SUPERVISED, evidence)
        return registry


if __name__ == "__main__":
    unittest.main()
