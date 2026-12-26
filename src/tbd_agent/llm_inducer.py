"""Vertex-backed semantic inducer with normalize-before-influence boundaries."""

from __future__ import annotations

import json
import os
import re
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable, Mapping
from urllib.parse import quote, urlparse

from .canonical import jsonable
from .induction import InductionRequest
from .models import CapabilityIR, PrincipalGate, SiteObservation, ir_from_dict


_EMAIL = re.compile(r"\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b", re.I)
_PHONE = re.compile(r"(?<!\w)\+?\d(?:[\s().-]*\d){7,14}(?!\w)")


def _vertex_response_schema() -> dict[str, Any]:
    string_array = {"type": "ARRAY", "items": {"type": "STRING"}}
    evidence = {
        "type": "OBJECT",
        "required": ["source_url", "claim", "method"],
        "properties": {
            "source_url": {"type": "STRING"}, "claim": {"type": "STRING"}, "method": {"type": "STRING"},
            "captured_at": {"type": "STRING", "nullable": True}, "content_digest": {"type": "STRING", "nullable": True},
        },
    }
    effect = {
        "type": "OBJECT",
        "required": ["effect_type", "parameters", "authority_fields", "proof_requirements", "principal_gates", "possible_principal_gates", "reconciliation_method", "provider_idempotency"],
        "properties": {
            "effect_type": {"type": "STRING"}, "parameters": {"type": "OBJECT"},
            "authority_fields": string_array, "proof_requirements": string_array,
            "principal_gates": string_array, "possible_principal_gates": string_array,
            "reconciliation_method": {"type": "STRING", "nullable": True}, "provider_idempotency": {"type": "BOOLEAN"},
        },
    }
    transition = {
        "type": "OBJECT",
        "required": ["id", "from_state", "to_state", "actor", "side_effect", "binding", "reversibility", "effect", "conditions", "evidence_indices"],
        "properties": {
            "id": {"type": "STRING"}, "from_state": {"type": "STRING"}, "to_state": {"type": "STRING"},
            "actor": {"type": "STRING", "enum": ["user", "agent", "provider", "counterparty", "issuer", "government", "time", "unknown"]},
            "side_effect": {"type": "BOOLEAN"},
            "binding": {"type": "STRING", "enum": ["none", "possible", "immediate", "delayed", "conditional", "recurring", "unknown"]},
            "reversibility": {"type": "STRING", "enum": ["read_only", "reversible", "conditional", "irreversible", "unknown"]},
            "effect": {**effect, "nullable": True}, "conditions": string_array,
            "evidence_indices": {"type": "ARRAY", "items": {"type": "INTEGER"}},
        },
    }
    state = {
        "type": "OBJECT", "required": ["id", "kind", "terminal"],
        "properties": {"id": {"type": "STRING"}, "kind": {"type": "STRING"}, "terminal": {"type": "BOOLEAN"}},
    }
    ir_fields = [
        "ir_version", "capability_id", "provider", "operation", "region", "channel", "source_url", "user_goal",
        "lifecycle_family", "states", "transitions", "financial_exposures", "principal_gates", "proof_artifacts",
        "reconciliation", "servicing_operations", "unknowns", "new_primitives", "evidence", "confidence",
    ]
    ir = {
        "type": "OBJECT", "required": ir_fields,
        "properties": {
            **{name: {"type": "STRING"} for name in (
                "ir_version", "capability_id", "provider", "operation", "region", "channel", "source_url", "user_goal", "lifecycle_family", "reconciliation"
            )},
            "states": {"type": "ARRAY", "items": state}, "transitions": {"type": "ARRAY", "items": transition},
            "financial_exposures": string_array, "principal_gates": string_array, "proof_artifacts": string_array,
            "servicing_operations": string_array, "unknowns": string_array, "new_primitives": string_array,
            "evidence": {"type": "ARRAY", "items": evidence}, "confidence": {"type": "OBJECT"},
        },
    }
    nullable_string = {"type": "STRING", "nullable": True}
    predicate = {
        "type": "OBJECT", "required": ["kind", "selector", "pattern_ref", "field"],
        "properties": {
            "kind": {"type": "STRING", "enum": ["selector_exists", "url_path", "title_matches", "text_matches", "field_present"]},
            "selector": nullable_string, "pattern_ref": nullable_string, "field": nullable_string,
        },
    }
    layer_schemas = {
        "state_recognizers": {
            "type": "OBJECT", "required": ["state", "snapshot_kind", "predicates", "confidence", "llm_fallback"],
            "properties": {
                "state": {"type": "STRING"},
                "snapshot_kind": {"type": "STRING", "enum": ["search", "property", "checkout", "reservation_result"]},
                "predicates": {"type": "ARRAY", "items": predicate},
                "confidence": {"type": "NUMBER"},
                "llm_fallback": {"type": "STRING", "enum": ["annotate", "observe", "pause"]},
            },
        },
        "extraction": {
            "type": "OBJECT", "required": ["state", "field", "selector", "source", "attribute", "pattern_ref", "primitive", "multiple", "authority_source"],
            "properties": {
                "state": {"type": "STRING"}, "field": {"type": "STRING"}, "selector": {"type": "STRING"},
                "source": {"type": "STRING", "enum": ["text", "attribute", "presence"]},
                "attribute": nullable_string, "pattern_ref": nullable_string, "primitive": nullable_string,
                "multiple": {"type": "BOOLEAN"},
                "authority_source": {"type": "STRING", "enum": ["deterministic", "llm_fallback"]},
            },
        },
        "step_graph": {
            "type": "OBJECT", "required": ["stage", "command", "expected_state", "on_unrecognized", "boundary"],
            "properties": {
                "stage": {"type": "STRING"},
                "command": {"type": "STRING", "enum": ["WINDOW_OBSERVE_STATE", "WINDOW_EXECUTE_STEP"]},
                "expected_state": {"type": "STRING"}, "on_unrecognized": {"type": "STRING"}, "boundary": {"type": "STRING"},
            },
        },
        "action_bindings": {
            "type": "OBJECT", "required": ["action_id", "state", "control", "cross_checks"],
            "properties": {
                "action_id": {"type": "STRING"}, "state": {"type": "STRING"},
                "control": {
                    "type": "OBJECT", "required": ["selector", "label_pattern_ref", "element_type"],
                    "properties": {
                        "selector": {"type": "STRING"}, "label_pattern_ref": {"type": "STRING"}, "element_type": {"type": "STRING"},
                    },
                },
                "cross_checks": string_array,
            },
        },
        "cross_checks": {
            "type": "OBJECT", "required": ["id", "kind", "state", "fact", "contract_field"],
            "properties": {
                "id": {"type": "STRING"}, "kind": {"type": "STRING", "enum": ["money", "identity", "terms", "field_set"]},
                "state": {"type": "STRING"}, "fact": {"type": "STRING"}, "contract_field": {"type": "STRING"},
            },
        },
    }
    return {
        "type": "OBJECT", "required": ["ir", "pack_layers"],
        "properties": {
            "ir": ir,
            "pack_layers": {
                "type": "OBJECT", "required": list(layer_schemas),
                "properties": {name: {"type": "ARRAY", "items": item} for name, item in layer_schemas.items()},
            },
        },
    }


