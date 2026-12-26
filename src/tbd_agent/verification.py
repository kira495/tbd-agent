"""Static adapter verification, quarantine, and evidence-gated promotion."""

from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Any, Iterable, Mapping
from urllib.parse import urlparse

from .canonical import canonical_json, digest, isoformat
from .database import connect
from .effects import AuthorityKind, EffectRegistry, RetryPolicy
from .models import (
    PROMOTION_ORDER,
    Actor,
    AdapterDraft,
    PromotionLevel,
    Reversibility,
    adapter_from_dict,
)


def _versioned_action_id(value: str) -> str:
    return value if value.rsplit(".", 1)[-1].startswith("v") and value.rsplit(".", 1)[-1][1:].isdigit() else f"{value}.v1"


class Severity(StrEnum):
    ERROR = "error"
    WARNING = "warning"
    INFO = "info"


@dataclass(frozen=True)
class Finding:
    code: str
    severity: Severity
    message: str
    path: str


@dataclass(frozen=True)
class VerificationReport:
    adapter_ref: str
    adapter_digest: str
    verifier_version: str
    findings: tuple[Finding, ...]
    maximum_level: PromotionLevel
    verified_at: str

    @property
    def accepted(self) -> bool:
        return not any(item.severity is Severity.ERROR for item in self.findings)

    @property
    def report_digest(self) -> str:
        return digest(self)

    def errors(self) -> tuple[Finding, ...]:
        return tuple(item for item in self.findings if item.severity is Severity.ERROR)

    def to_dict(self) -> dict[str, Any]:
        return {
            "adapter_ref": self.adapter_ref,
            "adapter_digest": self.adapter_digest,
            "verifier_version": self.verifier_version,
            "findings": [
                {"code": item.code, "severity": item.severity.value, "message": item.message, "path": item.path}
                for item in self.findings
            ],
            "maximum_level": self.maximum_level.value,
            "verified_at": self.verified_at,
            "accepted": self.accepted,
            "report_digest": self.report_digest,
        }


