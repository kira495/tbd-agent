"""SQLite event-sourced case engine with effectively-once effect handling."""

from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass
from datetime import timedelta
from enum import StrEnum
from pathlib import Path
from typing import Any, Mapping, Protocol

from .canonical import canonical_json, digest, isoformat, random_id, stable_id, utc_now
from .database import connect
from .effects import (
    AuthorityKind,
    EffectDefinition,
    EffectRegistry,
    EffectRequest,
    ExecutionGrant,
    GrantSigner,
    RetryPolicy,
)
from .models import Actor, AdapterDraft, PrincipalGate, PromotionLevel
from .verification import AdapterRegistry


class CaseEngineError(RuntimeError):
    pass


class ConcurrencyError(CaseEngineError):
    pass


class BindingError(CaseEngineError):
    pass


class OutcomeKind(StrEnum):
    SUCCEEDED = "succeeded"
    DEFINITE_FAILURE = "definite_failure"
    AMBIGUOUS = "ambiguous"
    PRINCIPAL_REQUIRED = "principal_required"


@dataclass(frozen=True)
class ExecutionOutcome:
    kind: OutcomeKind
    proof: Mapping[str, Any]
    provider_reference: str | None = None
    message: str | None = None
    non_commit_proven: bool = False
    principal_gates: tuple[PrincipalGate, ...] = ()
    continuation_ref: str | None = None

    @classmethod
    def succeeded(cls, proof: Mapping[str, Any], provider_reference: str | None = None) -> "ExecutionOutcome":
        return cls(OutcomeKind.SUCCEEDED, proof, provider_reference)

    @classmethod
    def failed(cls, message: str, *, non_commit_proven: bool = False) -> "ExecutionOutcome":
        return cls(OutcomeKind.DEFINITE_FAILURE, {}, message=message, non_commit_proven=non_commit_proven)

    @classmethod
    def ambiguous(cls, message: str) -> "ExecutionOutcome":
        return cls(OutcomeKind.AMBIGUOUS, {}, message=message)

    @classmethod
    def principal_required(
        cls,
        gates: tuple[PrincipalGate, ...],
        continuation_ref: str,
        message: str | None = None,
    ) -> "ExecutionOutcome":
        """Checkpoint an encountered provider challenge without persisting it.

        ``continuation_ref`` must be an opaque handle owned by the principal-
        presence broker. The case ledger retains only its digest.
        """

        if not gates:
            raise ValueError("principal-required outcome must declare at least one gate")
        if not continuation_ref:
            raise ValueError("principal-required outcome needs an opaque continuation reference")
        return cls(
            OutcomeKind.PRINCIPAL_REQUIRED,
            {},
            message=message,
            principal_gates=tuple(dict.fromkeys(gates)),
            continuation_ref=continuation_ref,
        )


class EffectExecutor(Protocol):
    def execute(self, request: EffectRequest) -> ExecutionOutcome: ...


class EffectReconciler(Protocol):
    def reconcile(self, request: EffectRequest) -> ExecutionOutcome: ...


@dataclass(frozen=True)
class CaseProjection:
    case_id: str
    subject_id: str
    adapter_ref: str
    adapter_digest: str
    current_state: str
    status: str
    version: int
    context: Mapping[str, Any]


@dataclass(frozen=True)
class ClaimedWork:
    outbox_id: str
    kind: str
    effect_id: str
    request: EffectRequest