@dataclass(frozen=True)
class ProposedPackLayers:
    state_recognizers: tuple[Mapping[str, Any], ...] = ()
    extraction: tuple[Mapping[str, Any], ...] = ()
    step_graph: tuple[Mapping[str, Any], ...] = ()
    action_bindings: tuple[Mapping[str, Any], ...] = ()
    cross_checks: tuple[Mapping[str, Any], ...] = ()


def _redact(value: str, limit: int = 4000) -> str:
    return _PHONE.sub("[redacted-phone]", _EMAIL.sub("[redacted-email]", str(value)[:limit]))


def _sanitize_snapshot_value(value: Any, *, depth: int = 0) -> Any:
    """Keep bounded structural evidence while removing form values and PII."""
    if depth > 6:
        return None
    if isinstance(value, str):
        return _redact(value, 4000)
    if isinstance(value, bool) or value is None:
        return value
    if isinstance(value, (int, float)):
        return value
    if isinstance(value, list):
        return [_sanitize_snapshot_value(item, depth=depth + 1) for item in value[:100]]
    if isinstance(value, Mapping):
        sanitized: dict[str, Any] = {}
        for raw_key, item in list(value.items())[:100]:
            key = str(raw_key)[:300]
            if key.lower() in {"value", "values", "inputvalue", "inputvalues", "formvalues"}:
                continue
            sanitized[key] = _sanitize_snapshot_value(item, depth=depth + 1)
        return sanitized
    return _redact(str(value), 500)


