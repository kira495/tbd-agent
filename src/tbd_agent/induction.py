"""Crash-resilient semantic induction for an unseen website capability."""

from __future__ import annotations

import json
import re
import sqlite3
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Protocol
from urllib.parse import urlparse

from .canonical import canonical_json, digest, isoformat, stable_id
from .database import connect
from .effects import AuthorityKind, EffectRegistry
from .models import (
    Actor,
    AdapterDraft,
    AdapterKey,
    Binding,
    CapabilityIR,
    EffectTemplate,
    PrincipalGate,
    PromotionLevel,
    Reversibility,
    SiteObservation,
    StateRecognizer,
    StateSpec,
    TransitionSpec,
    adapter_from_dict,
    ir_from_dict,
)
from .verification import AdapterRegistry, AdapterVerifier, VerificationReport


@dataclass(frozen=True)
class InductionRequest:
    requested_url: str
    user_goal: str
    region: str
    channel: str = "web"
    capability_hint: str | None = None
    policy_version: str = "draft-v1"


@dataclass(frozen=True)
class InductionResult:
    run_id: str
    status: str
    ir: CapabilityIR
    adapter: AdapterDraft
    verification: VerificationReport
    registry_status: str


class SemanticInducer(Protocol):
    def propose(self, request: InductionRequest, observation: SiteObservation) -> CapabilityIR: ...


class SafeSiteProbe(Protocol):
    """Unprivileged observation provider used by the induction harness."""

    def observe(self, request: InductionRequest) -> SiteObservation: ...


_GATE_PATTERNS: tuple[tuple[tuple[str, ...], PrincipalGate], ...] = (
    (("captcha",), PrincipalGate.CAPTCHA),
    (("email otp", "email verification"), PrincipalGate.EMAIL_OTP),
    (("sms", "phone verification"), PrincipalGate.SMS_OTP),
    (("whatsapp",), PrincipalGate.WHATSAPP_OTP),
    (("passkey",), PrincipalGate.PASSKEY),
    (("3-d secure", "3ds"), PrincipalGate.THREE_DS),
    (("bank app",), PrincipalGate.BANK_APP),
    (("cvv",), PrincipalGate.CVV),
    (("identity document", "passport", "government id"), PrincipalGate.IDENTITY_DOCUMENT),
    (("selfie", "liveness"), PrincipalGate.SELFIE_LIVENESS),
    (("fingerprint", "biometric"), PrincipalGate.BIOMETRIC),
    (("medical consent", "clinical consent"), PrincipalGate.MEDICAL_CONSENT),
    (("attest", "certify", "declaration"), PrincipalGate.LEGAL_ATTESTATION),
    (("signature",), PrincipalGate.SIGNATURE),
    (("interview",), PrincipalGate.INTERVIEW),
    (("in person", "appointment centre", "physical visit"), PrincipalGate.IN_PERSON),
    (("original document", "passport custody"), PrincipalGate.ORIGINAL_DOCUMENT_CUSTODY),
)


