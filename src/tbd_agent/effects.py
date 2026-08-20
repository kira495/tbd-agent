"""Typed effect definitions and exact, signed authority grants."""

from __future__ import annotations

import hashlib
import hmac
from dataclasses import dataclass
from datetime import timedelta
from enum import StrEnum
from typing import Any, Iterable, Mapping

from .canonical import canonical_json, digest, isoformat, parse_time, random_id, utc_now
from .models import Actor, PrincipalGate, PromotionLevel, Reversibility


class EffectValidationError(ValueError):
    pass


class GrantValidationError(PermissionError):
    pass


class AuthorityKind(StrEnum):
    NONE = "none"
    TYPED_GRANT = "typed_grant"
    PRINCIPAL_ONLY = "principal_only"
    EXTERNAL_ACTOR = "external_actor"


class RetryPolicy(StrEnum):
    NEVER = "never"
    IDEMPOTENT = "idempotent"
    RECONCILE_FIRST = "reconcile_first"


@dataclass(frozen=True)
class ParameterSpec:
    types: tuple[type, ...]
    required: bool = True
    minimum: float | None = None
    allowed_values: tuple[Any, ...] = ()

    def validate(self, name: str, value: Any) -> str | None:
        if bool in self.types:
            valid_type = isinstance(value, bool)
        elif isinstance(value, bool):
            valid_type = False
        else:
            valid_type = isinstance(value, self.types)
        if not valid_type:
            expected = "/".join(item.__name__ for item in self.types)
            return f"{name} must be {expected}"
        if self.minimum is not None and float(value) < self.minimum:
            return f"{name} must be >= {self.minimum}"
        if self.allowed_values and value not in self.allowed_values:
            return f"{name} must be one of {self.allowed_values}"
        return None


@dataclass(frozen=True)
class EffectDefinition:
    name: str
    version: str
    description: str
    actor: Actor
    reversibility: Reversibility
    authority: AuthorityKind
    parameters: Mapping[str, ParameterSpec]
    authority_fields: tuple[str, ...]
    exposure_types: tuple[str, ...]
    proof_requirements: tuple[str, ...]
    retry_policy: RetryPolicy
    minimum_promotion: PromotionLevel = PromotionLevel.SUPERVISED
    required_principal_gates: tuple[PrincipalGate, ...] = ()
    allow_additional_parameters: bool = False

    @property
    def ref(self) -> str:
        return f"{self.name}@{self.version}"

    def validate_parameters(self, parameters: Mapping[str, Any]) -> None:
        errors: list[str] = []
        for name, spec in self.parameters.items():
            if name not in parameters:
                if spec.required:
                    errors.append(f"missing parameter: {name}")
                continue
            error = spec.validate(name, parameters[name])
            if error:
                errors.append(error)
        if not self.allow_additional_parameters:
            extra = sorted(set(parameters) - set(self.parameters))
            if extra:
                errors.append(f"unknown parameters: {', '.join(extra)}")
        if errors:
            raise EffectValidationError("; ".join(errors))


@dataclass(frozen=True)
class EffectRequest:
    effect_id: str
    effect_type: str
    adapter_ref: str
    adapter_digest: str
    case_id: str
    transition_id: str
    parameters: Mapping[str, Any]
    requested_at: str

    @property
    def request_digest(self) -> str:
        return digest(self)


@dataclass(frozen=True)
class ExecutionGrant:
    grant_id: str
    effect_digest: str
    effect_type: str
    subject_id: str
    authority_fields: Mapping[str, Any]
    accepted_exposures: tuple[str, ...]
    not_before: str
    expires_at: str
    max_uses: int
    issuer: str
    signature: str

    def unsigned_payload(self) -> dict[str, Any]:
        return {
            "grant_id": self.grant_id,
            "effect_digest": self.effect_digest,
            "effect_type": self.effect_type,
            "subject_id": self.subject_id,
            "authority_fields": dict(self.authority_fields),
            "accepted_exposures": list(self.accepted_exposures),
            "not_before": self.not_before,
            "expires_at": self.expires_at,
            "max_uses": self.max_uses,
            "issuer": self.issuer,
        }