class CaseEngine:
    """Durable runtime for verified adapter transitions.

    The database commit before dispatch contains the planned request, exact grant,
    consumed-grant record, effect row, ledger event, and outbox row. A dispatch
    lease that expires after `effect_dispatch_started` is converted to reconcile.
    """

    def __init__(
        self,
        path: str | Path,
        *,
        adapters: AdapterRegistry,
        effects: EffectRegistry,
        grant_signer: GrantSigner,
        reconciliation_delay_seconds: float = 5.0,
    ) -> None:
        self.path = str(path)
        self.adapters = adapters
        self.effects = effects
        self.grant_signer = grant_signer
        self.reconciliation_delay_seconds = reconciliation_delay_seconds
        self._initialize()

    def _connect(self) -> sqlite3.Connection:
        connection = connect(self.path, timeout=30)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        connection.execute("PRAGMA journal_mode = WAL")
        connection.execute("PRAGMA busy_timeout = 30000")
        return connection

    def _initialize(self) -> None:
        with self._connect() as connection:
            connection.executescript(
                """
                CREATE TABLE IF NOT EXISTS cases (
                    case_id TEXT PRIMARY KEY,
                    subject_id TEXT NOT NULL,
                    adapter_ref TEXT NOT NULL,
                    adapter_digest TEXT NOT NULL,
                    current_state TEXT NOT NULL,
                    status TEXT NOT NULL,
                    version INTEGER NOT NULL,
                    context_json TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS case_events (
                    case_id TEXT NOT NULL REFERENCES cases(case_id),
                    sequence INTEGER NOT NULL,
                    event_id TEXT NOT NULL UNIQUE,
                    event_type TEXT NOT NULL,
                    data_json TEXT NOT NULL,
                    occurred_at TEXT NOT NULL,
                    idempotency_key TEXT,
                    previous_hash TEXT,
                    event_hash TEXT NOT NULL,
                    PRIMARY KEY(case_id, sequence),
                    UNIQUE(case_id, idempotency_key)
                );
                CREATE TABLE IF NOT EXISTS effects (
                    effect_id TEXT PRIMARY KEY,
                    case_id TEXT NOT NULL REFERENCES cases(case_id),
                    transition_id TEXT NOT NULL,
                    from_state TEXT NOT NULL,
                    target_state TEXT NOT NULL,
                    effect_type TEXT NOT NULL,
                    request_digest TEXT NOT NULL,
                    request_json TEXT NOT NULL,
                    status TEXT NOT NULL,
                    attempt_count INTEGER NOT NULL DEFAULT 0,
                    grant_id TEXT,
                    provider_reference TEXT,
                    proof_json TEXT,
                    last_error TEXT,
                    non_commit_proven INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    UNIQUE(case_id, transition_id, request_digest)
                );
                CREATE TABLE IF NOT EXISTS grants (
                    grant_id TEXT PRIMARY KEY,
                    grant_json TEXT NOT NULL,
                    effect_id TEXT NOT NULL REFERENCES effects(effect_id),
                    uses INTEGER NOT NULL,
                    consumed_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS principal_waits (
                    effect_id TEXT PRIMARY KEY REFERENCES effects(effect_id),
                    gates_json TEXT NOT NULL,
                    resume_mode TEXT NOT NULL CHECK(resume_mode IN ('dispatch','reconcile')),
                    continuation_digest TEXT,
                    status TEXT NOT NULL CHECK(status IN ('waiting','completed')),
                    requested_at TEXT NOT NULL,
                    completed_at TEXT,
                    proof_digest TEXT
                );
                CREATE TABLE IF NOT EXISTS outbox (
                    outbox_id TEXT PRIMARY KEY,
                    case_id TEXT NOT NULL REFERENCES cases(case_id),
                    effect_id TEXT NOT NULL REFERENCES effects(effect_id),
                    kind TEXT NOT NULL CHECK(kind IN ('dispatch','reconcile')),
                    status TEXT NOT NULL CHECK(status IN ('pending','leased','done')),
                    available_at TEXT NOT NULL,
                    lease_owner TEXT,
                    lease_until TEXT,
                    attempt_count INTEGER NOT NULL DEFAULT 0,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS timers (
                    timer_id TEXT PRIMARY KEY,
                    case_id TEXT NOT NULL REFERENCES cases(case_id),
                    transition_id TEXT NOT NULL,
                    due_at TEXT NOT NULL,
                    status TEXT NOT NULL CHECK(status IN ('scheduled','fired','cancelled')),
                    payload_json TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    fired_at TEXT
                );
                CREATE INDEX IF NOT EXISTS outbox_ready ON outbox(status, kind, available_at);
                CREATE INDEX IF NOT EXISTS timers_due ON timers(status, due_at);
                """
            )

    def create_case(
        self,
        adapter_ref: str,
        context: Mapping[str, Any],
        *,
        subject_id: str,
        case_id: str | None = None,
        idempotency_key: str | None = None,
    ) -> CaseProjection:
        adapter = self.adapters.require_level(adapter_ref, PromotionLevel.OBSERVED)
        case_id = case_id or (
            stable_id("case", {"adapter": adapter_ref, "subject": subject_id, "key": idempotency_key})
            if idempotency_key
            else random_id("case")
        )
        now = isoformat()
        with self._connect() as connection:
            try:
                connection.execute("BEGIN IMMEDIATE")
                connection.execute(
                    """
                    INSERT INTO cases(case_id, subject_id, adapter_ref, adapter_digest, current_state, status, version, context_json, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, 'active', 0, ?, ?, ?)
                    """,
                    (case_id, subject_id, adapter_ref, adapter.adapter_digest, adapter.initial_state, canonical_json(context), now, now),
                )
                self._append_event(
                    connection,
                    case_id,
                    "case_created",
                    {
                        "adapter_ref": adapter_ref,
                        "adapter_digest": adapter.adapter_digest,
                        "subject_id": subject_id,
                        "initial_state": adapter.initial_state,
                        "context": context,
                    },
                    idempotency_key=f"create:{idempotency_key}" if idempotency_key else None,
                )
            except sqlite3.IntegrityError:
                if idempotency_key:
                    return self.get_case(case_id)
                raise
        return self.get_case(case_id)

    def plan_transition(
        self,
        case_id: str,
        transition_id: str,
        *,
        bindings: Mapping[str, Any] | None = None,
        logical_key: str = "once",
        expected_version: int | None = None,
    ) -> EffectRequest:
        case = self.get_case(case_id)
        if expected_version is not None and case.version != expected_version:
            raise ConcurrencyError(f"expected case version {expected_version}, found {case.version}")
        if case.status not in {"active", "waiting_external"}:
            raise CaseEngineError(f"case cannot plan from status {case.status}")
        adapter = self._bound_adapter(case)
        transition = adapter.transition(transition_id)
        if transition.from_state != case.current_state:
            raise CaseEngineError(f"transition starts at {transition.from_state}, case is at {case.current_state}")
        if transition.effect is None:
            raise CaseEngineError("runtime transitions require a typed effect")
        definition = self.effects.find(transition.effect.effect_type)
        if definition is None:
            raise CaseEngineError(f"unknown effect is quarantined: {transition.effect.effect_type}")
        resolved_context = _deep_merge(dict(case.context), dict(bindings or {}))
        parameters = _resolve_bindings(transition.effect.parameters, resolved_context)
        definition.validate_parameters(parameters)
        effect_id = stable_id("eff", {"case_id": case_id, "transition_id": transition_id, "logical_key": logical_key})
        existing = self._effect(effect_id)
        if existing is not None:
            request = _request_from_json(existing["request_json"])
            if request.parameters != parameters:
                raise CaseEngineError("logical effect key was reused with different parameters")
            return request
        request = EffectRequest(
            effect_id=effect_id,
            effect_type=definition.name,
            adapter_ref=adapter.key.ref,
            adapter_digest=adapter.adapter_digest,
            case_id=case_id,
            transition_id=transition_id,
            parameters=parameters,
            requested_at=isoformat(),
        )
        now = isoformat()
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = self._locked_case(connection, case_id)
            if row["current_state"] != transition.from_state:
                raise ConcurrencyError("case state changed while planning effect")
            connection.execute(
                """
                INSERT INTO effects(
                    effect_id, case_id, transition_id, from_state, target_state, effect_type,
                    request_digest, request_json, status, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?)
                """,
                (
                    effect_id,
                    case_id,
                    transition_id,
                    transition.from_state,
                    transition.to_state,
                    definition.name,
                    request.request_digest,
                    canonical_json(request),
                    now,
                    now,
                ),
            )
            self._append_event(
                connection,
                case_id,
                "effect_planned",
                {"effect_id": effect_id, "transition_id": transition_id, "request_digest": request.request_digest},
                idempotency_key=f"plan:{effect_id}",
            )
        return request

    def authorize_transition(self, request: EffectRequest, grant: ExecutionGrant | None = None) -> None:
        effect = self._required_effect(request.effect_id)
        case = self.get_case(request.case_id)
        adapter = self._bound_adapter(case)
        transition = adapter.transition(request.transition_id)
        definition = self.effects.get(request.effect_type)
        if effect["request_digest"] != request.request_digest:
            raise CaseEngineError("effect request does not match persisted plan")
        if case.current_state != transition.from_state:
            raise ConcurrencyError("case moved after effect was planned")
        self.adapters.require_level(adapter.key.ref, definition.minimum_promotion)
        if definition.authority in {AuthorityKind.EXTERNAL_ACTOR}:
            raise CaseEngineError("external-actor transitions are recorded from provider evidence, not authorized for dispatch")
        if definition.authority in {AuthorityKind.TYPED_GRANT, AuthorityKind.PRINCIPAL_ONLY}:
            if grant is None:
                raise PermissionError("typed execution grant required")
            self.grant_signer.verify(grant, request, definition, expected_subject_id=case.subject_id)
        elif grant is not None:
            raise PermissionError("effect does not accept a user execution grant")

        now = isoformat()
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            current_effect = connection.execute("SELECT * FROM effects WHERE effect_id = ?", (request.effect_id,)).fetchone()
            if current_effect is None:
                raise KeyError(request.effect_id)
            if current_effect["status"] in {"authorized", "awaiting_principal", "dispatching", "unknown", "succeeded"}:
                return
            if current_effect["status"] != "planned":
                raise CaseEngineError(f"cannot authorize effect in status {current_effect['status']}")
            case_row = self._locked_case(connection, request.case_id)
            if case_row["current_state"] != transition.from_state:
                raise ConcurrencyError("case state changed before authorization commit")
            grant_id: str | None = None
            if grant is not None:
                grant_id = grant.grant_id
                connection.execute(
                    "INSERT INTO grants(grant_id, grant_json, effect_id, uses, consumed_at) VALUES (?, ?, ?, 1, ?)",
                    (grant_id, canonical_json(grant), request.effect_id, now),
                )
            if definition.authority is AuthorityKind.PRINCIPAL_ONLY:
                status = "awaiting_principal"
                case_status = "waiting_principal"
                event = "principal_handoff_requested"
            elif transition.effect.principal_gates:
                status = "awaiting_principal"
                case_status = "waiting_principal"
                event = "principal_stepup_requested"
            else:
                status = "authorized"
                case_status = "active"
                event = "effect_authorized"
            connection.execute(
                "UPDATE effects SET status = ?, grant_id = ?, updated_at = ? WHERE effect_id = ?",
                (status, grant_id, now, request.effect_id),
            )
            if status == "awaiting_principal" and definition.authority is not AuthorityKind.PRINCIPAL_ONLY:
                connection.execute(
                    """
                    INSERT INTO principal_waits(
                        effect_id, gates_json, resume_mode, continuation_digest,
                        status, requested_at
                    ) VALUES (?, ?, 'dispatch', NULL, 'waiting', ?)
                    """,
                    (
                        request.effect_id,
                        canonical_json([gate.value for gate in transition.effect.principal_gates]),
                        now,
                    ),
                )
            connection.execute("UPDATE cases SET status = ?, updated_at = ? WHERE case_id = ?", (case_status, now, request.case_id))
            self._append_event(
                connection,
                request.case_id,
                event,
                {
                    "effect_id": request.effect_id,
                    "grant_id": grant_id,
                    "principal_gates": [gate.value for gate in transition.effect.principal_gates],
                    "possible_principal_gates": [gate.value for gate in transition.effect.possible_principal_gates],
                },
                idempotency_key=f"authorize:{request.effect_id}",
            )
            if status == "authorized":
                outbox_id = stable_id("out", {"kind": "dispatch", "effect_id": request.effect_id})
                connection.execute(
                    """
                    INSERT INTO outbox(outbox_id, case_id, effect_id, kind, status, available_at, updated_at)
                    VALUES (?, ?, ?, 'dispatch', 'pending', ?, ?)
                    """,
                    (outbox_id, request.case_id, request.effect_id, now, now),
                )
                self._append_event(
                    connection,
                    request.case_id,
                    "predispatch_checkpoint_committed",
                    {"effect_id": request.effect_id, "outbox_id": outbox_id},
                    idempotency_key=f"checkpoint:{request.effect_id}",
                )

    def resume_after_principal_gates(self, effect_id: str, gate_proof: Mapping[str, Any]) -> None:
        """Resume an agent effect after a principal completes typed step-up gates.

        Only a digest is retained. OTPs, biometric samples, passkey assertions,
        and bank challenge payloads belong in the principal-presence broker.
        """

        effect = self._required_effect(effect_id)
        if effect["status"] != "awaiting_principal":
            raise CaseEngineError(f"principal step-up is {effect['status']}")
        request = _request_from_json(effect["request_json"])
        definition = self.effects.get(effect["effect_type"])
        if definition.authority is AuthorityKind.PRINCIPAL_ONLY:
            raise CaseEngineError("principal-only effects complete through principal effect proof")
        case = self.get_case(effect["case_id"])
        self._bound_adapter(case)
        with self._connect() as connection:
            wait = connection.execute(
                "SELECT * FROM principal_waits WHERE effect_id = ? AND status = 'waiting'",
                (effect_id,),
            ).fetchone()
        if wait is None:
            raise CaseEngineError("effect has no active principal step-up")
        gates = tuple(PrincipalGate(value) for value in json.loads(wait["gates_json"]))
        resume_mode = str(wait["resume_mode"])
        missing = sorted(gate.value for gate in gates if not gate_proof.get(gate.value))
        if missing:
            raise PermissionError(f"principal gates are incomplete: {missing}")
        self.adapters.require_level(request.adapter_ref, definition.minimum_promotion)
        if not effect["grant_id"]:
            raise PermissionError("step-up effect has no persisted execution grant")
        grant = self._grant(effect["grant_id"])
        self.grant_signer.verify(
            grant,
            request,
            definition,
            expected_subject_id=case.subject_id,
        )
        now = isoformat()
        proof_receipt = digest(
            {
                "receipt": random_id("presence"),
                "effect_id": effect_id,
                "gates": [gate.value for gate in gates],
            }
        )
        outbox_id = stable_id("out", {"kind": "dispatch", "effect_id": effect_id})
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            current = connection.execute("SELECT status FROM effects WHERE effect_id = ?", (effect_id,)).fetchone()
            if current is None or current["status"] != "awaiting_principal":
                raise ConcurrencyError("principal step-up state changed")
            case_row = self._locked_case(connection, effect["case_id"])
            if case_row["current_state"] != effect["from_state"]:
                raise ConcurrencyError("case moved while awaiting principal step-up")
            next_effect_status = "authorized" if resume_mode == "dispatch" else "unknown"
            next_case_status = "active" if resume_mode == "dispatch" else "waiting_reconciliation"
            connection.execute(
                "UPDATE effects SET status = ?, updated_at = ? WHERE effect_id = ?",
                (next_effect_status, now, effect_id),
            )
            connection.execute(
                "UPDATE cases SET status = ?, updated_at = ? WHERE case_id = ?",
                (next_case_status, now, effect["case_id"]),
            )
            connection.execute(
                """
                UPDATE principal_waits
                SET status = 'completed', completed_at = ?, proof_digest = ?
                WHERE effect_id = ? AND status = 'waiting'
                """,
                (now, proof_receipt, effect_id),
            )
            self._append_event(
                connection,
                effect["case_id"],
                "principal_stepup_completed",
                {
                    "effect_id": effect_id,
                    "gates": [gate.value for gate in gates],
                    "proof_digest": proof_receipt,
                    "resume_mode": resume_mode,
                },
                idempotency_key=f"stepup-completed:{effect_id}",
            )
            if resume_mode == "dispatch":
                connection.execute(
                    """
                    INSERT INTO outbox(outbox_id, case_id, effect_id, kind, status, available_at, updated_at)
                    VALUES (?, ?, ?, 'dispatch', 'pending', ?, ?)
                    """,
                    (outbox_id, effect["case_id"], effect_id, now, now),
                )
                self._append_event(
                    connection,
                    effect["case_id"],
                    "predispatch_checkpoint_committed",
                    {"effect_id": effect_id, "outbox_id": outbox_id},
                    idempotency_key=f"checkpoint:{effect_id}",
                )
            else:
                changed = connection.execute(
                    """
                    UPDATE outbox
                    SET kind = 'reconcile', status = 'pending', available_at = ?,
                        lease_owner = NULL, lease_until = NULL, updated_at = ?
                    WHERE effect_id = ?
                    """,
                    (now, now, effect_id),
                ).rowcount
                if changed != 1:
                    raise ConcurrencyError("dynamic step-up lost its dispatch checkpoint")

    def complete_principal_handoff(self, effect_id: str, proof: Mapping[str, Any]) -> None:
        effect = self._required_effect(effect_id)
        definition = self.effects.get(effect["effect_type"])
        if definition.authority is not AuthorityKind.PRINCIPAL_ONLY:
            raise CaseEngineError("effect is not a principal handoff")
        if effect["status"] != "awaiting_principal":
            raise CaseEngineError(f"principal handoff is {effect['status']}")
        self._validate_proof(definition, proof)
        self._finish_success(effect_id, proof, provider_reference=None, event_type="principal_effect_verified")

    def record_external_transition(
        self,
        case_id: str,
        transition_id: str,
        parameters: Mapping[str, Any],
        proof: Mapping[str, Any],
        *,
        logical_key: str,
    ) -> str:
        request = self.plan_transition(case_id, transition_id, bindings={"provider": parameters}, logical_key=logical_key)
        definition = self.effects.get(request.effect_type)
        if definition.authority is not AuthorityKind.EXTERNAL_ACTOR:
            raise CaseEngineError("transition is not driven by an external actor")
        self.adapters.require_level(request.adapter_ref, definition.minimum_promotion)
        self._validate_proof(definition, proof)
        self._finish_success(request.effect_id, proof, provider_reference=str(proof.get("provider_reference") or ""), event_type="external_transition_verified")
        return request.effect_id

    def schedule_timer(
        self,
        case_id: str,
        transition_id: str,
        due_at: str,
        payload: Mapping[str, Any],
        *,
        logical_key: str,
    ) -> str:
        case = self.get_case(case_id)
        adapter = self._bound_adapter(case)
        transition = adapter.transition(transition_id)
        if transition.actor is not Actor.TIME:
            raise CaseEngineError("only time-actor transitions can be scheduled")
        timer_id = stable_id("timer", {"case": case_id, "transition": transition_id, "key": logical_key})
        now = isoformat()
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute(
                """
                INSERT OR IGNORE INTO timers(timer_id, case_id, transition_id, due_at, status, payload_json, created_at)
                VALUES (?, ?, ?, ?, 'scheduled', ?, ?)
                """,
                (timer_id, case_id, transition_id, due_at, canonical_json(payload), now),
            )
            self._append_event(
                connection,
                case_id,
                "timer_scheduled",
                {"timer_id": timer_id, "transition_id": transition_id, "due_at": due_at},
                idempotency_key=f"timer:{timer_id}",
                ignore_duplicate=True,
            )
        return timer_id

    def fire_due_timers(self, *, limit: int = 100) -> int:
        now = isoformat()
        fired = 0
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            rows = connection.execute(
                "SELECT * FROM timers WHERE status = 'scheduled' AND due_at <= ? ORDER BY due_at LIMIT ?", (now, limit)
            ).fetchall()
            for row in rows:
                changed = connection.execute(
                    "UPDATE timers SET status = 'fired', fired_at = ? WHERE timer_id = ? AND status = 'scheduled'",
                    (now, row["timer_id"]),
                ).rowcount
                if not changed:
                    continue
                connection.execute("UPDATE cases SET status = 'waiting_external', updated_at = ? WHERE case_id = ?", (now, row["case_id"]))
                self._append_event(
                    connection,
                    row["case_id"],
                    "timer_fired",
                    {"timer_id": row["timer_id"], "transition_id": row["transition_id"], "payload": json.loads(row["payload_json"])},
                    idempotency_key=f"timer-fired:{row['timer_id']}",
                )
                fired += 1
        return fired

    def recover_expired_leases(self) -> int:
        now = isoformat()
        recovered = 0
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            rows = connection.execute(
                "SELECT * FROM outbox WHERE status = 'leased' AND lease_until <= ?", (now,)
            ).fetchall()
            for row in rows:
                effect_status = connection.execute(
                    "SELECT status FROM effects WHERE effect_id = ?", (row["effect_id"],)
                ).fetchone()["status"]
                if effect_status in {"succeeded", "failed"}:
                    connection.execute(
                        "UPDATE outbox SET status = 'done', lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE outbox_id = ?",
                        (now, row["outbox_id"]),
                    )
                    recovered += 1
                    continue
                started = connection.execute(
                    "SELECT 1 FROM case_events WHERE case_id = ? AND event_type = 'effect_dispatch_started' AND json_extract(data_json, '$.effect_id') = ? LIMIT 1",
                    (row["case_id"], row["effect_id"]),
                ).fetchone()
                kind = "reconcile" if row["kind"] == "dispatch" and started else row["kind"]
                connection.execute(
                    "UPDATE outbox SET kind = ?, status = 'pending', lease_owner = NULL, lease_until = NULL, available_at = ?, updated_at = ? WHERE outbox_id = ?",
                    (kind, now, now, row["outbox_id"]),
                )
                if kind == "reconcile":
                    connection.execute("UPDATE effects SET status = 'unknown', updated_at = ? WHERE effect_id = ?", (now, row["effect_id"]))
                    connection.execute("UPDATE cases SET status = 'waiting_reconciliation', updated_at = ? WHERE case_id = ?", (now, row["case_id"]))
                    self._append_event(
                        connection,
                        row["case_id"],
                        "dispatch_lease_recovered_to_reconciliation",
                        {"effect_id": row["effect_id"], "outbox_id": row["outbox_id"]},
                        idempotency_key=f"recover:{row['outbox_id']}:{row['attempt_count']}",
                        ignore_duplicate=True,
                    )
                recovered += 1
        return recovered

    def run_dispatch_once(self, worker_id: str, executor: EffectExecutor) -> bool:
        work = self._claim("dispatch", worker_id)
        if work is None:
            return False
        effect = self._required_effect(work.effect_id)
        definition = self.effects.get(work.request.effect_type)
        try:
            self.adapters.require_level(work.request.adapter_ref, definition.minimum_promotion)
            if definition.authority in {AuthorityKind.TYPED_GRANT, AuthorityKind.PRINCIPAL_ONLY}:
                if not effect["grant_id"]:
                    raise PermissionError("persisted effect has no execution grant")
                grant = self._grant(effect["grant_id"])
                self.grant_signer.verify(
                    grant,
                    work.request,
                    definition,
                    expected_subject_id=self.get_case(work.request.case_id).subject_id,
                )
        except Exception as exc:
            # Pre-dispatch authorization/registry failures are definite and safe.
            self._record_predispatch_failure(work, f"{type(exc).__name__}: {exc}")
            return True
        self._mark_dispatch_started(work, worker_id)
        try:
            outcome = executor.execute(work.request)
        except Exception as exc:  # the provider may have committed before a transport exception
            outcome = ExecutionOutcome.ambiguous(f"executor raised {type(exc).__name__}: {exc}")
        self._record_outcome(work, outcome, reconciliation=False)
        return True

    def run_reconciliation_once(self, worker_id: str, reconciler: EffectReconciler) -> bool:
        work = self._claim("reconcile", worker_id)
        if work is None:
            return False
        try:
            outcome = reconciler.reconcile(work.request)
        except Exception as exc:
            outcome = ExecutionOutcome.ambiguous(f"reconciler raised {type(exc).__name__}: {exc}")
        self._record_outcome(work, outcome, reconciliation=True)
        return True

    def retry_after_non_commit(self, effect_id: str, grant: ExecutionGrant | None = None) -> None:
        effect = self._required_effect(effect_id)
        if effect["status"] != "failed" or not effect["non_commit_proven"]:
            raise CaseEngineError("retry requires a reconciled proof of non-commit")
        request = _request_from_json(effect["request_json"])
        definition = self.effects.get(effect["effect_type"])
        if definition.retry_policy is RetryPolicy.NEVER:
            raise CaseEngineError("effect retry policy is never")
        if definition.authority is AuthorityKind.TYPED_GRANT:
            if grant is None:
                raise PermissionError("fresh grant required for retry")
            self.grant_signer.verify(
                grant,
                request,
                definition,
                expected_subject_id=self.get_case(request.case_id).subject_id,
            )
        now = isoformat()
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            if grant is not None:
                connection.execute(
                    "INSERT INTO grants(grant_id, grant_json, effect_id, uses, consumed_at) VALUES (?, ?, ?, 1, ?)",
                    (grant.grant_id, canonical_json(grant), effect_id, now),
                )
            connection.execute(
                "UPDATE effects SET status = 'authorized', grant_id = COALESCE(?, grant_id), non_commit_proven = 0, updated_at = ? WHERE effect_id = ?",
                (grant.grant_id if grant else None, now, effect_id),
            )
            connection.execute(
                "UPDATE outbox SET kind = 'dispatch', status = 'pending', available_at = ?, lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE effect_id = ?",
                (now, now, effect_id),
            )
            connection.execute("UPDATE cases SET status = 'active', updated_at = ? WHERE case_id = ?", (now, effect["case_id"]))
            self._append_event(
                connection,
                effect["case_id"],
                "effect_retry_authorized_after_non_commit",
                {"effect_id": effect_id, "grant_id": grant.grant_id if grant else None},
                idempotency_key=f"retry:{effect_id}:{grant.grant_id if grant else effect['attempt_count']}",
            )

    def get_case(self, case_id: str) -> CaseProjection:
        with self._connect() as connection:
            row = connection.execute("SELECT * FROM cases WHERE case_id = ?", (case_id,)).fetchone()
        if row is None:
            raise KeyError(case_id)
        return CaseProjection(
            case_id=row["case_id"],
            subject_id=row["subject_id"],
            adapter_ref=row["adapter_ref"],
            adapter_digest=row["adapter_digest"],
            current_state=row["current_state"],
            status=row["status"],
            version=int(row["version"]),
            context=json.loads(row["context_json"]),
        )

    def replay(self, case_id: str) -> CaseProjection:
        persisted = self.get_case(case_id)
        events = self.events(case_id)
        if not events or events[0]["event_type"] != "case_created":
            raise CaseEngineError("case ledger has no creation event")
        previous_hash: str | None = None
        try:
            state = events[0]["data"]["initial_state"]
        except (KeyError, TypeError) as exc:
            raise CaseEngineError("case creation event is malformed") from exc
        status = "active"
        for expected_sequence, event in enumerate(events, 1):
            if event["sequence"] != expected_sequence:
                raise CaseEngineError("case ledger sequence has a gap")
            if event["previous_hash"] != previous_hash:
                raise CaseEngineError("case ledger hash-chain predecessor mismatch")
            calculated = digest(
                {
                    "case_id": case_id,
                    "sequence": event["sequence"],
                    "event_id": event["event_id"],
                    "event_type": event["event_type"],
                    "data": event["data"],
                    "occurred_at": event["occurred_at"],
                    "previous_hash": previous_hash,
                }
            )
            if calculated != event["event_hash"]:
                raise CaseEngineError("case ledger event hash mismatch")
            previous_hash = event["event_hash"]
            kind = event["event_type"]
            data = event["data"]
            if kind in {"effect_verified", "principal_effect_verified", "external_transition_verified"}:
                state = data["target_state"]
                status = "completed" if data.get("terminal") else "active"
            elif kind in {"principal_handoff_requested", "principal_stepup_requested"}:
                status = "waiting_principal"
            elif kind == "principal_stepup_completed":
                status = "waiting_reconciliation" if data.get("resume_mode") == "reconcile" else "active"
            elif kind in {"effect_ambiguous", "dispatch_lease_recovered_to_reconciliation"}:
                status = "waiting_reconciliation"
            elif kind == "timer_fired":
                status = "waiting_external"
            elif kind in {"effect_failed", "predispatch_failed"}:
                status = "active"
        replayed = CaseProjection(
            case_id=case_id,
            subject_id=events[0]["data"]["subject_id"],
            adapter_ref=events[0]["data"]["adapter_ref"],
            adapter_digest=events[0]["data"]["adapter_digest"],
            current_state=state,
            status=status,
            version=len(events),
            context=events[0]["data"]["context"],
        )
        if (
            replayed.current_state != persisted.current_state
            or replayed.status != persisted.status
            or replayed.version != persisted.version
            or replayed.adapter_digest != persisted.adapter_digest
            or replayed.subject_id != persisted.subject_id
        ):
            raise CaseEngineError("materialized case projection diverges from ledger replay")
        return replayed

    def events(self, case_id: str) -> list[dict[str, Any]]:
        with self._connect() as connection:
            rows = connection.execute("SELECT * FROM case_events WHERE case_id = ? ORDER BY sequence", (case_id,)).fetchall()
        return [
            {
                "sequence": int(row["sequence"]),
                "event_id": row["event_id"],
                "event_type": row["event_type"],
                "data": json.loads(row["data_json"]),
                "occurred_at": row["occurred_at"],
                "idempotency_key": row["idempotency_key"],
                "previous_hash": row["previous_hash"],
                "event_hash": row["event_hash"],
            }
            for row in rows
        ]

    def receipt(self, case_id: str) -> dict[str, Any]:
        case = self.replay(case_id)
        with self._connect() as connection:
            rows = connection.execute(
                "SELECT effect_id, effect_type, request_digest, status, provider_reference, proof_json FROM effects WHERE case_id = ? ORDER BY created_at",
                (case_id,),
            ).fetchall()
        return {
            "case_id": case_id,
            "subject_id": case.subject_id,
            "adapter_ref": case.adapter_ref,
            "adapter_digest": case.adapter_digest,
            "state": case.current_state,
            "status": case.status,
            "ledger_head": self.events(case_id)[-1]["event_hash"],
            "effects": [
                {
                    "effect_id": row["effect_id"],
                    "effect_type": row["effect_type"],
                    "request_digest": row["request_digest"],
                    "status": row["status"],
                    "provider_reference": row["provider_reference"],
                    "proof": json.loads(row["proof_json"]) if row["proof_json"] else None,
                }
                for row in rows
            ],
        }

    def _bound_adapter(self, case: CaseProjection) -> AdapterDraft:
        adapter = self.adapters.get(case.adapter_ref)
        if adapter.adapter_digest != case.adapter_digest:
            raise CaseEngineError("case adapter digest no longer matches registry")
        return adapter

    def _claim(self, kind: str, worker_id: str, lease: timedelta = timedelta(seconds=30)) -> ClaimedWork | None:
        self.recover_expired_leases()
        now = utc_now()
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                "SELECT * FROM outbox WHERE kind = ? AND status = 'pending' AND available_at <= ? ORDER BY available_at, outbox_id LIMIT 1",
                (kind, isoformat(now)),
            ).fetchone()
            if row is None:
                return None
            changed = connection.execute(
                """
                UPDATE outbox SET status = 'leased', lease_owner = ?, lease_until = ?, attempt_count = attempt_count + 1, updated_at = ?
                WHERE outbox_id = ? AND status = 'pending'
                """,
                (worker_id, isoformat(now + lease), isoformat(now), row["outbox_id"]),
            ).rowcount
            if not changed:
                return None
            effect = connection.execute("SELECT request_json FROM effects WHERE effect_id = ?", (row["effect_id"],)).fetchone()
            return ClaimedWork(row["outbox_id"], kind, row["effect_id"], _request_from_json(effect["request_json"]))

    def _mark_dispatch_started(self, work: ClaimedWork, worker_id: str) -> None:
        now = isoformat()
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            outbox = connection.execute("SELECT * FROM outbox WHERE outbox_id = ?", (work.outbox_id,)).fetchone()
            if outbox is None or outbox["status"] != "leased" or outbox["lease_owner"] != worker_id:
                raise ConcurrencyError("dispatch lease was lost")
            connection.execute(
                "UPDATE effects SET status = 'dispatching', attempt_count = attempt_count + 1, updated_at = ? WHERE effect_id = ?",
                (now, work.effect_id),
            )
            self._append_event(
                connection,
                work.request.case_id,
                "effect_dispatch_started",
                {"effect_id": work.effect_id, "request_digest": work.request.request_digest},
                idempotency_key=f"dispatch-start:{work.effect_id}:{outbox['attempt_count']}",
            )

    def _record_outcome(self, work: ClaimedWork, outcome: ExecutionOutcome, *, reconciliation: bool) -> None:
        definition = self.effects.get(work.request.effect_type)
        if outcome.kind is OutcomeKind.SUCCEEDED:
            try:
                self._validate_proof(definition, outcome.proof)
            except CaseEngineError as exc:
                outcome = ExecutionOutcome.ambiguous(f"success response lacked proof: {exc}")
        if outcome.kind is OutcomeKind.SUCCEEDED:
            self._finish_success(
                work.effect_id,
                outcome.proof,
                outcome.provider_reference,
                event_type="effect_verified",
                outbox_id=work.outbox_id,
            )
        elif outcome.kind is OutcomeKind.DEFINITE_FAILURE:
            self._finish_failure(work, outcome, reconciliation=reconciliation)
        elif outcome.kind is OutcomeKind.PRINCIPAL_REQUIRED:
            self._mark_principal_required(work, outcome)
        else:
            self._mark_ambiguous(work, outcome.message or "provider outcome is ambiguous")

    def _mark_principal_required(self, work: ClaimedWork, outcome: ExecutionOutcome) -> None:
        """Wait only after a provider actually raises a conditional challenge."""

        if not outcome.principal_gates or not outcome.continuation_ref:
            raise CaseEngineError("principal-required outcome is incomplete")
        now = isoformat()
        gates = [gate.value for gate in outcome.principal_gates]
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            current = connection.execute(
                "SELECT status FROM effects WHERE effect_id = ?", (work.effect_id,)
            ).fetchone()
            if current is None or current["status"] not in {"dispatching", "unknown"}:
                raise ConcurrencyError("effect cannot enter a principal wait from its current state")
            connection.execute(
                "UPDATE effects SET status = 'awaiting_principal', last_error = ?, updated_at = ? WHERE effect_id = ?",
                (outcome.message, now, work.effect_id),
            )
            connection.execute(
                "UPDATE cases SET status = 'waiting_principal', updated_at = ? WHERE case_id = ?",
                (now, work.request.case_id),
            )
            connection.execute(
                """
                INSERT INTO principal_waits(
                    effect_id, gates_json, resume_mode, continuation_digest,
                    status, requested_at
                ) VALUES (?, ?, 'reconcile', ?, 'waiting', ?)
                ON CONFLICT(effect_id) DO UPDATE SET
                    gates_json = excluded.gates_json,
                    resume_mode = 'reconcile',
                    continuation_digest = excluded.continuation_digest,
                    status = 'waiting',
                    requested_at = excluded.requested_at,
                    completed_at = NULL,
                    proof_digest = NULL
                """,
                (work.effect_id, canonical_json(gates), digest(outcome.continuation_ref), now),
            )
            connection.execute(
                """
                UPDATE outbox SET status = 'done', lease_owner = NULL, lease_until = NULL, updated_at = ?
                WHERE outbox_id = ?
                """,
                (now, work.outbox_id),
            )
            self._append_event(
                connection,
                work.request.case_id,
                "principal_stepup_requested",
                {
                    "effect_id": work.effect_id,
                    "principal_gates": gates,
                    "continuation_digest": digest(outcome.continuation_ref),
                    "encountered_live": True,
                },
                idempotency_key=f"dynamic-stepup:{work.effect_id}:{digest(gates)}",
            )

    def _finish_success(
        self,
        effect_id: str,
        proof: Mapping[str, Any],
        provider_reference: str | None,
        *,
        event_type: str,
        outbox_id: str | None = None,
    ) -> None:
        effect = self._required_effect(effect_id)
        case = self.get_case(effect["case_id"])
        adapter = self._bound_adapter(case)
        transition = adapter.transition(effect["transition_id"])
        terminal = next((state.terminal for state in adapter.states if state.id == transition.to_state), False)
        now = isoformat()
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            current = connection.execute("SELECT status FROM effects WHERE effect_id = ?", (effect_id,)).fetchone()
            if current["status"] == "succeeded":
                return
            case_row = self._locked_case(connection, effect["case_id"])
            if case_row["current_state"] != transition.from_state:
                raise ConcurrencyError("case state changed before effect proof arrived")
            connection.execute(
                """
                UPDATE effects SET status = 'succeeded', provider_reference = ?, proof_json = ?, last_error = NULL,
                    non_commit_proven = 0, updated_at = ? WHERE effect_id = ?
                """,
                (provider_reference, canonical_json(proof), now, effect_id),
            )
            connection.execute(
                "UPDATE cases SET current_state = ?, status = ?, updated_at = ? WHERE case_id = ?",
                (transition.to_state, "completed" if terminal else "active", now, effect["case_id"]),
            )
            if outbox_id is not None:
                connection.execute(
                    "UPDATE outbox SET status = 'done', lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE outbox_id = ?",
                    (now, outbox_id),
                )
            self._append_event(
                connection,
                effect["case_id"],
                event_type,
                {
                    "effect_id": effect_id,
                    "transition_id": transition.id,
                    "target_state": transition.to_state,
                    "terminal": terminal,
                    "provider_reference": provider_reference,
                    "proof_digest": digest(proof),
                },
                idempotency_key=f"verified:{effect_id}",
            )

    def _finish_failure(self, work: ClaimedWork, outcome: ExecutionOutcome, *, reconciliation: bool) -> None:
        now = isoformat()
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute(
                "UPDATE effects SET status = 'failed', last_error = ?, non_commit_proven = ?, updated_at = ? WHERE effect_id = ?",
                (outcome.message, int(outcome.non_commit_proven), now, work.effect_id),
            )
            connection.execute("UPDATE cases SET status = 'active', updated_at = ? WHERE case_id = ?", (now, work.request.case_id))
            connection.execute(
                "UPDATE outbox SET status = 'done', lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE outbox_id = ?",
                (now, work.outbox_id),
            )
            self._append_event(
                connection,
                work.request.case_id,
                "effect_failed",
                {
                    "effect_id": work.effect_id,
                    "message": outcome.message,
                    "non_commit_proven": outcome.non_commit_proven,
                    "source": "reconciliation" if reconciliation else "dispatch",
                },
                idempotency_key=f"failed:{work.effect_id}:{'reconcile' if reconciliation else 'dispatch'}:{outcome.non_commit_proven}",
                ignore_duplicate=True,
            )

    def _mark_ambiguous(self, work: ClaimedWork, message: str) -> None:
        now = isoformat()
        later = isoformat(utc_now() + timedelta(seconds=self.reconciliation_delay_seconds))
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute(
                "UPDATE effects SET status = 'unknown', last_error = ?, updated_at = ? WHERE effect_id = ?",
                (message, now, work.effect_id),
            )
            connection.execute("UPDATE cases SET status = 'waiting_reconciliation', updated_at = ? WHERE case_id = ?", (now, work.request.case_id))
            connection.execute(
                """
                UPDATE outbox SET kind = 'reconcile', status = 'pending', available_at = ?, lease_owner = NULL,
                    lease_until = NULL, updated_at = ? WHERE outbox_id = ?
                """,
                (later, now, work.outbox_id),
            )
            self._append_event(
                connection,
                work.request.case_id,
                "effect_ambiguous",
                {"effect_id": work.effect_id, "message": message},
                idempotency_key=f"ambiguous:{work.effect_id}:{digest(message)}",
                ignore_duplicate=True,
            )

    def _record_predispatch_failure(self, work: ClaimedWork, message: str) -> None:
        now = isoformat()
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute("UPDATE effects SET status = 'failed', last_error = ?, updated_at = ? WHERE effect_id = ?", (message, now, work.effect_id))
            connection.execute("UPDATE outbox SET status = 'done', lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE outbox_id = ?", (now, work.outbox_id))
            connection.execute("UPDATE cases SET status = 'active', updated_at = ? WHERE case_id = ?", (now, work.request.case_id))
            self._append_event(
                connection,
                work.request.case_id,
                "predispatch_failed",
                {"effect_id": work.effect_id, "message": message},
                idempotency_key=f"predispatch-failed:{work.effect_id}:{digest(message)}",
                ignore_duplicate=True,
            )

    @staticmethod
    def _validate_proof(definition: EffectDefinition, proof: Mapping[str, Any]) -> None:
        missing = sorted(name for name in definition.proof_requirements if not proof.get(name))
        if missing:
            raise CaseEngineError(f"provider proof missing: {missing}")

    def _effect(self, effect_id: str) -> sqlite3.Row | None:
        with self._connect() as connection:
            return connection.execute("SELECT * FROM effects WHERE effect_id = ?", (effect_id,)).fetchone()

    def _required_effect(self, effect_id: str) -> sqlite3.Row:
        row = self._effect(effect_id)
        if row is None:
            raise KeyError(effect_id)
        return row

    def _grant(self, grant_id: str) -> ExecutionGrant:
        with self._connect() as connection:
            row = connection.execute("SELECT grant_json FROM grants WHERE grant_id = ?", (grant_id,)).fetchone()
        if row is None:
            raise KeyError(grant_id)
        return ExecutionGrant(**json.loads(row["grant_json"]))

    @staticmethod
    def _locked_case(connection: sqlite3.Connection, case_id: str) -> sqlite3.Row:
        row = connection.execute("SELECT * FROM cases WHERE case_id = ?", (case_id,)).fetchone()
        if row is None:
            raise KeyError(case_id)
        return row

    @staticmethod
    def _append_event(
        connection: sqlite3.Connection,
        case_id: str,
        event_type: str,
        data: Mapping[str, Any],
        *,
        idempotency_key: str | None = None,
        ignore_duplicate: bool = False,
    ) -> int:
        if idempotency_key:
            existing = connection.execute(
                "SELECT sequence FROM case_events WHERE case_id = ? AND idempotency_key = ?", (case_id, idempotency_key)
            ).fetchone()
            if existing is not None:
                if ignore_duplicate:
                    return int(existing["sequence"])
                raise ConcurrencyError(f"duplicate event idempotency key: {idempotency_key}")
        prior = connection.execute(
            "SELECT sequence, event_hash FROM case_events WHERE case_id = ? ORDER BY sequence DESC LIMIT 1", (case_id,)
        ).fetchone()
        sequence = int(prior["sequence"]) + 1 if prior else 1
        previous_hash = prior["event_hash"] if prior else None
        occurred_at = isoformat()
        event_id = random_id("evt")
        event_hash = digest(
            {
                "case_id": case_id,
                "sequence": sequence,
                "event_id": event_id,
                "event_type": event_type,
                "data": data,
                "occurred_at": occurred_at,
                "previous_hash": previous_hash,
            }
        )
        connection.execute(
            """
            INSERT INTO case_events(
                case_id, sequence, event_id, event_type, data_json, occurred_at,
                idempotency_key, previous_hash, event_hash
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (case_id, sequence, event_id, event_type, canonical_json(data), occurred_at, idempotency_key, previous_hash, event_hash),
        )
        connection.execute("UPDATE cases SET version = ?, updated_at = ? WHERE case_id = ?", (sequence, occurred_at, case_id))
        return sequence


def _request_from_json(value: str) -> EffectRequest:
    data = json.loads(value)
    return EffectRequest(
        effect_id=data["effect_id"],
        effect_type=data["effect_type"],
        adapter_ref=data["adapter_ref"],
        adapter_digest=data["adapter_digest"],
        case_id=data["case_id"],
        transition_id=data["transition_id"],
        parameters=data["parameters"],
        requested_at=data["requested_at"],
    )


def _deep_merge(base: dict[str, Any], overlay: Mapping[str, Any]) -> dict[str, Any]:
    result = dict(base)
    for key, value in overlay.items():
        if isinstance(value, Mapping) and isinstance(result.get(key), Mapping):
            result[key] = _deep_merge(dict(result[key]), value)
        else:
            result[key] = value
    return result


def _resolve_bindings(value: Any, context: Mapping[str, Any]) -> Any:
    if isinstance(value, str) and value.startswith("$"):
        cursor: Any = context
        for part in value[1:].split("."):
            if not isinstance(cursor, Mapping) or part not in cursor:
                raise BindingError(f"unresolved adapter binding: {value}")
            cursor = cursor[part]
        return cursor
    if isinstance(value, Mapping):
        return {key: _resolve_bindings(item, context) for key, item in value.items()}
    if isinstance(value, list):
        return [_resolve_bindings(item, context) for item in value]
    return value