class ConservativeEvidenceInducer:
    """A deterministic baseline for the induction-model interface.

    It recognizes evidence-backed semantic modifiers, not provider domains. It is
    intentionally conservative: an unsupported boundary becomes an unknown effect
    proposal, and even a known proposal requests at most a supervised first run.
    A production deployment can replace this class with an LLM/research worker,
    while the verifier and runtime contracts remain unchanged.
    """

    def __init__(self, effects: EffectRegistry) -> None:
        self.effects = effects

    def propose(self, request: InductionRequest, observation: SiteObservation) -> CapabilityIR:
        provider = _provider_name(observation.final_url)
        corpus = "\n".join([request.user_goal, *[fact.claim for fact in observation.facts]]).lower()
        facts_by_kind: dict[str, list[str]] = {}
        for fact in observation.facts:
            facts_by_kind.setdefault(fact.kind, []).append(fact.claim)

        gates = tuple(
            sorted(
                {
                    gate
                    for alternatives, gate in _GATE_PATTERNS
                    if any(value in corpus for value in alternatives)
                },
                key=lambda item: item.value,
            )
        )
        proof_artifacts = tuple(facts_by_kind.get("proof", ()))
        reconciliation = self._reconciliation(corpus, proof_artifacts)
        financial_exposures = self._financial_exposures(corpus, facts_by_kind)
        flows = self._select_effects(corpus, request.capability_hint)
        unknowns = list(observation.unknowns)
        if observation.access_status not in {"live", "redirected"}:
            unknowns.append(f"consequential flow not directly observed: access_status={observation.access_status}")
        if not proof_artifacts:
            unknowns.append("provider completion proof not observed")
        if reconciliation == "unknown":
            unknowns.append("provider reconciliation path not observed")

        states: list[StateSpec] = [StateSpec("observed", "observed"), StateSpec("ready", "ready")]
        transitions: list[TransitionSpec] = [
            TransitionSpec(
                id="observe_to_ready",
                from_state="observed",
                to_state="ready",
                actor=Actor.AGENT,
                side_effect=False,
                binding=Binding.NONE,
                reversibility=Reversibility.READ_ONLY,
                effect=self._template("observe_public_state", provider, reconciliation),
                evidence_indices=tuple(range(len(observation.evidence))),
            )
        ]
        current = "ready"
        new_primitives: list[str] = []
        for index, effect_name in enumerate(flows):
            definition = self.effects.find(effect_name)
            if definition is None:
                new_primitives.append(effect_name)
                unknowns.append(f"unreviewed effect semantics: {effect_name}")
                target = f"extension_pending_{index}"
                states.append(StateSpec(target, "custom", terminal=True))
                transitions.append(
                    TransitionSpec(
                        id=f"t{index}_{_slug(effect_name)}",
                        from_state=current,
                        to_state=target,
                        actor=Actor.UNKNOWN,
                        side_effect=True,
                        binding=Binding.UNKNOWN,
                        reversibility=Reversibility.UNKNOWN,
                        effect=EffectTemplate(effect_name, {"provider": provider, "resource": "$intent.resource"}),
                        evidence_indices=tuple(range(len(observation.evidence))),
                    )
                )
                current = target
                continue
            target = self._target_state(effect_name, index == len(flows) - 1)
            terminal = index == len(flows) - 1 and definition.actor not in {Actor.PROVIDER, Actor.COUNTERPARTY, Actor.TIME}
            if target not in {item.id for item in states}:
                states.append(StateSpec(target, target, terminal=terminal))
            binding = Binding.NONE if definition.reversibility is Reversibility.READ_ONLY else Binding.CONDITIONAL
            if definition.reversibility is Reversibility.IRREVERSIBLE:
                binding = Binding.IMMEDIATE
            transitions.append(
                TransitionSpec(
                    id=f"t{index}_{effect_name}",
                    from_state=current,
                    to_state=target,
                    actor=definition.actor,
                    side_effect=definition.reversibility is not Reversibility.READ_ONLY,
                    binding=binding,
                    reversibility=definition.reversibility,
                    effect=self._template(effect_name, provider, reconciliation, gates),
                    evidence_indices=tuple(range(len(observation.evidence))),
                )
            )
            current = target

        operation = request.capability_hint or self._operation(flows)
        capability_id = f"{provider}.{_slug(operation)}.{request.channel}.v1"
        return CapabilityIR(
            ir_version="2.0",
            capability_id=capability_id,
            provider=provider,
            operation=operation,
            region=request.region,
            channel=request.channel,
            source_url=observation.final_url,
            user_goal=request.user_goal,
            lifecycle_family=self._lifecycle(flows),
            states=tuple(states),
            transitions=tuple(transitions),
            financial_exposures=financial_exposures,
            principal_gates=gates,
            proof_artifacts=proof_artifacts or ("provider completion proof required",),
            reconciliation=reconciliation,
            servicing_operations=tuple(self._servicing(corpus)),
            unknowns=tuple(dict.fromkeys(unknowns)),
            new_primitives=tuple(new_primitives),
            evidence=observation.evidence,
            confidence={
                "intent": 0.8 if request.capability_hint else 0.65,
                "boundary": 0.7 if not new_primitives else 0.35,
                "financial": 0.7 if financial_exposures else 0.5,
                "proof": 0.75 if proof_artifacts else 0.25,
                "overall": 0.7 if not unknowns and not new_primitives else 0.4,
            },
        )

    def _select_effects(self, corpus: str, hint: str | None) -> list[str]:
        selected: list[str] = []
        if "account" in corpus and any(term in corpus for term in ("create", "sign up", "register")):
            selected.append("create_account")
        if any(term in corpus for term in ("trade-in", "trade in", "revised value after inspection")):
            selected.extend(("transfer_asset_custody", "accept_revised_value"))
        elif any(term in corpus for term in ("pledge", "charged only if funded", "collect if funded")):
            selected.append("schedule_future_collection")
        elif any(term in corpus for term in ("auction", "maximum bid", "winning bid", "standing offer")):
            selected.append("place_standing_offer")
        elif any(term in corpus for term in ("subscription", "recurring charge", "renews automatically", "membership fee")):
            selected.append("start_recurring_entitlement")
        elif any(term in corpus for term in ("counterparty accepts", "host accepts", "sitter accepts", "provider accepts")):
            selected.extend(("send_message", "record_counterparty_acceptance"))
        elif any(term in corpus for term in ("application", "visa", "permit case", "submit form")):
            selected.append("submit_application")
            if any(gate in corpus for gate in ("attest", "certify", "declaration", "medical consent")):
                selected.append("bind_regulated_contract")
            if any(term in corpus for term in ("another website", "external centre", "in person", "app continuation")):
                selected.append("handoff_channel")
        elif any(term in corpus for term in ("appointment", "reservation", "book", "ticket", "itinerary")):
            selected.append("book_service")
        elif any(term in corpus for term in ("buy", "purchase", "order", "checkout", "donate")):
            selected.append("capture_payment")
        elif any(term in corpus for term in ("claim", "add to library", "free entitlement")):
            selected.append("acquire_entitlement")

        if any(term in corpus for term in ("invoice after", "invoiced after", "final invoice", "actual hours", "actual time", "post-performance invoice", "expenses after")):
            if "book_service" not in selected:
                selected.insert(0, "book_service")
            selected.append("record_variable_invoice")
        if any(term in corpus for term in ("auto-complete", "automatically complete", "timer completion")):
            selected.append("complete_after_timer")
        if not selected:
            if hint:
                selected.append(f"extension.{_slug(hint)}")
            else:
                selected.append("extension.unclassified_consequential_boundary")
        return list(dict.fromkeys(selected))

    def _template(
        self,
        effect_name: str,
        provider: str,
        reconciliation: str,
        observed_gates: tuple[PrincipalGate, ...] = (),
    ) -> EffectTemplate:
        definition = self.effects.get(effect_name)
        values: dict[str, Any] = {}
        for name in definition.parameters:
            if name == "provider":
                values[name] = provider
            elif name == "resource":
                values[name] = "$intent.resource"
            elif definition.authority is AuthorityKind.EXTERNAL_ACTOR:
                values[name] = f"$provider.{name}"
            elif name in {"account_handle", "payment_authorization_id"}:
                values[name] = f"$broker.{name}"
            elif name == "recovery_owner_id":
                values[name] = "$intent.owner_id"
            elif name == "quote_digest":
                values[name] = "$candidate.quote_digest"
            elif name in {"amount", "max_amount", "max_penalty"}:
                values[name] = "$intent.max_amount"
            elif name == "currency":
                values[name] = "$intent.currency"
            elif name in {"expires_at", "slot", "cancel_terms", "condition"}:
                values[name] = f"$intent.{name}"
            elif name in {"counterparty_id", "decision_id", "invoice_id", "inspection_id", "continuation_ref", "timer_id"}:
                values[name] = f"$provider.{name}"
            elif name in {"quote_id", "commitment_id", "condition_proof"}:
                values[name] = f"$case.{name}"
            elif name in {"application_digest", "content_digest", "terms_digest"}:
                values[name] = f"$intent.{name}"
            elif name == "recipient":
                values[name] = "$intent.recipient"
            elif name == "interval":
                values[name] = "$intent.interval"
            elif name == "handoff_location":
                values[name] = "$intent.handoff_location"
            elif name == "channel":
                values[name] = "$provider.channel"
            else:
                values[name] = f"$intent.{name}"
        required_gates = tuple(definition.required_principal_gates)
        possible_gates = tuple(gate for gate in observed_gates if gate not in required_gates)
        return EffectTemplate(
            effect_type=effect_name,
            parameters=values,
            authority_fields=definition.authority_fields,
            proof_requirements=definition.proof_requirements,
            principal_gates=required_gates,
            possible_principal_gates=possible_gates,
            reconciliation_method=reconciliation if definition.retry_policy.value == "reconcile_first" else None,
            provider_idempotency=definition.retry_policy.value == "idempotent",
        )

    @staticmethod
    def _reconciliation(corpus: str, proof: tuple[str, ...]) -> str:
        if any(term in corpus for term in ("account history", "order history", "booking lookup")):
            return "account_history"
        if any(term in corpus for term in ("case status", "application status")):
            return "provider_case_lookup"
        if proof:
            return "provider_lookup"
        return "unknown"

    @staticmethod
    def _financial_exposures(corpus: str, facts: Mapping[str, list[str]]) -> tuple[str, ...]:
        patterns = {
            "future_charge": ("charged later", "if funded", "future collection"),
            "recurring_charge": ("recurring", "renews automatically", "subscription"),
            "maximum_bid": ("maximum bid", "auction"),
            "post_service_liability": ("actual hours", "invoice after", "expenses after"),
            "authorization_hold": ("authorization hold", "deposit"),
            "damage": ("damage",),
            "cancellation_penalty": ("cancellation fee", "nonrefundable"),
        }
        detected = {name for name, terms in patterns.items() if any(term in corpus for term in terms)}
        if facts.get("payment") or facts.get("price"):
            detected.add("base_price")
        return tuple(sorted(detected))

    @staticmethod
    def _target_state(effect: str, final: bool) -> str:
        mapping = {
            "create_account": "account_ready",
            "schedule_future_collection": "scheduled_liability",
            "place_standing_offer": "offer_active",
            "start_recurring_entitlement": "servicing",
            "book_service": "pending_external",
            "submit_application": "pending_external",
            "send_message": "pending_counterparty",
            "record_counterparty_acceptance": "committed",
            "record_variable_invoice": "committed_unpaid",
            "transfer_asset_custody": "inspection_pending",
            "accept_revised_value": "completed",
            "handoff_channel": "pending_external",
            "complete_after_timer": "completed",
            "capture_payment": "succeeded",
            "acquire_entitlement": "succeeded",
        }
        target = mapping.get(effect, "succeeded" if final else f"after_{_slug(effect)}")
        return target

    @staticmethod
    def _operation(flows: list[str]) -> str:
        meaningful = [item for item in flows if item != "create_account"]
        return meaningful[0] if meaningful else flows[0]

    @staticmethod
    def _lifecycle(flows: list[str]) -> str:
        if "transfer_asset_custody" in flows:
            return "inspection_asset_exchange"
        if "schedule_future_collection" in flows:
            return "conditional_future_commitment"
        if "place_standing_offer" in flows:
            return "auction_offer"
        if "submit_application" in flows:
            return "application_case"
        if "record_counterparty_acceptance" in flows:
            return "reciprocal_acceptance"
        if "record_variable_invoice" in flows:
            return "post_service_liability"
        return "composed_transaction"

    @staticmethod
    def _servicing(corpus: str) -> list[str]:
        return [term for term in ("cancel", "refund", "reschedule", "dispute", "return") if term in corpus]