class GrantSigner:
    """Issues one-effect grants.

    HMAC is sufficient for this local reference runtime. A deployment should put
    the signing key in an isolated policy service or KMS and expose only verify.
    """

    def __init__(self, secret: bytes, issuer: str = "local-policy-service") -> None:
        if len(secret) < 32:
            raise ValueError("grant signing secret must be at least 32 bytes")
        self._secret = secret
        self.issuer = issuer

    def _signature(self, payload: Mapping[str, Any]) -> str:
        value = hmac.new(self._secret, canonical_json(payload).encode(), hashlib.sha256).hexdigest()
        return "hmac-sha256:" + value

    def issue(
        self,
        request: EffectRequest,
        definition: EffectDefinition,
        *,
        subject_id: str,
        accepted_exposures: Iterable[str] | None = None,
        ttl: timedelta = timedelta(minutes=10),
        max_uses: int = 1,
    ) -> ExecutionGrant:
        definition.validate_parameters(request.parameters)
        if definition.authority not in {AuthorityKind.TYPED_GRANT, AuthorityKind.PRINCIPAL_ONLY}:
            raise GrantValidationError(f"{definition.name} does not accept a user execution grant")
        missing = [name for name in definition.authority_fields if name not in request.parameters]
        if missing:
            raise GrantValidationError(f"authority fields absent from request: {missing}")
        accepted = tuple(sorted(set(accepted_exposures or ())))
        unaccepted = sorted(set(definition.exposure_types) - set(accepted))
        if unaccepted:
            raise GrantValidationError(f"unaccepted effect exposures: {unaccepted}")
        now = utc_now()
        payload = {
            "grant_id": random_id("grant"),
            "effect_digest": request.request_digest,
            "effect_type": definition.name,
            "subject_id": subject_id,
            "authority_fields": {name: request.parameters[name] for name in definition.authority_fields},
            "accepted_exposures": list(accepted),
            "not_before": isoformat(now),
            "expires_at": isoformat(now + ttl),
            "max_uses": max_uses,
            "issuer": self.issuer,
        }
        return ExecutionGrant(**payload, signature=self._signature(payload))

    def verify(
        self,
        grant: ExecutionGrant,
        request: EffectRequest,
        definition: EffectDefinition,
        *,
        expected_subject_id: str | None = None,
    ) -> None:
        if not hmac.compare_digest(grant.signature, self._signature(grant.unsigned_payload())):
            raise GrantValidationError("grant signature is invalid")
        now = utc_now()
        if now < parse_time(grant.not_before) or now >= parse_time(grant.expires_at):
            raise GrantValidationError("grant is not currently valid")
        if grant.effect_digest != request.request_digest:
            raise GrantValidationError("grant is not bound to this exact effect")
        if grant.effect_type != definition.name:
            raise GrantValidationError("grant effect type mismatch")
        if expected_subject_id is not None and grant.subject_id != expected_subject_id:
            raise GrantValidationError("grant belongs to a different principal")
        expected = {name: request.parameters.get(name) for name in definition.authority_fields}
        if dict(grant.authority_fields) != expected:
            raise GrantValidationError("grant authority fields do not match request")
        missing = sorted(set(definition.exposure_types) - set(grant.accepted_exposures))
        if missing:
            raise GrantValidationError(f"grant does not accept exposures: {missing}")
        if grant.max_uses != 1:
            raise GrantValidationError("runtime only accepts one-use grants")


