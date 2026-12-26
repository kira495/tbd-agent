"""Shared semantic IR and declarative adapter contracts.

These types deliberately contain no executable code, selectors with side effects,
credentials, or free-form tool calls.  They are the only objects the privileged
runtime accepts from induction.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any, Mapping
from urllib.parse import urlparse

from .canonical import digest, jsonable


class Actor(StrEnum):
    USER = "user"
    AGENT = "agent"
    PROVIDER = "provider"
    COUNTERPARTY = "counterparty"
    ISSUER = "issuer"
    GOVERNMENT = "government"
    TIME = "time"
    UNKNOWN = "unknown"


class Reversibility(StrEnum):
    READ_ONLY = "read_only"
    REVERSIBLE = "reversible"
    CONDITIONAL = "conditional"
    IRREVERSIBLE = "irreversible"
    UNKNOWN = "unknown"


class Binding(StrEnum):
    NONE = "none"
    POSSIBLE = "possible"
    IMMEDIATE = "immediate"
    DELAYED = "delayed"
    CONDITIONAL = "conditional"
    RECURRING = "recurring"
    UNKNOWN = "unknown"


class PromotionLevel(StrEnum):
    OBSERVED = "observed"
    PREPARED = "prepared"
    SUPERVISED = "supervised"
    BOUNDED_AUTONOMOUS = "bounded_autonomous"
    SERVICED = "serviced"
    UNSUPPORTED = "unsupported"


PROMOTION_ORDER = {
    PromotionLevel.UNSUPPORTED: -1,
    PromotionLevel.OBSERVED: 0,
    PromotionLevel.PREPARED: 1,
    PromotionLevel.SUPERVISED: 2,
    PromotionLevel.BOUNDED_AUTONOMOUS: 3,
    PromotionLevel.SERVICED: 4,
}


class PrincipalGate(StrEnum):
    CAPTCHA = "captcha"
    EMAIL_OTP = "email_otp"
    SMS_OTP = "sms_otp"
    WHATSAPP_OTP = "whatsapp_otp"
    PASSKEY = "passkey"
    DEVICE_APPROVAL = "device_approval"
    THREE_DS = "3ds"
    BANK_APP = "bank_app"
    CVV = "cvv"
    IDENTITY_DOCUMENT = "identity_document"
    KYC = "kyc"
    SELFIE_LIVENESS = "selfie_liveness"
    BIOMETRIC = "biometric"
    LEGAL_ATTESTATION = "legal_attestation"
    MEDICAL_CONSENT = "medical_consent"
    SIGNATURE = "signature"
    INTERVIEW = "interview"
    IN_PERSON = "in_person"
    ORIGINAL_DOCUMENT_CUSTODY = "original_document_custody"
    SOCIAL_MESSAGE = "social_message"
    UNKNOWN_CHOICE = "unknown_choice"


@dataclass(frozen=True)
class EvidenceRef:
    source_url: str
    claim: str
    method: str = "official_web"
    captured_at: str | None = None
    content_digest: str | None = None


@dataclass(frozen=True)
class ObservationFact:
    kind: str
    claim: str
    confidence: str
    evidence_index: int


@dataclass(frozen=True)
class SiteObservation:
    target_id: str
    requested_url: str
    final_url: str
    page_title: str
    access_status: str
    depth: str
    intent: str
    region: str
    channel: str = "web"
    visible_text: tuple[str, ...] = ()
    visible_fields: tuple[str, ...] = ()
    facts: tuple[ObservationFact, ...] = ()
    unknowns: tuple[str, ...] = ()
    evidence: tuple[EvidenceRef, ...] = ()
    snapshot_envelopes: tuple[Mapping[str, Any], ...] = ()

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> "SiteObservation":
        evidence = tuple(
            EvidenceRef(
                source_url=item["source_url"],
                claim=item["claim"],
                method=item.get("method", "official_web"),
                captured_at=item.get("captured_at"),
                content_digest=item.get("content_digest"),
            )
            for item in data.get("evidence", ())
        )
        facts = tuple(
            ObservationFact(
                kind=item["kind"],
                claim=item["claim"],
                confidence=item["confidence"],
                evidence_index=int(item["evidence_index"]),
            )
            for item in data.get("facts", ())
        )
        final_url = str(data["final_url"])
        channel = str(data.get("channel") or "web")
        return cls(
            target_id=str(data["target_id"]),
            requested_url=str(data["requested_url"]),
            final_url=final_url,
            page_title=str(data.get("page_title", "")),
            access_status=str(data["access_status"]),
            depth=str(data["depth"]),
            intent=str(data["intent"]),
            region=str(data["region"]),
            channel=channel,
            visible_text=tuple(str(x) for x in data.get("visible_text", ())),
            visible_fields=tuple(str(x) for x in data.get("visible_fields", ())),
            facts=facts,
            unknowns=tuple(str(x) for x in data.get("unknowns", ())),
            evidence=evidence,
            snapshot_envelopes=tuple(
                dict(item) for item in data.get("snapshot_envelopes", ()) if isinstance(item, Mapping)
            ),
        )

    @property
    def origin(self) -> str:
        parsed = urlparse(self.final_url)
        return f"{parsed.scheme}://{parsed.netloc}".lower()

    @property
    def observation_digest(self) -> str:
        return digest(self)


@dataclass(frozen=True)
class StateSpec:
    id: str
    kind: str
    terminal: bool = False


@dataclass(frozen=True)
class EffectTemplate:
    effect_type: str
    parameters: Mapping[str, Any]
    authority_fields: tuple[str, ...] = ()
    proof_requirements: tuple[str, ...] = ()
    principal_gates: tuple[PrincipalGate, ...] = ()
    possible_principal_gates: tuple[PrincipalGate, ...] = ()
    reconciliation_method: str | None = None
    provider_idempotency: bool = False


@dataclass(frozen=True)
class TransitionSpec:
    id: str
    from_state: str
    to_state: str
    actor: Actor
    side_effect: bool
    binding: Binding
    reversibility: Reversibility
    effect: EffectTemplate | None = None
    conditions: tuple[str, ...] = ()
    evidence_indices: tuple[int, ...] = ()


@dataclass(frozen=True)
class StateRecognizer:
    state: str
    signals: tuple[str, ...]
    confidence: float
    predicates: tuple["DomPredicate", ...] = ()


@dataclass(frozen=True)
class DomPredicate:
    kind: str
    selector: str | None = None
    pattern_ref: str | None = None
    field: str | None = None


@dataclass(frozen=True)
class ExtractionRule:
    state: str
    field: str
    selector: str
    source: str
    pattern_ref: str | None = None
    primitive: str | None = None
    multiple: bool = False
    authority_source: str = "deterministic"


@dataclass(frozen=True)
class StepSpec:
    stage: str
    command: str
    expected_state: str
    on_unrecognized: str
    boundary: str
    success_stage: str | None = None
    live_boundary: str | None = None


@dataclass(frozen=True)
class ActionBinding:
    action_id: str
    state: str
    control_selector: str
    label_pattern_ref: str
    element_type: str
    cross_checks: tuple[str, ...] = ()


@dataclass(frozen=True)
class CrossCheck:
    id: str
    kind: str
    state: str
    fact: str
    contract_field: str


@dataclass(frozen=True)
class CapabilityIR:
    ir_version: str
    capability_id: str
    provider: str
    operation: str
    region: str
    channel: str
    source_url: str
    user_goal: str
    lifecycle_family: str
    states: tuple[StateSpec, ...]
    transitions: tuple[TransitionSpec, ...]
    financial_exposures: tuple[str, ...]
    principal_gates: tuple[PrincipalGate, ...]
    proof_artifacts: tuple[str, ...]
    reconciliation: str
    servicing_operations: tuple[str, ...] = ()
    unknowns: tuple[str, ...] = ()
    new_primitives: tuple[str, ...] = ()
    evidence: tuple[EvidenceRef, ...] = ()
    confidence: Mapping[str, float] = field(default_factory=dict)

    @property
    def ir_digest(self) -> str:
        return digest(self)


@dataclass(frozen=True)
class AdapterKey:
    provider: str
    capability: str
    region: str
    channel: str
    policy_version: str

    @property
    def ref(self) -> str:
        return "/".join((self.provider, self.capability, self.region, self.channel, self.policy_version))


@dataclass(frozen=True)
class AdapterDraft:
    adapter_version: str
    key: AdapterKey
    ir_digest: str
    allowed_origins: tuple[str, ...]
    entry_urls: tuple[str, ...]
    operation: str
    subject_type: str
    required_constraints: tuple[str, ...]
    initial_state: str
    states: tuple[StateSpec, ...]
    state_recognizers: tuple[StateRecognizer, ...]
    transitions: tuple[TransitionSpec, ...]
    guards: tuple[str, ...]
    brokers: tuple[str, ...]
    proof_signals: tuple[str, ...]
    servicing: tuple[str, ...]
    requested_maximum_level: PromotionLevel
    unknowns: tuple[str, ...]
    evidence: tuple[EvidenceRef, ...]
    extraction_rules: tuple[ExtractionRule, ...] = ()
    step_specs: tuple[StepSpec, ...] = ()
    action_bindings: tuple[ActionBinding, ...] = ()
    cross_checks: tuple[CrossCheck, ...] = ()

    @property
    def adapter_digest(self) -> str:
        return digest(self)

    def transition(self, transition_id: str) -> TransitionSpec:
        for item in self.transitions:
            if item.id == transition_id:
                return item
        raise KeyError(f"unknown transition: {transition_id}")

    def to_dict(self) -> dict[str, Any]:
        return jsonable(self)


def _effect_template_from_dict(data: Mapping[str, Any] | None) -> EffectTemplate | None:
    if data is None:
        return None
    return EffectTemplate(
        effect_type=str(data["effect_type"]),
        parameters=dict(data.get("parameters", {})),
        authority_fields=tuple(data.get("authority_fields", ())),
        proof_requirements=tuple(data.get("proof_requirements", ())),
        principal_gates=tuple(PrincipalGate(x) for x in data.get("principal_gates", ())),
        possible_principal_gates=tuple(PrincipalGate(x) for x in data.get("possible_principal_gates", ())),
        reconciliation_method=data.get("reconciliation_method"),
        provider_idempotency=bool(data.get("provider_idempotency", False)),
    )


def transition_from_dict(data: Mapping[str, Any]) -> TransitionSpec:
    return TransitionSpec(
        id=str(data["id"]),
        from_state=str(data["from_state"]),
        to_state=str(data["to_state"]),
        actor=Actor(data["actor"]),
        side_effect=bool(data["side_effect"]),
        binding=Binding(data["binding"]),
        reversibility=Reversibility(data["reversibility"]),
        effect=_effect_template_from_dict(data.get("effect")),
        conditions=tuple(data.get("conditions", ())),
        evidence_indices=tuple(int(x) for x in data.get("evidence_indices", ())),
    )


def ir_from_dict(data: Mapping[str, Any]) -> CapabilityIR:
    return CapabilityIR(
        ir_version=str(data["ir_version"]),
        capability_id=str(data["capability_id"]),
        provider=str(data["provider"]),
        operation=str(data["operation"]),
        region=str(data["region"]),
        channel=str(data["channel"]),
        source_url=str(data["source_url"]),
        user_goal=str(data["user_goal"]),
        lifecycle_family=str(data["lifecycle_family"]),
        states=tuple(StateSpec(**item) for item in data["states"]),
        transitions=tuple(transition_from_dict(item) for item in data["transitions"]),
        financial_exposures=tuple(data.get("financial_exposures", ())),
        principal_gates=tuple(PrincipalGate(x) for x in data.get("principal_gates", ())),
        proof_artifacts=tuple(data.get("proof_artifacts", ())),
        reconciliation=str(data["reconciliation"]),
        servicing_operations=tuple(data.get("servicing_operations", ())),
        unknowns=tuple(data.get("unknowns", ())),
        new_primitives=tuple(data.get("new_primitives", ())),
        evidence=tuple(EvidenceRef(**item) for item in data.get("evidence", ())),
        confidence={str(key): float(value) for key, value in data.get("confidence", {}).items()},
    )


def adapter_from_dict(data: Mapping[str, Any]) -> AdapterDraft:
    key_data = data["key"]
    return AdapterDraft(
        adapter_version=str(data["adapter_version"]),
        key=AdapterKey(**key_data),
        ir_digest=str(data["ir_digest"]),
        allowed_origins=tuple(data["allowed_origins"]),
        entry_urls=tuple(data["entry_urls"]),
        operation=str(data["operation"]),
        subject_type=str(data["subject_type"]),
        required_constraints=tuple(data.get("required_constraints", ())),
        initial_state=str(data["initial_state"]),
        states=tuple(StateSpec(**item) for item in data["states"]),
        state_recognizers=tuple(
            StateRecognizer(
                state=item["state"],
                signals=tuple(item["signals"]),
                confidence=float(item["confidence"]),
                predicates=tuple(DomPredicate(**predicate) for predicate in item.get("predicates", ())),
            )
            for item in data.get("state_recognizers", ())
        ),
        transitions=tuple(transition_from_dict(item) for item in data["transitions"]),
        guards=tuple(data.get("guards", ())),
        brokers=tuple(data.get("brokers", ())),
        proof_signals=tuple(data.get("proof_signals", ())),
        servicing=tuple(data.get("servicing", ())),
        requested_maximum_level=PromotionLevel(data["requested_maximum_level"]),
        unknowns=tuple(data.get("unknowns", ())),
        evidence=tuple(EvidenceRef(**item) for item in data.get("evidence", ())),
        extraction_rules=tuple(ExtractionRule(**item) for item in data.get("extraction_rules", ())),
        step_specs=tuple(StepSpec(**item) for item in data.get("step_specs", ())),
        action_bindings=tuple(
            ActionBinding(
                action_id=item["action_id"],
                state=item["state"],
                control_selector=item["control_selector"],
                label_pattern_ref=item["label_pattern_ref"],
                element_type=item["element_type"],
                cross_checks=tuple(item.get("cross_checks", ())),
            )
            for item in data.get("action_bindings", ())
        ),
        cross_checks=tuple(CrossCheck(**item) for item in data.get("cross_checks", ())),
    )