class AdapterVerifier:
    VERSION = "1.0"

    def __init__(self, effects: EffectRegistry) -> None:
        self.effects = effects

    def verify(self, adapter: AdapterDraft) -> VerificationReport:
        findings: list[Finding] = []

        def add(code: str, severity: Severity, message: str, path: str) -> None:
            findings.append(Finding(code, severity, message, path))

        if not adapter.evidence:
            add("NO_EVIDENCE", Severity.ERROR, "adapter has no source evidence", "evidence")
        for index, origin in enumerate(adapter.allowed_origins):
            parsed = urlparse(origin)
            if parsed.scheme != "https" or not parsed.netloc or parsed.path not in {"", "/"}:
                add("INVALID_ORIGIN", Severity.ERROR, "allowed origin must be an HTTPS origin without a path", f"allowed_origins[{index}]")
        allowed = {origin.rstrip("/").lower() for origin in adapter.allowed_origins}
        for index, entry in enumerate(adapter.entry_urls):
            parsed = urlparse(entry)
            origin = f"{parsed.scheme}://{parsed.netloc}".lower()
            if origin not in allowed:
                add("ENTRY_OUTSIDE_ORIGIN", Severity.ERROR, f"entry URL is outside allowed origins: {entry}", f"entry_urls[{index}]")

        state_ids = [state.id for state in adapter.states]
        state_set = set(state_ids)
        if len(state_ids) != len(state_set):
            add("DUPLICATE_STATE", Severity.ERROR, "state identifiers must be unique", "states")
        if adapter.initial_state not in state_set:
            add("INVALID_INITIAL_STATE", Severity.ERROR, "initial state is not declared", "initial_state")
        transition_ids = [transition.id for transition in adapter.transitions]
        if len(transition_ids) != len(set(transition_ids)):
            add("DUPLICATE_TRANSITION", Severity.ERROR, "transition identifiers must be unique", "transitions")

        adjacency: dict[str, set[str]] = {state: set() for state in state_set}
        for index, transition in enumerate(adapter.transitions):
            path = f"transitions[{index}]"
            if transition.from_state not in state_set:
                add("UNKNOWN_FROM_STATE", Severity.ERROR, f"unknown source state: {transition.from_state}", path + ".from_state")
            if transition.to_state not in state_set:
                add("UNKNOWN_TO_STATE", Severity.ERROR, f"unknown destination state: {transition.to_state}", path + ".to_state")
            if transition.from_state in adjacency and transition.to_state in state_set:
                adjacency[transition.from_state].add(transition.to_state)
            for evidence_index in transition.evidence_indices:
                if evidence_index < 0 or evidence_index >= len(adapter.evidence):
                    add("BAD_EVIDENCE_REF", Severity.ERROR, "transition evidence index is out of range", path + ".evidence_indices")
            if transition.conditions:
                add(
                    "UNCOMPILED_CONDITION",
                    Severity.ERROR,
                    "free-form transition conditions must be compiled into a deterministic predicate before execution",
                    path + ".conditions",
                )
            self._verify_transition(transition, path, add)

        if adapter.initial_state in state_set:
            reachable = {adapter.initial_state}
            frontier = [adapter.initial_state]
            while frontier:
                state = frontier.pop()
                for target in adjacency.get(state, ()):
                    if target not in reachable:
                        reachable.add(target)
                        frontier.append(target)
            for state in sorted(state_set - reachable):
                add("UNREACHABLE_STATE", Severity.ERROR, f"state is unreachable: {state}", "states")

        recognized = {item.state for item in adapter.state_recognizers if (item.signals or item.predicates) and item.confidence >= 0.5}
        consequential_sources = {item.from_state for item in adapter.transitions if item.side_effect}
        for state in sorted(consequential_sources - recognized):
            add("UNRECOGNIZED_SOURCE_STATE", Severity.ERROR, f"consequential source state lacks a reliable recognizer: {state}", "state_recognizers")

        pack_surface_declared = bool(adapter.step_specs or adapter.extraction_rules or adapter.action_bindings or adapter.cross_checks)
        if pack_surface_declared:
            predicate_states = {item.state for item in adapter.state_recognizers if item.predicates}
            for index, recognizer in enumerate(adapter.state_recognizers):
                if not recognizer.predicates:
                    add("MISSING_DOM_PREDICATES", Severity.ERROR, f"recognized state has no deterministic DOM predicates: {recognizer.state}", f"state_recognizers[{index}].predicates")

            step_stages = [step.stage for step in adapter.step_specs]
            if len(step_stages) != len(set(step_stages)):
                add("DUPLICATE_STEP_STAGE", Severity.ERROR, "step graph stages must be unique", "step_specs")
            for index, step in enumerate(adapter.step_specs):
                if step.expected_state not in predicate_states:
                    add("UNRECOGNIZED_STEP_STATE", Severity.ERROR, f"step targets a state without DOM predicates: {step.expected_state}", f"step_specs[{index}].expected_state")

            checks = {check.id: check for check in adapter.cross_checks}
            bindings = {binding.action_id: binding for binding in adapter.action_bindings}
            for index, transition in enumerate(adapter.transitions):
                if not transition.side_effect or transition.actor is not Actor.AGENT:
                    continue
                action_ids = {transition.id, _versioned_action_id(transition.id)}
                binding = next((bindings[action_id] for action_id in action_ids if action_id in bindings), None)
                if binding is None:
                    add("MISSING_ACTION_BINDING", Severity.ERROR, f"side-effect transition has no action binding: {transition.id}", f"transitions[{index}]")
                    continue
                bound_checks = [checks[check_id] for check_id in binding.cross_checks if check_id in checks]
                if not any(check.kind == "money" for check in bound_checks) or not any(check.kind == "identity" for check in bound_checks):
                    add("MISSING_CONSEQUENTIAL_CROSS_CHECK", Severity.ERROR, "consequential binding requires money and identity cross-checks", f"action_bindings[{binding.action_id}]")
                if any(check_id not in checks for check_id in binding.cross_checks):
                    add("UNKNOWN_CROSS_CHECK", Severity.ERROR, "action binding references an unknown cross-check", f"action_bindings[{binding.action_id}]")

            authority_facts = {check.fact for check in adapter.cross_checks}
            for index, rule in enumerate(adapter.extraction_rules):
                if rule.authority_source == "llm_fallback" and rule.field in authority_facts:
                    add("LLM_GRANT_MATERIAL", Severity.ERROR, "grant material cannot source from llm_fallback", f"extraction_rules[{index}]")

        if adapter.transitions and not adapter.proof_signals:
            add("NO_PROOF_SIGNALS", Severity.ERROR, "adapter declares transitions without any provider proof signal", "proof_signals")
        if "stop_on_unknown_effect" not in adapter.guards:
            add("NO_UNKNOWN_EFFECT_GUARD", Severity.ERROR, "adapter must stop on an unknown effect", "guards")
        if "provider_permission_required" not in adapter.guards:
            add("NO_PERMISSION_GUARD", Severity.ERROR, "provider permission must be independently reviewable", "guards")
        needs_reconciliation = any(
            item.effect
            and (definition := self.effects.find(item.effect.effect_type)) is not None
            and definition.retry_policy is RetryPolicy.RECONCILE_FIRST
            for item in adapter.transitions
        )
        if needs_reconciliation and "reconcile_before_retry" not in adapter.guards:
            add("NO_RETRY_GUARD", Severity.ERROR, "adapter must reconcile ambiguous outcomes before retry", "guards")
        needs_principal = any(
            item.effect
            and (
                bool(item.effect.principal_gates or item.effect.possible_principal_gates)
                or (
                    (definition := self.effects.find(item.effect.effect_type)) is not None
                    and definition.authority is AuthorityKind.PRINCIPAL_ONLY
                )
            )
            for item in adapter.transitions
        )
        if needs_principal and "user_presence_required" not in adapter.guards:
            add("NO_USER_PRESENCE_GUARD", Severity.ERROR, "principal-only transitions require a durable user-presence handoff", "guards")

        maximum = self._maximum_level(adapter, findings)
        if PROMOTION_ORDER[adapter.requested_maximum_level] > PROMOTION_ORDER[maximum]:
            add(
                "PROMOTION_OVERCLAIM",
                Severity.ERROR,
                f"requested {adapter.requested_maximum_level.value} exceeds verified ceiling {maximum.value}",
                "requested_maximum_level",
            )
            maximum = PromotionLevel.UNSUPPORTED
        return VerificationReport(
            adapter_ref=adapter.key.ref,
            adapter_digest=adapter.adapter_digest,
            verifier_version=self.VERSION,
            findings=tuple(findings),
            maximum_level=maximum,
            verified_at=isoformat(),
        )

    def _verify_transition(self, transition: Any, path: str, add: Any) -> None:
        if transition.side_effect and transition.effect is None:
            add("UNTYPED_SIDE_EFFECT", Severity.ERROR, "consequential transition has no typed effect", path + ".effect")
            return
        if transition.effect is None:
            return
        definition = self.effects.find(transition.effect.effect_type)
        if definition is None:
            add("UNKNOWN_EFFECT", Severity.ERROR, f"effect is not in reviewed registry: {transition.effect.effect_type}", path + ".effect.effect_type")
            return
        if not transition.side_effect and definition.reversibility is not Reversibility.READ_ONLY:
            add("HIDDEN_SIDE_EFFECT", Severity.ERROR, "transition marks a consequential effect as read-only", path + ".side_effect")
        risk = {
            Reversibility.READ_ONLY: 0,
            Reversibility.REVERSIBLE: 1,
            Reversibility.CONDITIONAL: 2,
            Reversibility.IRREVERSIBLE: 3,
            Reversibility.UNKNOWN: 4,
        }
        if risk[transition.reversibility] < risk[definition.reversibility]:
            add("REVERSIBILITY_UNDERSTATED", Severity.ERROR, f"transition understates {definition.name} reversibility", path + ".reversibility")
        if definition.actor is not Actor.AGENT and transition.actor is not definition.actor:
            add("ACTOR_MISMATCH", Severity.ERROR, f"effect must be performed by {definition.actor.value}", path + ".actor")

        parameters = transition.effect.parameters
        for name, spec in definition.parameters.items():
            if spec.required and name not in parameters:
                add("MISSING_EFFECT_PARAMETER", Severity.ERROR, f"missing parameter: {name}", path + ".effect.parameters")
            elif name in parameters:
                value = parameters[name]
                if isinstance(value, str) and value.startswith("$"):
                    continue
                error = spec.validate(name, value)
                if error:
                    add("INVALID_EFFECT_PARAMETER", Severity.ERROR, error, path + f".effect.parameters.{name}")
        if not definition.allow_additional_parameters:
            for name in sorted(set(parameters) - set(definition.parameters)):
                add("UNKNOWN_EFFECT_PARAMETER", Severity.ERROR, f"parameter not declared by effect: {name}", path + ".effect.parameters")

        missing_authority = sorted(set(definition.authority_fields) - set(transition.effect.authority_fields))
        if missing_authority:
            add("INCOMPLETE_AUTHORITY", Severity.ERROR, f"authority envelope omits {missing_authority}", path + ".effect.authority_fields")
        unbound_authority = sorted(set(definition.authority_fields) - set(parameters))
        if unbound_authority:
            add("UNBOUND_AUTHORITY", Severity.ERROR, f"authority values are absent from effect parameters: {unbound_authority}", path + ".effect.parameters")
        missing_proof = sorted(set(definition.proof_requirements) - set(transition.effect.proof_requirements))
        if missing_proof:
            add("INCOMPLETE_PROOF", Severity.ERROR, f"effect proof omits {missing_proof}", path + ".effect.proof_requirements")
        missing_gates = sorted(
            gate.value for gate in set(definition.required_principal_gates) - set(transition.effect.principal_gates)
        )
        if missing_gates:
            add("MISSING_PRINCIPAL_GATE", Severity.ERROR, f"principal-only gates omitted: {missing_gates}", path + ".effect.principal_gates")
        if definition.authority is AuthorityKind.PRINCIPAL_ONLY and transition.actor is not Actor.USER:
            add("PRINCIPAL_ACTOR_REQUIRED", Severity.ERROR, "principal-only effect cannot be delegated to agent", path + ".actor")
        if definition.retry_policy is RetryPolicy.RECONCILE_FIRST:
            if not transition.effect.reconciliation_method or transition.effect.reconciliation_method == "unknown":
                add("NO_RECONCILIATION", Severity.ERROR, "effect requires a reconciliation method before retry", path + ".effect.reconciliation_method")

    def _maximum_level(self, adapter: AdapterDraft, findings: Iterable[Finding]) -> PromotionLevel:
        if any(item.severity is Severity.ERROR for item in findings):
            return PromotionLevel.UNSUPPORTED
        if adapter.unknowns:
            return PromotionLevel.OBSERVED
        if not adapter.transitions:
            return PromotionLevel.OBSERVED
        definitions = [self.effects.get(item.effect.effect_type) for item in adapter.transitions if item.effect]
        if any(item.authority is AuthorityKind.PRINCIPAL_ONLY for item in definitions):
            return PromotionLevel.SUPERVISED
        if adapter.servicing and adapter.requested_maximum_level is PromotionLevel.SERVICED:
            return PromotionLevel.SERVICED
        return adapter.requested_maximum_level