class EffectRegistry:
    def __init__(self, definitions: Iterable[EffectDefinition] = (), *, frozen: bool = False) -> None:
        self._definitions: dict[str, EffectDefinition] = {}
        self._frozen = False
        for definition in definitions:
            self.register(definition)
        self._frozen = frozen

    def register(self, definition: EffectDefinition) -> None:
        if self._frozen:
            raise PermissionError("effect registry is frozen; create a reviewed extension release")
        if definition.name in self._definitions:
            raise ValueError(f"effect already registered: {definition.name}")
        self._definitions[definition.name] = definition

    def get(self, name: str) -> EffectDefinition:
        try:
            return self._definitions[name]
        except KeyError as exc:
            raise KeyError(f"unknown effect type: {name}") from exc

    def find(self, name: str) -> EffectDefinition | None:
        return self._definitions.get(name)

    def names(self) -> tuple[str, ...]:
        return tuple(sorted(self._definitions))

    @property
    def frozen(self) -> bool:
        return self._frozen

    def with_reviewed_extensions(self, extensions: Iterable["ReviewedEffectExtension"]) -> "EffectRegistry":
        definitions = list(self._definitions.values())
        for extension in extensions:
            extension.validate()
            definitions.append(extension.definition)
        return EffectRegistry(definitions, frozen=True)

    def manifest(self) -> list[dict[str, Any]]:
        return [
            {
                "name": item.name,
                "version": item.version,
                "description": item.description,
                "actor": item.actor.value,
                "reversibility": item.reversibility.value,
                "authority": item.authority.value,
                "authority_fields": list(item.authority_fields),
                "exposure_types": list(item.exposure_types),
                "proof_requirements": list(item.proof_requirements),
                "retry_policy": item.retry_policy.value,
                "minimum_promotion": item.minimum_promotion.value,
                "required_principal_gates": [gate.value for gate in item.required_principal_gates],
            }
            for item in sorted(self._definitions.values(), key=lambda value: value.name)
        ]


REQUIRED_EXTENSION_TESTS = frozenset(
    {"authority_review", "schema_validation", "retry_counterexample", "proof_reconciliation", "adversarial_fixture"}
)


@dataclass(frozen=True)
class ReviewedEffectExtension:
    """Human-reviewed, test-attested addition to a new registry release."""

    definition: EffectDefinition
    review_id: str
    approved_by: str
    evidence_digests: tuple[str, ...]
    test_artifacts: Mapping[str, str]

    def validate(self) -> None:
        if not self.review_id or not self.approved_by:
            raise PermissionError("effect extension requires named review and approver")
        if not self.evidence_digests or any(not item.startswith("sha256:") for item in self.evidence_digests):
            raise PermissionError("effect extension requires content-addressed evidence")
        missing = sorted(REQUIRED_EXTENSION_TESTS - set(self.test_artifacts))
        invalid = sorted(name for name, value in self.test_artifacts.items() if not value.startswith("sha256:"))
        if missing or invalid:
            raise PermissionError(f"effect extension attestations invalid; missing={missing}, invalid={invalid}")


TEXT = ParameterSpec((str,))
MONEY = ParameterSpec((int, float), minimum=0)
OPTIONAL_TEXT = ParameterSpec((str,), required=False)
OPTIONAL_MONEY = ParameterSpec((int, float), required=False, minimum=0)


def _effect(
    name: str,
    description: str,
    *,
    actor: Actor = Actor.AGENT,
    reversibility: Reversibility = Reversibility.CONDITIONAL,
    authority: AuthorityKind = AuthorityKind.TYPED_GRANT,
    parameters: Mapping[str, ParameterSpec],
    authority_fields: tuple[str, ...] = (),
    exposures: tuple[str, ...] = (),
    proof: tuple[str, ...] = (),
    retry: RetryPolicy = RetryPolicy.RECONCILE_FIRST,
    minimum: PromotionLevel = PromotionLevel.SUPERVISED,
    gates: tuple[PrincipalGate, ...] = (),
) -> EffectDefinition:
    return EffectDefinition(
        name=name,
        version="1.0",
        description=description,
        actor=actor,
        reversibility=reversibility,
        authority=authority,
        parameters=parameters,
        authority_fields=authority_fields,
        exposure_types=exposures,
        proof_requirements=proof,
        retry_policy=retry,
        minimum_promotion=minimum,
        required_principal_gates=gates,
    )


