"""Compile verified adapter drafts into data-only browser capability manifests.

The browser runtime never consumes an induction draft directly. This compiler
projects only reviewed origins, typed transitions, promotion state, limits and
proof requirements into the extension's provider-neutral manifest format.
Unknown or under-promoted side effects remain present but disabled.
"""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import urlparse

from .canonical import digest
from .models import Actor, AdapterDraft, PROMOTION_ORDER, PromotionLevel, Reversibility


def _semantic_version(value: str) -> str:
    parts = value.split(".")
    if not all(part.isdigit() for part in parts) or len(parts) not in {2, 3}:
        raise ValueError("adapter version must contain two or three numeric components")
    return ".".join((*parts, "0")) if len(parts) == 2 else value


def _identifier(value: str, *, fallback: str) -> str:
    normalized = re.sub(r"[^a-z0-9_.-]+", "_", value.lower()).strip("_.-")
    return normalized or fallback


def _versioned_identifier(value: str, *, fallback: str) -> str:
    normalized = _identifier(value, fallback=fallback)
    return normalized if re.search(r"\.v\d+$", normalized) else f"{normalized}.v1"


def _origin(value: str) -> str:
    parsed = urlparse(value)
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password or parsed.port:
        raise ValueError(f"browser manifest origin must be an exact HTTPS origin: {value}")
    if parsed.path not in {"", "/"} or parsed.params or parsed.query or parsed.fragment:
        raise ValueError(f"browser manifest origin cannot contain a path, query or fragment: {value}")
    return f"https://{parsed.hostname.lower()}"