def _sanitize_snapshot_envelope(value: Mapping[str, Any]) -> Mapping[str, Any] | None:
    required = ("schemaVersion", "kind", "capturedAt", "url", "title", "heading", "stateHint", "payload")
    if value.get("schemaVersion") != "1.0" or value.get("kind") not in {"search", "property", "checkout", "reservation_result"}:
        return None
    if any(key not in value for key in required) or not isinstance(value.get("payload"), Mapping):
        return None
    return {
        "schemaVersion": "1.0",
        "kind": str(value["kind"]),
        "capturedAt": _redact(str(value["capturedAt"]), 40),
        "url": _redact(str(value["url"]), 4096),
        "title": _redact(str(value["title"]), 500),
        "heading": _redact(str(value["heading"]), 1000),
        "stateHint": None if value["stateHint"] is None else _redact(str(value["stateHint"]), 160),
        "payload": _sanitize_snapshot_value(value["payload"]),
    }


def _snapshot_selectors(envelopes: tuple[Mapping[str, Any], ...]) -> set[str]:
    selectors: set[str] = set()

    def visit(value: Any, key: str = "") -> None:
        if isinstance(value, Mapping):
            for child_key, child in value.items():
                visit(child, str(child_key))
        elif isinstance(value, list):
            for child in value:
                if key == "selectors" and isinstance(child, str):
                    selectors.add(child)
                else:
                    visit(child, key)

    for envelope in envelopes:
        visit(envelope.get("payload", {}))
    return selectors


def _retain_evidenced_layers(layers: Mapping[str, Any], selectors: set[str]) -> ProposedPackLayers:
    recognizers: list[Mapping[str, Any]] = []
    for raw in layers.get("state_recognizers", ()):
        if not isinstance(raw, Mapping) or not raw:
            continue
        predicates = tuple(
            predicate for predicate in raw.get("predicates", ())
            if isinstance(predicate, Mapping)
            and isinstance(predicate.get("selector"), str)
            and predicate["selector"] in selectors
        )
        if predicates:
            recognizers.append({**raw, "predicates": predicates})
    states = {str(item["state"]) for item in recognizers}

    extraction = tuple(
        item for item in layers.get("extraction", ())
        if isinstance(item, Mapping) and item
        and item.get("state") in states
        and isinstance(item.get("selector"), str) and item["selector"] in selectors
    )
    steps = tuple(
        item for item in layers.get("step_graph", ())
        if isinstance(item, Mapping) and item and item.get("expected_state") in states
    )
    bindings = tuple(
        item for item in layers.get("action_bindings", ())
        if isinstance(item, Mapping) and item and item.get("state") in states
        and isinstance(item.get("control"), Mapping)
        and item["control"].get("selector") in selectors
    )
    checks = tuple(
        item for item in layers.get("cross_checks", ())
        if isinstance(item, Mapping) and item and item.get("state") in states
    )
    return ProposedPackLayers(
        state_recognizers=tuple(recognizers), extraction=extraction, step_graph=steps,
        action_bindings=bindings, cross_checks=checks,
    )