def default_effect_registry() -> EffectRegistry:
    """Return the reviewed v1 semantic effect vocabulary.

    A site-specific behavior that cannot be expressed with these effects remains
    an extension proposal; induction cannot add to this registry itself.
    """

    common = {"provider": TEXT, "resource": TEXT}
    definitions = [
        _effect(
            "observe_public_state",
            "Read public provider state without changing it.",
            authority=AuthorityKind.NONE,
            reversibility=Reversibility.READ_ONLY,
            parameters={"provider": TEXT, "resource": TEXT},
            proof=("observation_evidence",),
            retry=RetryPolicy.IDEMPOTENT,
            minimum=PromotionLevel.OBSERVED,
        ),
        _effect(
            "create_account",
            "Create a recoverable provider account from an opaque broker plan.",
            parameters={
                "provider": TEXT,
                "account_handle": TEXT,
                "terms_digest": TEXT,
                "recovery_owner_id": TEXT,
            },
            authority_fields=("provider", "account_handle", "terms_digest", "recovery_owner_id"),
            exposures=("account_creation", "provider_terms"),
            proof=("account_id", "recovery_verified"),
        ),
        _effect(
            "reserve_inventory",
            "Create a temporary provider-side hold or reservation.",
            parameters={**common, "quote_id": OPTIONAL_TEXT, "max_amount": OPTIONAL_MONEY, "currency": OPTIONAL_TEXT},
            authority_fields=("provider", "resource", "max_amount", "currency"),
            exposures=("authorization_hold",),
            proof=("reservation_id", "hold_expiry"),
        ),
        _effect(
            "capture_payment",
            "Make an immediate payment for an exact resource.",
            reversibility=Reversibility.IRREVERSIBLE,
            parameters={
                **common,
                "amount": MONEY,
                "currency": TEXT,
                "quote_digest": TEXT,
                "terms_digest": TEXT,
                "payment_authorization_id": TEXT,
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
            exposures=("immediate_charge",),
            proof=("transaction_id", "provider_status"),
        ),
        _effect(
            "schedule_future_collection",
            "Authorize a later conditional collection within a fixed envelope.",
            parameters={**common, "max_amount": MONEY, "currency": TEXT, "condition": TEXT, "expires_at": TEXT},
            authority_fields=("provider", "resource", "max_amount", "currency", "condition", "expires_at"),
            exposures=("future_charge",),
            proof=("mandate_id", "collection_condition"),
        ),
        _effect(
            "place_standing_offer",
            "Place a bid or offer with a maximum and expiry.",
            parameters={**common, "max_amount": MONEY, "currency": TEXT, "expires_at": TEXT},
            authority_fields=("provider", "resource", "max_amount", "currency", "expires_at"),
            exposures=("maximum_bid", "future_charge"),
            proof=("offer_id", "offer_terms"),
        ),
        _effect(
            "start_recurring_entitlement",
            "Start a recurring subscription or membership.",
            parameters={**common, "max_amount": MONEY, "currency": TEXT, "interval": TEXT, "cancel_terms": TEXT},
            authority_fields=("provider", "resource", "max_amount", "currency", "interval", "cancel_terms"),
            exposures=("recurring_charge",),
            proof=("subscription_id", "renewal_terms"),
        ),
        _effect(
            "book_service",
            "Bind an appointment, ticket, trip, or service booking.",
            reversibility=Reversibility.CONDITIONAL,
            parameters={**common, "slot": TEXT, "max_amount": OPTIONAL_MONEY, "currency": OPTIONAL_TEXT, "cancel_terms": TEXT},
            authority_fields=("provider", "resource", "slot", "max_amount", "currency", "cancel_terms"),
            exposures=("immediate_charge", "conditional_cancellation"),
            proof=("booking_id", "provider_status"),
        ),
        _effect(
            "submit_application",
            "Submit a case or application without making attestations for the principal.",
            parameters={**common, "application_digest": TEXT},
            authority_fields=("provider", "resource", "application_digest"),
            exposures=("application_submission", "personal_data_disclosure"),
            proof=("case_id", "submission_status"),
        ),
        _effect(
            "send_message",
            "Send exact approved content to an exact recipient.",
            reversibility=Reversibility.IRREVERSIBLE,
            parameters={"provider": TEXT, "recipient": TEXT, "content_digest": TEXT},
            authority_fields=("provider", "recipient", "content_digest"),
            exposures=("external_communication",),
            proof=("message_id", "delivery_status"),
        ),
        _effect(
            "record_counterparty_acceptance",
            "Record a binding counterparty decision received from the provider.",
            actor=Actor.COUNTERPARTY,
            authority=AuthorityKind.EXTERNAL_ACTOR,
            parameters={**common, "counterparty_id": TEXT, "decision_id": TEXT},
            proof=("counterparty_event",),
            retry=RetryPolicy.NEVER,
        ),
        _effect(
            "record_variable_invoice",
            "Record a provider invoice determined after service performance.",
            actor=Actor.PROVIDER,
            authority=AuthorityKind.EXTERNAL_ACTOR,
            parameters={**common, "amount": MONEY, "currency": TEXT, "invoice_id": TEXT},
            exposures=("post_service_liability",),
            proof=("invoice_id", "invoice_breakdown"),
            retry=RetryPolicy.NEVER,
        ),
        _effect(
            "accept_revised_value",
            "Accept a value revised after inspection or custody transfer.",
            reversibility=Reversibility.IRREVERSIBLE,
            parameters={**common, "amount": MONEY, "currency": TEXT, "inspection_id": TEXT},
            authority_fields=("provider", "resource", "amount", "currency", "inspection_id"),
            exposures=("revised_value",),
            proof=("acceptance_id", "final_value"),
        ),
        _effect(
            "transfer_asset_custody",
            "Principal physically transfers an asset or original document.",
            actor=Actor.USER,
            authority=AuthorityKind.PRINCIPAL_ONLY,
            reversibility=Reversibility.CONDITIONAL,
            parameters={**common, "handoff_location": TEXT},
            authority_fields=("provider", "resource", "handoff_location"),
            exposures=("asset_custody",),
            proof=("custody_receipt",),
            retry=RetryPolicy.NEVER,
            gates=(PrincipalGate.IN_PERSON,),
        ),
        _effect(
            "bind_regulated_contract",
            "Principal accepts legal, medical, insurance, or regulated terms.",
            actor=Actor.USER,
            authority=AuthorityKind.PRINCIPAL_ONLY,
            reversibility=Reversibility.IRREVERSIBLE,
            parameters={**common, "terms_digest": TEXT},
            authority_fields=("provider", "resource", "terms_digest"),
            exposures=("regulated_contract",),
            proof=("contract_id", "terms_digest"),
            retry=RetryPolicy.NEVER,
            gates=(PrincipalGate.LEGAL_ATTESTATION,),
        ),
        _effect(
            "release_escrow",
            "Release held value after a verified condition.",
            reversibility=Reversibility.IRREVERSIBLE,
            parameters={**common, "amount": MONEY, "currency": TEXT, "condition_proof": TEXT},
            authority_fields=("provider", "resource", "amount", "currency", "condition_proof"),
            exposures=("escrow_release",),
            proof=("release_id", "provider_status"),
        ),
        _effect(
            "cancel_commitment",
            "Cancel an existing provider commitment under exact known terms.",
            parameters={**common, "commitment_id": TEXT, "max_penalty": MONEY, "currency": TEXT},
            authority_fields=("provider", "resource", "commitment_id", "max_penalty", "currency"),
            exposures=("cancellation_penalty",),
            proof=("cancellation_id", "refund_status"),
        ),
        _effect(
            "acquire_entitlement",
            "Acquire a zero-price or paid digital entitlement.",
            parameters={**common, "amount": MONEY, "currency": TEXT},
            authority_fields=("provider", "resource", "amount", "currency"),
            exposures=("immediate_charge", "entitlement_terms"),
            proof=("entitlement_id", "account_history"),
        ),
        _effect(
            "handoff_channel",
            "Persist a cross-channel continuation reference.",
            authority=AuthorityKind.NONE,
            reversibility=Reversibility.READ_ONLY,
            parameters={"provider": TEXT, "resource": TEXT, "channel": TEXT, "continuation_ref": TEXT},
            proof=("continuation_ref",),
            retry=RetryPolicy.IDEMPOTENT,
            minimum=PromotionLevel.PREPARED,
        ),
        _effect(
            "complete_after_timer",
            "Record provider-defined automatic completion after a timer.",
            actor=Actor.TIME,
            authority=AuthorityKind.EXTERNAL_ACTOR,
            parameters={**common, "timer_id": TEXT},
            proof=("provider_status", "timer_expiry"),
            retry=RetryPolicy.NEVER,
        ),
    ]
    return EffectRegistry(definitions, frozen=True)