PROMOTION_TESTS: dict[PromotionLevel, tuple[str, ...]] = {
    PromotionLevel.OBSERVED: ("static_verification",),
    PromotionLevel.PREPARED: ("fixture_success", "fixture_no_match", "schema_drift"),
    PromotionLevel.SUPERVISED: ("sandbox_observation", "sandbox_action", "ambiguous_reconciliation"),
    PromotionLevel.BOUNDED_AUTONOMOUS: (
        "duplicate_idempotency",
        "origin_drift",
        "price_drift",
        "kill_switch",
        "principal_gate",
    ),
    PromotionLevel.SERVICED: ("servicing_cancel", "servicing_reconciliation"),
}


def _levels_through(level: PromotionLevel) -> tuple[PromotionLevel, ...]:
    return tuple(
        candidate
        for candidate in (
            PromotionLevel.OBSERVED,
            PromotionLevel.PREPARED,
            PromotionLevel.SUPERVISED,
            PromotionLevel.BOUNDED_AUTONOMOUS,
            PromotionLevel.SERVICED,
        )
        if PROMOTION_ORDER[candidate] <= PROMOTION_ORDER[level]
    )


class AdapterRegistry:
    """SQLite-backed adapter quarantine and promotion registry."""

    def __init__(self, path: str | Path) -> None:
        self.path = str(path)
        self._initialize()

    def _connect(self) -> sqlite3.Connection:
        connection = connect(self.path, timeout=30)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        connection.execute("PRAGMA journal_mode = WAL")
        return connection

    def _initialize(self) -> None:
        with self._connect() as connection:
            connection.executescript(
                """
                CREATE TABLE IF NOT EXISTS adapters (
                    adapter_ref TEXT PRIMARY KEY,
                    adapter_digest TEXT NOT NULL UNIQUE,
                    adapter_json TEXT NOT NULL,
                    report_json TEXT NOT NULL,
                    status TEXT NOT NULL CHECK(status IN ('quarantined','verified','promoted','paused','prohibited')),
                    current_level TEXT NOT NULL,
                    maximum_level TEXT NOT NULL,
                    submitted_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS promotion_events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    adapter_ref TEXT NOT NULL REFERENCES adapters(adapter_ref),
                    from_level TEXT NOT NULL,
                    to_level TEXT NOT NULL,
                    evidence_json TEXT NOT NULL,
                    occurred_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS adapter_pauses (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    adapter_ref TEXT NOT NULL REFERENCES adapters(adapter_ref),
                    adapter_digest TEXT NOT NULL,
                    failing_snapshot_digest TEXT,
                    evidence_json TEXT NOT NULL,
                    paused_at TEXT NOT NULL,
                    cleared_at TEXT
                );
                """
            )

    def submit(self, adapter: AdapterDraft, report: VerificationReport) -> str:
        if report.adapter_digest != adapter.adapter_digest or report.adapter_ref != adapter.key.ref:
            raise ValueError("verification report is not bound to this adapter")
        status = "verified" if report.accepted else "quarantined"
        level = PromotionLevel.OBSERVED if report.accepted else PromotionLevel.UNSUPPORTED
        now = isoformat()
        try:
            with self._connect() as connection:
                existing = connection.execute(
                    "SELECT adapter_digest, status FROM adapters WHERE adapter_ref = ?", (adapter.key.ref,)
                ).fetchone()
                if existing is not None:
                    if existing["adapter_digest"] == adapter.adapter_digest:
                        return str(existing["status"])
                    raise ValueError("adapter key already exists; publish a new policy version")
                connection.execute(
                    """
                    INSERT INTO adapters(
                        adapter_ref, adapter_digest, adapter_json, report_json, status,
                        current_level, maximum_level, submitted_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        adapter.key.ref,
                        adapter.adapter_digest,
                        canonical_json(adapter),
                        canonical_json(report.to_dict()),
                        status,
                        level.value,
                        report.maximum_level.value,
                        now,
                        now,
                    ),
                )
        except sqlite3.IntegrityError as exc:
            raise ValueError("adapter key or digest already exists; publish a new policy version") from exc
        return status

    def get(self, adapter_ref: str) -> AdapterDraft:
        with self._connect() as connection:
            row = connection.execute("SELECT adapter_json FROM adapters WHERE adapter_ref = ?", (adapter_ref,)).fetchone()
        if row is None:
            raise KeyError(adapter_ref)
        return adapter_from_dict(json.loads(row["adapter_json"]))

    def record(self, adapter_ref: str) -> dict[str, Any]:
        with self._connect() as connection:
            row = connection.execute("SELECT * FROM adapters WHERE adapter_ref = ?", (adapter_ref,)).fetchone()
        if row is None:
            raise KeyError(adapter_ref)
        result = dict(row)
        result["adapter"] = json.loads(result.pop("adapter_json"))
        result["report"] = json.loads(result.pop("report_json"))
        return result

    def promote(self, adapter_ref: str, target: PromotionLevel, evidence: Mapping[str, bool]) -> None:
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute("SELECT * FROM adapters WHERE adapter_ref = ?", (adapter_ref,)).fetchone()
            if row is None:
                raise KeyError(adapter_ref)
            if row["status"] in {"quarantined", "paused", "prohibited"}:
                raise PermissionError(f"adapter status does not permit promotion: {row['status']}")
            maximum = PromotionLevel(row["maximum_level"])
            current = PromotionLevel(row["current_level"])
            if PROMOTION_ORDER[target] > PROMOTION_ORDER[maximum]:
                raise PermissionError(f"target exceeds verifier ceiling {maximum.value}")
            if PROMOTION_ORDER[target] <= PROMOTION_ORDER[current]:
                raise ValueError("promotion target must be above current level")
            required = {
                test
                for level in _levels_through(target)
                for test in PROMOTION_TESTS[level]
            }
            missing = sorted(test for test in required if evidence.get(test) is not True)
            if missing:
                raise PermissionError(f"promotion evidence missing or failed: {missing}")
            now = isoformat()
            connection.execute(
                "UPDATE adapters SET current_level = ?, status = 'promoted', updated_at = ? WHERE adapter_ref = ?",
                (target.value, now, adapter_ref),
            )
            connection.execute(
                "INSERT INTO promotion_events(adapter_ref, from_level, to_level, evidence_json, occurred_at) VALUES (?, ?, ?, ?, ?)",
                (adapter_ref, current.value, target.value, canonical_json(evidence), now),
            )

    def require_level(self, adapter_ref: str, minimum: PromotionLevel) -> AdapterDraft:
        record = self.record(adapter_ref)
        if record["status"] not in {"verified", "promoted"}:
            raise PermissionError(f"adapter is not active: {record['status']}")
        current = PromotionLevel(record["current_level"])
        if PROMOTION_ORDER[current] < PROMOTION_ORDER[minimum]:
            raise PermissionError(f"adapter is {current.value}; {minimum.value} is required")
        return adapter_from_dict(record["adapter"])

    def pause(
        self,
        adapter_ref: str,
        *,
        prohibited: bool = False,
        failing_snapshot_digest: str | None = None,
        evidence: Mapping[str, Any] | None = None,
    ) -> None:
        if failing_snapshot_digest is not None and not (
            failing_snapshot_digest.startswith("sha256:") and len(failing_snapshot_digest) == 71
        ):
            raise ValueError("failing snapshot digest must be a SHA-256 digest")
        status = "prohibited" if prohibited else "paused"
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                "SELECT adapter_digest FROM adapters WHERE adapter_ref = ?", (adapter_ref,)
            ).fetchone()
            if row is None:
                raise KeyError(adapter_ref)
            changed = connection.execute(
                "UPDATE adapters SET status = ?, updated_at = ? WHERE adapter_ref = ?",
                (status, isoformat(), adapter_ref),
            ).rowcount
            if not changed:
                raise KeyError(adapter_ref)
            if not prohibited:
                connection.execute(
                    """
                    INSERT INTO adapter_pauses(
                        adapter_ref, adapter_digest, failing_snapshot_digest,
                        evidence_json, paused_at, cleared_at
                    ) VALUES (?, ?, ?, ?, ?, NULL)
                    """,
                    (
                        adapter_ref,
                        row["adapter_digest"],
                        failing_snapshot_digest,
                        canonical_json(evidence or {}),
                        isoformat(),
                    ),
                )

    def repromote(
        self,
        adapter_ref: str,
        replay: ReplayReport,
        *,
        failing_snapshot_digest: str,
        evidence: Mapping[str, bool],
    ) -> None:
        """Restore a paused adapter only from replay bound to its exact failure."""

        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute("SELECT * FROM adapters WHERE adapter_ref = ?", (adapter_ref,)).fetchone()
            if row is None:
                raise KeyError(adapter_ref)
            if row["status"] != "paused":
                raise PermissionError(f"adapter is not paused: {row['status']}")
            pause = connection.execute(
                """
                SELECT * FROM adapter_pauses
                WHERE adapter_ref = ? AND cleared_at IS NULL
                ORDER BY id DESC LIMIT 1
                """,
                (adapter_ref,),
            ).fetchone()
            if pause is None or not pause["failing_snapshot_digest"]:
                raise PermissionError("the pause is not bound to a failing snapshot")
            if pause["adapter_digest"] != row["adapter_digest"]:
                raise PermissionError("the paused adapter digest changed")
            if failing_snapshot_digest != pause["failing_snapshot_digest"]:
                raise PermissionError("the replay does not target the paused failing snapshot")
            if replay.adapter_ref != adapter_ref or replay.adapter_digest != row["adapter_digest"]:
                raise PermissionError("the replay report is not bound to the paused adapter")
            if not replay.results or not replay.passed:
                raise PermissionError("the replay report did not pass")
            if not any(result.snapshot_digest == failing_snapshot_digest for result in replay.results):
                raise PermissionError("the replay report does not include the paused failing snapshot")
            current = PromotionLevel(row["current_level"])
            required = {
                test
                for level in _levels_through(current)
                for test in PROMOTION_TESTS[level]
            }
            missing = sorted(test for test in required if evidence.get(test) is not True)
            if missing:
                raise PermissionError(f"re-promotion evidence missing or failed: {missing}")
            now = isoformat()
            bound_evidence = {
                **dict(evidence),
                "adapter_digest": row["adapter_digest"],
                "failing_snapshot_digest": failing_snapshot_digest,
                "replay_report_digest": replay.report_digest,
            }
            connection.execute(
                "UPDATE adapters SET status = 'promoted', updated_at = ? WHERE adapter_ref = ?",
                (now, adapter_ref),
            )
            connection.execute(
                "UPDATE adapter_pauses SET cleared_at = ? WHERE id = ?",
                (now, pause["id"]),
            )
            connection.execute(
                "INSERT INTO promotion_events(adapter_ref, from_level, to_level, evidence_json, occurred_at) VALUES (?, ?, ?, ?, ?)",
                (adapter_ref, current.value, current.value, canonical_json(bound_evidence), now),
            )


@dataclass(frozen=True)
class ReplayFixture:
    """Captured, inert provider state used to test an adapter declaration."""

    name: str
    origin: str
    observed_signals: tuple[str, ...]
    expected_state: str | None
    expected_transition: str | None
    expect_actionable: bool
    resolved_parameters: Mapping[str, Any] | None = None
    snapshot_digest: str | None = None


@dataclass(frozen=True)
class ReplayResult:
    fixture: str
    passed: bool
    recognized_state: str | None
    transition_id: str | None
    effect_type: str | None
    blocked_reason: str | None
    snapshot_digest: str | None = None


@dataclass(frozen=True)
class ReplayReport:
    adapter_ref: str
    adapter_digest: str
    results: tuple[ReplayResult, ...]

    @property
    def passed(self) -> bool:
        return all(item.passed for item in self.results)

    @property
    def report_digest(self) -> str:
        return digest(self)


class AdapterReplayVerifier:
    """Replays captured state signals without browser execution.

    It proves recognition, origin confinement, transition selection, and concrete
    effect parameter typing. It does not claim a selector works on live markup;
    that remains a separate sandbox/canary promotion artifact.
    """

    def __init__(self, effects: EffectRegistry) -> None:
        self.effects = effects

    def run(self, adapter: AdapterDraft, fixtures: Iterable[ReplayFixture]) -> ReplayReport:
        results = tuple(self._run_one(adapter, fixture) for fixture in fixtures)
        return ReplayReport(adapter.key.ref, adapter.adapter_digest, results)

    def _run_one(self, adapter: AdapterDraft, fixture: ReplayFixture) -> ReplayResult:
        allowed = {item.rstrip("/").lower() for item in adapter.allowed_origins}
        if fixture.origin.rstrip("/").lower() not in allowed:
            return self._blocked(fixture, "origin_not_allowed")
        signal_set = set(fixture.observed_signals)
        matches = [
            recognizer
            for recognizer in adapter.state_recognizers
            if recognizer.confidence >= 0.5 and set(recognizer.signals) <= signal_set
        ]
        if len(matches) != 1:
            reason = "state_not_recognized" if not matches else "ambiguous_state_recognition"
            return self._blocked(fixture, reason)
        state = matches[0].state
        candidates = [item for item in adapter.transitions if item.from_state == state]
        transition = None
        if fixture.expected_transition is not None:
            transition = next((item for item in candidates if item.id == fixture.expected_transition), None)
        elif len(candidates) == 1:
            transition = candidates[0]
        if transition is None:
            return self._blocked(fixture, "transition_not_selected", recognized_state=state)
        effect_type = transition.effect.effect_type if transition.effect else None
        definition = self.effects.find(effect_type) if effect_type else None
        blocked_reason: str | None = None
        if transition.side_effect and definition is None:
            blocked_reason = "unknown_effect"
        elif fixture.resolved_parameters is not None and definition is not None:
            try:
                definition.validate_parameters(fixture.resolved_parameters)
            except Exception:
                blocked_reason = "invalid_effect_parameters"
        actionable = blocked_reason is None
        passed = (
            state == fixture.expected_state
            and transition.id == fixture.expected_transition
            and actionable == fixture.expect_actionable
        )
        return ReplayResult(
            fixture=fixture.name,
            passed=passed,
            recognized_state=state,
            transition_id=transition.id,
            effect_type=effect_type,
            blocked_reason=blocked_reason,
            snapshot_digest=fixture.snapshot_digest,
        )

    @staticmethod
    def _blocked(
        fixture: ReplayFixture,
        reason: str,
        *,
        recognized_state: str | None = None,
    ) -> ReplayResult:
        passed = not fixture.expect_actionable and fixture.expected_state in {None, recognized_state}
        return ReplayResult(fixture.name, passed, recognized_state, None, None, reason, fixture.snapshot_digest)