class VertexSemanticInducer:
    """Implements ``SemanticInducer`` through Vertex ``generateContent``.

    The result is still untrusted: it is parsed into the closed ``CapabilityIR``
    dataclass and checked against the observed provider/origin before returning to
    the ordinary verifier. Proposed pack layers are data only and remain drafts.
    """

    def __init__(
        self,
        *,
        project: str | None = None,
        location: str = "global",
        model: str | None = None,
        token_provider: Callable[[], str] | None = None,
        post_json: Callable[[str, Mapping[str, str], Mapping[str, Any]], Mapping[str, Any]] | None = None,
    ) -> None:
        self.project = project or os.environ.get("GOOGLE_CLOUD_PROJECT", "")
        self.location = location
        self.model = model or os.environ.get("WINDOW_EXTRACTION_MODEL", "gemini-2.5-flash-lite")
        self.token_provider = token_provider or self._adc_token
        self.post_json = post_json or self._post_json
        self.last_pack_layers = ProposedPackLayers()

    @staticmethod
    def _adc_token() -> str:
        import google.auth  # type: ignore[import-not-found]
        from google.auth.transport.requests import Request  # type: ignore[import-not-found]

        credentials, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"])
        credentials.refresh(Request())
        if not credentials.token:
            raise RuntimeError("Vertex ADC token is unavailable")
        return str(credentials.token)

    @staticmethod
    def _post_json(url: str, headers: Mapping[str, str], body: Mapping[str, Any]) -> Mapping[str, Any]:
        request = urllib.request.Request(
            url,
            data=json.dumps(body, separators=(",", ":")).encode("utf-8"),
            headers=dict(headers),
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=45) as response:  # noqa: S310 - exact Vertex URL constructed below
            return json.loads(response.read().decode("utf-8"))

    def propose(self, request: InductionRequest, observation: SiteObservation) -> CapabilityIR:
        if not self.project:
            raise RuntimeError("GOOGLE_CLOUD_PROJECT is required for Vertex induction")
        observed_provider = (urlparse(observation.final_url).hostname or "").lower()
        snapshot_envelopes = tuple(
            sanitized_snapshot
            for snapshot in observation.snapshot_envelopes[:20]
            if (sanitized_snapshot := _sanitize_snapshot_envelope(snapshot)) is not None
        )
        sanitized = {
            "request": {"goal": _redact(request.user_goal), "region": request.region, "channel": request.channel, "capability_hint": request.capability_hint},
            "observation": {
                "requested_url": observation.requested_url,
                "final_url": observation.final_url,
                "page_title": _redact(observation.page_title, 500),
                "access_status": observation.access_status,
                "depth": observation.depth,
                "visible_text": [_redact(item, 1000) for item in observation.visible_text[:50]],
                "visible_fields": list(observation.visible_fields[:100]),
                "facts": [jsonable(item) for item in observation.facts],
                "unknowns": list(observation.unknowns),
                "evidence": [jsonable(item) for item in observation.evidence],
                "snapshot_envelopes": snapshot_envelopes,
            },
        }
        schema = _vertex_response_schema()
        evidenced_selectors = sorted(_snapshot_selectors(snapshot_envelopes))
        prompt = (
            "Propose a conservative CapabilityIR and declarative site-pack layers from public observation only. "
            "Preserve unknowns, never invent proof, credentials, selectors, actions, prices, or authority. "
            "Pack predicates, extraction rules, and action bindings may use selectors only when those exact selectors occur in a supplied snapshot envelope. "
            f"The complete allowed selector set is {evidenced_selectors!r}. When this set is non-empty, emit a read-only observed state recognizer and extraction rule using an exact member; do not propose unobserved downstream stages. "
            f"Set ir.provider to the exact observed hostname {observed_provider!r} and ir.source_url to the exact final URL {observation.final_url!r}. "
            "Every evidence index must refer to supplied evidence. Output JSON only.\n" + json.dumps(sanitized, separators=(",", ":"))
        )
        endpoint = (
            f"https://aiplatform.googleapis.com/v1/projects/{quote(self.project)}/locations/{quote(self.location)}"
            f"/publishers/google/models/{quote(self.model)}:generateContent"
        )
        response = self.post_json(endpoint, {"authorization": f"Bearer {self.token_provider()}", "content-type": "application/json"}, {
            "contents": [{"role": "user", "parts": [{"text": prompt}]}],
            "generationConfig": {"temperature": 0, "maxOutputTokens": 8192, "responseMimeType": "application/json", "responseSchema": schema},
        })
        encoded = "".join(str(part.get("text", "")) for part in response.get("candidates", [{}])[0].get("content", {}).get("parts", []))
        if not encoded:
            raise RuntimeError("Vertex induction returned no structured result")
        result = json.loads(encoded)
        raw_ir = dict(result["ir"])
        allowed_gates = {item.value for item in PrincipalGate}
        rejected_gates: list[str] = []

        def normalized_gates(values: Any) -> list[str]:
            normalized = []
            for value in values if isinstance(values, list) else []:
                gate = str(value).strip().lower()
                if gate in allowed_gates:
                    normalized.append(gate)
                elif gate:
                    rejected_gates.append(gate)
            return normalized

        raw_ir["principal_gates"] = normalized_gates(raw_ir.get("principal_gates"))
        for transition in raw_ir.get("transitions", []):
            effect = transition.get("effect") if isinstance(transition, Mapping) else None
            if isinstance(effect, Mapping):
                effect["principal_gates"] = normalized_gates(effect.get("principal_gates"))
                effect["possible_principal_gates"] = normalized_gates(effect.get("possible_principal_gates"))
        raw_ir["unknowns"] = list(dict.fromkeys([
            *[str(value) for value in raw_ir.get("unknowns", [])],
            *[f"unrecognized principal gate proposal: {gate}" for gate in rejected_gates],
        ]))
        ir = ir_from_dict(raw_ir)
        if ir.provider.lower() not in {observed_provider, observed_provider.split(".", 1)[0]}:
            raise ValueError("Induced provider does not match the observed final URL")
        if urlparse(ir.source_url).hostname != urlparse(observation.final_url).hostname:
            raise ValueError("Induced source URL is outside the observed provider")
        evidence_count = len(observation.evidence)
        if any(index < 0 or index >= evidence_count for transition in ir.transitions for index in transition.evidence_indices):
            raise ValueError("Induced transition references unavailable evidence")
        layers = result.get("pack_layers") or {}
        self.last_pack_layers = _retain_evidenced_layers(layers, _snapshot_selectors(snapshot_envelopes))
        return ir