def compile_browser_manifest(
    adapter: AdapterDraft,
    *,
    current_level: PromotionLevel,
    max_observation_pages: int = 3,
) -> dict[str, Any]:
    """Return an extension-compatible manifest for an already verified adapter.

    This does not promote the adapter. The caller must supply the authoritative
    registry level; values above the verifier/compiler ceiling are rejected.
    """

    if current_level is PromotionLevel.UNSUPPORTED:
        raise PermissionError("unsupported adapters cannot be exported to the browser runtime")
    if PROMOTION_ORDER[current_level] > PROMOTION_ORDER[adapter.requested_maximum_level]:
        raise PermissionError(
            f"current level {current_level.value} exceeds adapter ceiling {adapter.requested_maximum_level.value}"
        )
    if not 1 <= max_observation_pages <= 10:
        raise ValueError("max_observation_pages must be between 1 and 10")

    origins = tuple(dict.fromkeys(_origin(value) for value in adapter.allowed_origins))
    if not origins:
        raise ValueError("at least one allowed origin is required")
    provider = origins[0].removeprefix("https://")
    capability = _versioned_identifier(adapter.key.capability, fallback="capability")
    profile_purpose = f"{provider}/{capability}"
    disclosure_purpose = f"{profile_purpose}/disclosure"
    side_effects_enabled = (
        PROMOTION_ORDER[current_level] >= PROMOTION_ORDER[PromotionLevel.BOUNDED_AUTONOMOUS]
        and not adapter.unknowns
    )

    actions: list[dict[str, Any]] = [
        {
            "id": "capability.observe.v1",
            "transitionId": None,
            "effectClass": "observation",
            "boundary": "read_only",
            "enabled": PROMOTION_ORDER[current_level] >= PROMOTION_ORDER[PromotionLevel.OBSERVED],
            "requiresConfirmation": False,
        }
    ]
    seen_action_ids = {"capability.observe.v1"}
    for transition in adapter.transitions:
        action_id = _versioned_identifier(transition.id, fallback="transition")
        if action_id in seen_action_ids:
            raise ValueError(f"duplicate browser action id after normalization: {action_id}")
        seen_action_ids.add(action_id)
        principal_gate = bool(
            transition.actor is Actor.USER
            or (transition.effect and (transition.effect.principal_gates or transition.effect.possible_principal_gates))
        )
        actionable = bool(
            transition.side_effect
            and transition.actor is Actor.AGENT
            and transition.effect is not None
            and transition.reversibility is not Reversibility.UNKNOWN
            and not principal_gate
            and side_effects_enabled
        )
        actions.append(
            {
                "id": action_id,
                "transitionId": transition.id,
                "effectClass": transition.effect.effect_type if transition.effect else "state_transition",
                "boundary": (
                    f"{transition.binding.value}_{transition.reversibility.value}"
                    if transition.side_effect
                    else "read_only"
                ),
                "enabled": actionable if transition.side_effect else True,
                "requiresConfirmation": bool(transition.side_effect),
                "principalGate": principal_gate,
                "reconciliation": transition.effect.reconciliation_method if transition.effect else None,
                "proofRequirements": list(transition.effect.proof_requirements) if transition.effect else [],
            }
        )

    manifest: dict[str, Any] = {
        "provider": provider,
        "capability": capability,
        "adapterVersion": _semantic_version(adapter.adapter_version),
        "adapterRef": adapter.key.ref,
        "adapterDigest": adapter.adapter_digest,
        "irDigest": adapter.ir_digest,
        "policyVersion": adapter.key.policy_version,
        "region": adapter.key.region,
        "channel": adapter.key.channel,
        "promotionLevel": current_level.value,
        "allowedOrigins": list(origins),
        "purposes": {
            "profile": profile_purpose,
            "guestDetails": disclosure_purpose,
        },
        "disclosure": {
            "origin": origins[0],
            "purpose": disclosure_purpose,
            "fields": ["subjectHandle"],
        },
        "entryUrls": list(adapter.entry_urls),
        "requiredConstraints": list(adapter.required_constraints),
        "guards": list(adapter.guards),
        "brokers": list(adapter.brokers),
        # XXX is the ISO 4217 no-currency sentinel. An induced pack must replace
        # it with reviewed currencies before a currency-bound core can dispatch.
        "limits": {"maxSearchPages": max_observation_pages, "currencies": ["XXX"]},
        "stateRecognizers": [
            {
                "state": recognizer.state,
                "predicates": [
                    {
                        "kind": predicate.kind,
                        "selector": predicate.selector,
                        "patternRef": predicate.pattern_ref,
                        "field": predicate.field,
                    }
                    for predicate in recognizer.predicates
                ] or [{"kind": "text_matches", "pattern": re.escape(signal)} for signal in recognizer.signals],
                "confidence": recognizer.confidence,
            }
            for recognizer in adapter.state_recognizers
        ],
        "extraction": [
            {
                "state": rule.state,
                "field": rule.field,
                "selector": rule.selector,
                "source": rule.source,
                "patternRef": rule.pattern_ref,
                "primitive": rule.primitive,
                "multiple": rule.multiple,
                "authoritySource": rule.authority_source,
            }
            for rule in adapter.extraction_rules
        ],
        "stepGraph": (
            [
                {
                    "stage": step.stage,
                    "command": step.command,
                    "expectedState": step.expected_state,
                    "onUnrecognized": step.on_unrecognized,
                    "boundary": step.boundary,
                    **({"successStage": step.success_stage} if step.success_stage else {}),
                    **({"liveBoundary": step.live_boundary} if step.live_boundary else {}),
                }
                for step in adapter.step_specs
            ]
            if adapter.step_specs
            else [
                {
                    "stage": state.id,
                    "command": "WINDOW_OBSERVE_STATE",
                    "expectedState": state.id,
                    "onUnrecognized": "blocked",
                    "boundary": "read_only",
                }
                for state in adapter.states
                if not state.terminal
            ]
        ),
        "actionBindings": [
            {
                "actionId": binding.action_id,
                "state": binding.state,
                "control": {
                    "selector": binding.control_selector,
                    "labelPatternRef": binding.label_pattern_ref,
                    "elementType": binding.element_type,
                },
                "crossChecks": list(binding.cross_checks),
            }
            for binding in adapter.action_bindings
        ],
        "crossChecks": [
            {
                "id": check.id,
                "kind": check.kind,
                "state": check.state,
                "fact": check.fact,
                "contractField": check.contract_field,
            }
            for check in adapter.cross_checks
        ],
        "runtimeFragments": {
            recognizer.state: {
                "interpreter": "generic",
                "signals": list(recognizer.signals),
            }
            for recognizer in adapter.state_recognizers
        },
        "actions": actions,
        "proof": {"success": list(adapter.proof_signals)},
        "servicing": list(adapter.servicing),
        "unknowns": list(adapter.unknowns),
    }
    manifest["manifestDigest"] = digest(manifest)
    return manifest