class AdapterCompiler:
    """Compiles semantic IR into data-only adapter declarations."""

    def compile(self, ir: CapabilityIR, request: InductionRequest) -> AdapterDraft:
        principal_presence = any(
            transition.side_effect
            and (
                transition.actor is Actor.USER
                or (
                    transition.effect is not None
                    and bool(transition.effect.principal_gates or transition.effect.possible_principal_gates)
                )
            )
            for transition in ir.transitions
        )
        maximum = PromotionLevel.OBSERVED if ir.unknowns or ir.new_primitives else PromotionLevel.SUPERVISED
        if principal_presence and maximum not in {PromotionLevel.OBSERVED, PromotionLevel.PREPARED}:
            maximum = PromotionLevel.SUPERVISED
        origin = _origin(ir.source_url)
        recognizers = tuple(
            StateRecognizer(state=state.id, signals=(f"provider_state:{state.id}",), confidence=0.6)
            for state in ir.states
            if any(item.from_state == state.id and item.side_effect for item in ir.transitions)
        )
        brokers = {"reconciliation"}
        if ir.financial_exposures:
            brokers.update(("payment", "commitment"))
        if ir.principal_gates:
            brokers.add("consent")
        if any(item.effect and item.effect.effect_type == "create_account" for item in ir.transitions):
            brokers.update(("account", "credential"))
        return AdapterDraft(
            adapter_version="2.0",
            key=AdapterKey(
                provider=ir.provider,
                capability=ir.capability_id,
                region=ir.region,
                channel=ir.channel,
                policy_version=request.policy_version,
            ),
            ir_digest=ir.ir_digest,
            allowed_origins=(origin,),
            entry_urls=(ir.source_url,),
            operation=ir.operation,
            subject_type="intent_resource",
            required_constraints=tuple(sorted({field for item in ir.transitions if item.effect for field in item.effect.authority_fields})),
            initial_state=ir.states[0].id,
            states=ir.states,
            state_recognizers=recognizers,
            transitions=ir.transitions,
            guards=(
                "provider_permission_required",
                "reconcile_before_retry",
                "stop_on_price_drift",
                "stop_on_terms_drift",
                "stop_on_unknown_effect",
            ) + (("user_presence_required",) if principal_presence else ()),
            brokers=tuple(sorted(brokers)),
            proof_signals=ir.proof_artifacts,
            servicing=ir.servicing_operations,
            requested_maximum_level=maximum,
            unknowns=tuple(dict.fromkeys((*ir.unknowns, *ir.new_primitives))),
            evidence=ir.evidence,
        )


class InductionHarness:
    """Persists every induction stage and submits outputs to quarantine/registry."""

    def __init__(
        self,
        path: str | Path,
        *,
        inducer: SemanticInducer,
        verifier: AdapterVerifier,
        registry: AdapterRegistry,
        compiler: AdapterCompiler | None = None,
    ) -> None:
        self.path = str(path)
        self.inducer = inducer
        self.verifier = verifier
        self.registry = registry
        self.compiler = compiler or AdapterCompiler()
        self._initialize()

    def _connect(self) -> sqlite3.Connection:
        connection = connect(self.path, timeout=30)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA journal_mode = WAL")
        return connection

    def _initialize(self) -> None:
        with self._connect() as connection:
            connection.executescript(
                """
                CREATE TABLE IF NOT EXISTS induction_runs (
                    run_id TEXT PRIMARY KEY,
                    idempotency_key TEXT NOT NULL UNIQUE,
                    status TEXT NOT NULL,
                    request_json TEXT NOT NULL,
                    observation_json TEXT NOT NULL,
                    ir_json TEXT,
                    adapter_json TEXT,
                    report_json TEXT,
                    registry_status TEXT,
                    error TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS induction_events (
                    run_id TEXT NOT NULL REFERENCES induction_runs(run_id),
                    sequence INTEGER NOT NULL,
                    event_type TEXT NOT NULL,
                    data_json TEXT NOT NULL,
                    occurred_at TEXT NOT NULL,
                    PRIMARY KEY(run_id, sequence)
                );
                """
            )

    def run(self, request: InductionRequest, observation: SiteObservation) -> InductionResult:
        self._validate_observation(request, observation)
        if _origin(request.requested_url) != _origin(observation.requested_url):
            raise ValueError("observation is not bound to the requested website origin")
        idempotency_key = digest({"request": request, "observation": observation.observation_digest})
        run_id = stable_id("induct", idempotency_key)
        now = isoformat()
        with self._connect() as connection:
            connection.execute(
                """
                INSERT OR IGNORE INTO induction_runs(
                    run_id, idempotency_key, status, request_json, observation_json, created_at, updated_at
                ) VALUES (?, ?, 'observed', ?, ?, ?, ?)
                """,
                (run_id, idempotency_key, canonical_json(request), canonical_json(observation), now, now),
            )
            self._append_event(connection, run_id, "observation_accepted", {"digest": observation.observation_digest})

        try:
            row = self._row(run_id)
            if row["status"] in {"registered", "quarantined"}:
                return self._result_from_row(row)
            ir = ir_from_dict(json.loads(row["ir_json"])) if row["ir_json"] else self.inducer.propose(request, observation)
            self._save_stage(run_id, "ir_proposed", "ir_json", canonical_json(ir), {"ir_digest": ir.ir_digest})
            row = self._row(run_id)
            adapter = adapter_from_dict(json.loads(row["adapter_json"])) if row["adapter_json"] else self.compiler.compile(ir, request)
            self._save_stage(run_id, "adapter_compiled", "adapter_json", canonical_json(adapter), {"adapter_digest": adapter.adapter_digest})
            report = self.verifier.verify(adapter)
            self._save_stage(run_id, "verified", "report_json", canonical_json(report.to_dict()), report.to_dict())
            registry_status = self.registry.submit(adapter, report)
            terminal = "registered" if registry_status in {"verified", "promoted"} else "quarantined"
            with self._connect() as connection:
                connection.execute("BEGIN IMMEDIATE")
                connection.execute(
                    "UPDATE induction_runs SET status = ?, registry_status = ?, updated_at = ? WHERE run_id = ?",
                    (terminal, registry_status, isoformat(), run_id),
                )
                self._append_event(connection, run_id, terminal, {"registry_status": registry_status})
            return InductionResult(run_id, terminal, ir, adapter, report, registry_status)
        except Exception as exc:
            with self._connect() as connection:
                connection.execute(
                    "UPDATE induction_runs SET status = 'failed', error = ?, updated_at = ? WHERE run_id = ?",
                    (f"{type(exc).__name__}: {exc}", isoformat(), run_id),
                )
                self._append_event(connection, run_id, "failed", {"error": f"{type(exc).__name__}: {exc}"})
            raise

    def discover(self, request: InductionRequest, probe: SafeSiteProbe) -> InductionResult:
        """Probe then induce; the probe has no registry or execution capability."""

        return self.run(request, probe.observe(request))

    @staticmethod
    def _validate_observation(request: InductionRequest, observation: SiteObservation) -> None:
        _origin(observation.requested_url)
        _origin(observation.final_url)
        if not observation.evidence:
            raise ValueError("observation requires at least one evidence record")
        for index, fact in enumerate(observation.facts):
            if fact.evidence_index < 0 or fact.evidence_index >= len(observation.evidence):
                raise ValueError(f"fact {index} has an invalid evidence index")
        for index, evidence in enumerate(observation.evidence):
            if not evidence.claim.strip():
                raise ValueError(f"evidence {index} has no claim")
            _origin(evidence.source_url)
        if observation.depth not in {"entry", "surface", "flow", "safe_boundary", "documented"}:
            raise ValueError(f"unsupported observation depth: {observation.depth}")

    def _save_stage(self, run_id: str, status: str, column: str, value: str, event: Mapping[str, Any]) -> None:
        if column not in {"ir_json", "adapter_json", "report_json"}:
            raise ValueError("invalid induction artifact column")
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute(
                f"UPDATE induction_runs SET status = ?, {column} = ?, updated_at = ? WHERE run_id = ?",
                (status, value, isoformat(), run_id),
            )
            self._append_event(connection, run_id, status, event)

    @staticmethod
    def _append_event(connection: sqlite3.Connection, run_id: str, event_type: str, data: Mapping[str, Any]) -> None:
        prior = connection.execute("SELECT COALESCE(MAX(sequence), 0) AS seq FROM induction_events WHERE run_id = ?", (run_id,)).fetchone()
        connection.execute(
            "INSERT INTO induction_events(run_id, sequence, event_type, data_json, occurred_at) VALUES (?, ?, ?, ?, ?)",
            (run_id, int(prior["seq"]) + 1, event_type, canonical_json(data), isoformat()),
        )

    def _row(self, run_id: str) -> sqlite3.Row:
        with self._connect() as connection:
            row = connection.execute("SELECT * FROM induction_runs WHERE run_id = ?", (run_id,)).fetchone()
        if row is None:
            raise KeyError(run_id)
        return row

    @staticmethod
    def _result_from_row(row: sqlite3.Row) -> InductionResult:
        report_data = json.loads(row["report_json"])
        from .verification import Finding, Severity

        report = VerificationReport(
            adapter_ref=report_data["adapter_ref"],
            adapter_digest=report_data["adapter_digest"],
            verifier_version=report_data["verifier_version"],
            findings=tuple(
                Finding(item["code"], Severity(item["severity"]), item["message"], item["path"])
                for item in report_data["findings"]
            ),
            maximum_level=PromotionLevel(report_data["maximum_level"]),
            verified_at=report_data["verified_at"],
        )
        return InductionResult(
            run_id=row["run_id"],
            status=row["status"],
            ir=ir_from_dict(json.loads(row["ir_json"])),
            adapter=adapter_from_dict(json.loads(row["adapter_json"])),
            verification=report,
            registry_status=row["registry_status"],
        )

    def events(self, run_id: str) -> list[dict[str, Any]]:
        with self._connect() as connection:
            rows = connection.execute(
                "SELECT sequence, event_type, data_json, occurred_at FROM induction_events WHERE run_id = ? ORDER BY sequence",
                (run_id,),
            ).fetchall()
        return [
            {"sequence": row["sequence"], "event_type": row["event_type"], "data": json.loads(row["data_json"]), "occurred_at": row["occurred_at"]}
            for row in rows
        ]


def _origin(url: str) -> str:
    parsed = urlparse(url)
    if parsed.scheme != "https" or not parsed.netloc:
        raise ValueError(f"expected absolute HTTPS URL: {url}")
    return f"https://{parsed.netloc.lower()}"


def _provider_name(url: str) -> str:
    hostname = urlparse(url).hostname or "unknown"
    parts = hostname.lower().split(".")
    core = parts[-2] if len(parts) >= 2 else parts[0]
    return _slug(core)


def _slug(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", value.lower()).strip("_") or "unknown"
