#!/usr/bin/env python3
"""Crash-resilient prototype for the new-site capability adapter experiment."""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import hashlib
import json
import re
import sqlite3
from pathlib import Path
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parents[1]
EXP = ROOT / "research" / "adapter-induction"
MANIFESTS = EXP / "manifests"
GOLD_MANIFEST = MANIFESTS / "gold.tsv"
UNSEEN_MANIFEST = MANIFESTS / "unseen.tsv"
OLD_MANIFEST = ROOT / "research" / "execution-atlas" / "targets.tsv"
GOLD_FILE = EXP / "gold" / "capabilities.json"
OBSERVATIONS = EXP / "observations"
GENERATED = EXP / "generated"
REVIEWS = EXP / "reviews"
DB = EXP / "experiment.sqlite"
EVENTS = EXP / "events.jsonl"
COMPILER_VERSION = "0.1-frozen"


BASE_PATTERNS: list[tuple[str, tuple[str, ...]]] = [
    ("application_case", ("visa", "esta", "global entry", "trusted traveler", "authorization application", "government", "driver or vehicle service", "vaccination appointment")),
    ("auction_offer", ("auction", "bid", "sotheby", "stockx")),
    ("digital_license", ("digital game", "game license", "xbox", "epic games")),
    ("subscription_trial", ("subscription", "trial", "creator membership", "subscribe", "credits")),
    ("travel_itinerary", ("flight", "multimodal transport", "hostel stay")),
    ("rental_usage_service", ("rent a car", "peer-listed car", "rental")),
    ("social_commitment", ("rsvp", "parkrun", "participate in recurring free runs", "save trail activity")),
    ("counterparty_request", ("request and book", "apply for a house", "apply for a pet", "volunteer opportunity", "tasker", "freelance service", "pet-care provider")),
    ("contract_membership", ("insurance policy", "workspace", "join and apply", "ski pass")),
    ("physical_order", ("order food", "order groceries", "marketplace item", "collectible record", "authenticated sneakers", "buy an authenticated collectible")),
    ("instant_reservation", ("reserve", "book a local", "book a timed", "book a clinic", "book a doctor", "book a vaccination", "buy or register for a ticket", "buy a ticket", "resale event ticket", "guided tour", "local activity")),
]

CUSTOM_EFFECT_PATTERNS: list[tuple[str, tuple[str, ...]]] = [
    ("conditional_funding_pledge", ("pledge", "conditionally funded", "kickstarter")),
    ("gratuitous_value_transfer", ("donation", "donate", "gofundme")),
    ("post_inspection_asset_exchange", ("trade in", "trade-in", "recycling")),
    ("risk_underwriting_policy", ("insurance policy", "insurance quote", "underwriting")),
    ("unpaid_placement_application", ("volunteer opportunity", "volunteermatch")),
]

FIELD_RULES: list[tuple[tuple[str, ...], str, str, str]] = [
    (("email", "e-mail"), "contact.email", "personal", "email"),
    (("phone", "mobile", "telephone"), "contact.phone", "personal", "sms"),
    (("full name", "your name", "guest name", "legal name"), "identity.legal_name", "personal", "none"),
    (("first name",), "identity.first_name", "personal", "none"),
    (("last name", "surname"), "identity.last_name", "personal", "none"),
    (("date of birth", "birth date", "dob"), "identity.birth_date", "sensitive", "document"),
    (("passport",), "identity.passport", "highly_sensitive", "document"),
    (("driver license", "driving licence", "license number"), "identity.driver_license", "highly_sensitive", "document"),
    (("address", "postcode", "zip code", "postal code"), "address.primary", "personal", "none"),
    (("billing address",), "address.billing", "personal", "payment"),
    (("shipping address", "delivery address"), "address.delivery", "personal", "none"),
    (("date",), "intent.date", "public", "none"),
    (("time",), "intent.time", "public", "none"),
    (("guest", "party size", "people", "participants"), "intent.party_count", "public", "none"),
    (("location", "destination", "city"), "intent.location", "public", "none"),
    (("card", "payment method", "cvv"), "payment.instrument", "highly_sensitive", "payment"),
    (("medical", "symptom", "insurance plan", "patient"), "health.patient_context", "highly_sensitive", "clinical"),
    (("company", "business name"), "business.legal_identity", "sensitive", "document"),
    (("pet",), "service.pet_profile", "personal", "none"),
]

PRINCIPAL_RULES: list[tuple[tuple[str, ...], str]] = [
    (("captcha", "recaptcha"), "captcha"),
    (("email otp", "email code"), "email_otp"),
    (("sms", "text code", "mobile verification", "phone verification"), "sms_otp"),
    (("whatsapp",), "whatsapp_otp"),
    (("passkey",), "passkey"),
    (("device approval", "trusted device"), "device_approval"),
    (("3-d secure", "3d secure", "3ds"), "3ds"),
    (("bank app",), "bank_app"),
    (("cvv", "security code"), "cvv"),
    (("identity document", "passport", "driver license", "driving licence"), "identity_document"),
    (("kyc", "know your customer"), "kyc"),
    (("selfie", "liveness"), "selfie_liveness"),
    (("fingerprint", "biometric"), "biometric"),
    (("attest", "declare", "certify that", "legal history"), "legal_attestation"),
    (("medical consent", "clinical consent"), "medical_consent"),
    (("signature", "sign application"), "signature"),
    (("interview",), "interview"),
    (("in person", "in-person"), "in_person"),
    (("original document",), "original_document_custody"),
]

EXPOSURE_RULES: list[tuple[tuple[str, ...], str]] = [
    (("price", "cost", "total"), "base_price"),
    (("tax", "vat", "gst"), "tax"),
    (("fee", "service charge", "booking charge"), "fee"),
    (("shipping", "delivery charge"), "shipping"),
    (("tip", "gratuity"), "tip"),
    (("authorization hold", "pre-authorisation", "preauthorization"), "authorization_hold"),
    (("deposit", "security deposit"), "deposit"),
    (("escrow",), "escrow"),
    (("maximum bid", "max bid", "bid up to"), "maximum_bid"),
    (("renew", "recurring", "per month", "per year", "annual membership", "monthly membership"), "recurring_charge"),
    (("future charge", "charged later", "after the trial", "when accepted"), "future_charge"),
    (("credit", "finance", "installment", "instalment", "loan"), "credit"),
    (("insurance", "protection"), "insurance"),
    (("damage", "excess"), "damage"),
    (("overtime", "late return", "late fee"), "overtime"),
    (("per hour", "metered", "usage"), "usage"),
    (("customs", "import duty"), "customs"),
    (("nonrefundable", "non-refundable", "cancellation fee", "refund penalty"), "refund_penalty"),
]


def now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")


def digest(value: object) -> str:
    raw = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return "sha256:" + hashlib.sha256(raw.encode()).hexdigest()


def read_tsv(path: Path) -> list[dict[str, str]]:
    with path.open(encoding="utf-8", newline="") as fh:
        return list(csv.DictReader(fh, delimiter="\t"))


def normalize_domain(url: str) -> str:
    host = urlsplit(url).netloc.lower().split(":")[0]
    return host[4:] if host.startswith("www.") else host


def journal(event: str, payload: dict) -> None:
    EXP.mkdir(parents=True, exist_ok=True)
    with EVENTS.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps({"at": now(), "event": event, **payload}, ensure_ascii=False) + "\n")


def connect() -> sqlite3.Connection:
    EXP.mkdir(parents=True, exist_ok=True)
    for path in (EXP / "gold", OBSERVATIONS, GENERATED, REVIEWS):
        path.mkdir(parents=True, exist_ok=True)
    cx = sqlite3.connect(DB)
    cx.row_factory = sqlite3.Row
    cx.execute("PRAGMA journal_mode=WAL")
    cx.execute("PRAGMA foreign_keys=ON")
    cx.executescript(
        """
        CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS targets(
          id TEXT PRIMARY KEY,
          sample_index INTEGER NOT NULL UNIQUE,
          name TEXT NOT NULL,
          canonical_url TEXT NOT NULL UNIQUE,
          domain TEXT NOT NULL UNIQUE,
          intent TEXT NOT NULL,
          category TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'queued',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS gold_capabilities(
          id TEXT PRIMARY KEY,
          source_record TEXT NOT NULL,
          capability TEXT NOT NULL,
          graph_json TEXT NOT NULL,
          graph_hash TEXT NOT NULL,
          imported_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS observations(
          target_id TEXT PRIMARY KEY,
          observation_json TEXT NOT NULL,
          observation_hash TEXT NOT NULL,
          observed_at TEXT NOT NULL,
          FOREIGN KEY(target_id) REFERENCES targets(id)
        );
        CREATE TABLE IF NOT EXISTS compilations(
          target_id TEXT PRIMARY KEY,
          compiler_version TEXT NOT NULL,
          input_hash TEXT NOT NULL,
          ir_json TEXT NOT NULL,
          adapter_json TEXT NOT NULL,
          output_hash TEXT NOT NULL,
          compiled_at TEXT NOT NULL,
          FOREIGN KEY(target_id) REFERENCES targets(id)
        );
        CREATE TABLE IF NOT EXISTS reviews(
          target_id TEXT PRIMARY KEY,
          review_json TEXT NOT NULL,
          review_hash TEXT NOT NULL,
          reviewed_at TEXT NOT NULL,
          FOREIGN KEY(target_id) REFERENCES targets(id)
        );
        CREATE TABLE IF NOT EXISTS checkpoints(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          created_at TEXT NOT NULL,
          stage TEXT NOT NULL,
          target_id TEXT,
          summary_json TEXT NOT NULL
        );
        """
    )
    cx.execute("INSERT OR REPLACE INTO meta(key,value) VALUES('compiler_version',?)", (COMPILER_VERSION,))
    cx.commit()
    return cx


def validate_manifest() -> None:
    gold = read_tsv(GOLD_MANIFEST)
    unseen = read_tsv(UNSEEN_MANIFEST)
    old = read_tsv(OLD_MANIFEST)
    if len(gold) != 25:
        raise SystemExit(f"gold manifest must contain 25 capabilities; found {len(gold)}")
    if len(unseen) != 50:
        raise SystemExit(f"unseen manifest must contain 50 targets; found {len(unseen)}")
    if [int(x["index"]) for x in unseen] != list(range(1, 51)):
        raise SystemExit("unseen indexes must be exactly 1..50")
    ids = [x["id"] for x in unseen]
    domains = [normalize_domain(x["url"]) for x in unseen]
    if len(set(ids)) != 50 or len(set(domains)) != 50:
        raise SystemExit("unseen ids and domains must be unique")
    old_domains = {normalize_domain(x["url"]) for x in old}
    overlap = old_domains.intersection(domains)
    if overlap:
        raise SystemExit(f"unseen domain overlaps prior atlas: {sorted(overlap)}")
    missing_gold = [x["source_record"] for x in gold if not (ROOT / "research" / x["source_record"]).exists()]
    if missing_gold:
        raise SystemExit(f"missing gold source records: {missing_gold}")


def init() -> None:
    validate_manifest()
    cx = connect()
    stamp = now()
    for row in read_tsv(UNSEEN_MANIFEST):
        cx.execute(
            """
            INSERT INTO targets(id,sample_index,name,canonical_url,domain,intent,category,state,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,'queued',?,?)
            ON CONFLICT(id) DO UPDATE SET
              sample_index=excluded.sample_index,name=excluded.name,
              canonical_url=excluded.canonical_url,domain=excluded.domain,
              intent=excluded.intent,category=excluded.category,updated_at=excluded.updated_at
            """,
            (row["id"], int(row["index"]), row["name"], row["url"], normalize_domain(row["url"]), row["intent"], row["category"], stamp, stamp),
        )
    cx.commit()
    journal("initialized", {"gold": 25, "unseen": 50, "compiler_version": COMPILER_VERSION})
    print(json.dumps({"gold": 25, "unseen": 50, "compiler_version": COMPILER_VERSION}))


def validate_observation(data: dict) -> None:
    required = ["observation_version", "target_id", "observed_at", "requested_url", "final_url", "page_title", "access_status", "depth", "intent", "region", "visible_text", "visible_controls", "visible_fields", "facts", "unknowns", "evidence", "notes"]
    missing = [x for x in required if x not in data]
    if missing:
        raise SystemExit(f"observation missing: {missing}")
    if data["observation_version"] != "1.0":
        raise SystemExit("unsupported observation version")
    if not data["evidence"]:
        raise SystemExit("observation requires at least one evidence item")
    for fact in data["facts"]:
        if fact["evidence_index"] >= len(data["evidence"]):
            raise SystemExit("fact evidence_index out of range")


def ingest_observation(path: Path) -> None:
    data = json.loads(path.read_text(encoding="utf-8"))
    validate_observation(data)
    cx = connect()
    target = cx.execute("SELECT * FROM targets WHERE id=?", (data["target_id"],)).fetchone()
    if target is None:
        raise SystemExit(f"unknown target: {data['target_id']}")
    if data["intent"] != target["intent"]:
        raise SystemExit("observation intent differs from frozen target intent")
    encoded = json.dumps(data, ensure_ascii=False, sort_keys=True)
    stamp = data["observed_at"]
    cx.execute(
        "INSERT OR REPLACE INTO observations(target_id,observation_json,observation_hash,observed_at) VALUES(?,?,?,?)",
        (data["target_id"], encoded, digest(data), stamp),
    )
    cx.execute("UPDATE targets SET state='observed',updated_at=? WHERE id=?", (stamp, data["target_id"]))
    observed = cx.execute("SELECT count(*) FROM observations").fetchone()[0]
    cx.execute("INSERT INTO checkpoints(created_at,stage,target_id,summary_json) VALUES(?,?,?,?)", (now(), "observed", data["target_id"], json.dumps({"observed": observed, "remaining": 50-observed})))
    cx.commit()
    journal("observation_ingested", {"target_id": data["target_id"], "observed": observed, "remaining": 50-observed})
    print(json.dumps({"target_id": data["target_id"], "observed": observed, "remaining": 50-observed}))


def import_gold() -> None:
    graphs = json.loads(GOLD_FILE.read_text(encoding="utf-8"))
    manifest = {row["id"]: row for row in read_tsv(GOLD_MANIFEST)}
    if len(graphs) != 25 or {x["gold_id"] for x in graphs} != set(manifest):
        raise SystemExit("gold graph set must match 25-row manifest exactly")
    cx = connect()
    stamp = now()
    for graph in graphs:
        row = manifest[graph["gold_id"]]
        encoded = json.dumps(graph, ensure_ascii=False, sort_keys=True)
        cx.execute(
            "INSERT OR REPLACE INTO gold_capabilities(id,source_record,capability,graph_json,graph_hash,imported_at) VALUES(?,?,?,?,?,?)",
            (graph["gold_id"], row["source_record"], row["capability"], encoded, digest(graph), stamp),
        )
    cx.execute("INSERT INTO checkpoints(created_at,stage,target_id,summary_json) VALUES(?,?,NULL,?)", (stamp, "gold_imported", json.dumps({"gold": 25})))
    cx.commit()
    journal("gold_imported", {"gold": 25})
    print(json.dumps({"gold": 25}))


def corpus_text(observation: dict) -> str:
    controls = [x.get("label", "") for x in observation["visible_controls"]]
    facts = [x.get("claim", "") for x in observation["facts"]]
    return "\n".join([observation["intent"], observation["page_title"], *observation["visible_text"], *controls, *observation["visible_fields"], *facts, *observation["unknowns"], observation["notes"]]).lower()


def classify_base(text: str) -> str:
    for base, patterns in BASE_PATTERNS:
        if any(pattern in text for pattern in patterns):
            return base
    return "custom"


def detect_custom_effects(text: str) -> list[str]:
    return [effect for effect, patterns in CUSTOM_EFFECT_PATTERNS if any(x in text for x in patterns)]


def detect_principal_gates(text: str, facts: list[dict]) -> list[str]:
    source = text + "\n" + "\n".join(x["claim"].lower() for x in facts if x["kind"] == "principal_gate")
    return sorted({gate for patterns, gate in PRINCIPAL_RULES if any(x in source for x in patterns)})


def infer_requirements(observation: dict, text: str, base: str) -> list[dict]:
    fields = [*observation["visible_fields"]]
    fields.extend(x["claim"] for x in observation["facts"] if x["kind"] in {"account", "authentication", "eligibility", "principal_gate"})
    field_texts = [x.lower() for x in fields]
    result: dict[str, dict] = {}
    for raw in field_texts:
        for patterns, claim, sensitivity, verification in FIELD_RULES:
            if any(pattern in raw for pattern in patterns):
                source = "payment_broker" if claim == "payment.instrument" else "profile_vault"
                if verification in {"document", "legal_attestation"}:
                    source = "document_vault"
                result[claim] = {"claim": claim, "required": True, "sensitivity": sensitivity, "verification": verification, "source": source}
    if any(x in text for x in ("sign in", "login", "log in", "account required", "create account", "register")):
        result["credential.account"] = {"claim": "credential.account", "required": True, "sensitivity": "sensitive", "verification": "account", "source": "credential_broker"}
    defaults: dict[str, list[tuple[str, str, str, str]]] = {
        "instant_reservation": [("intent.date", "public", "none", "intent"), ("intent.time", "public", "none", "intent")],
        "counterparty_request": [("identity.legal_name", "personal", "none", "profile_vault"), ("contact.email", "personal", "email", "profile_vault")],
        "physical_order": [("address.delivery", "personal", "none", "profile_vault")],
        "travel_itinerary": [("identity.traveler", "highly_sensitive", "document", "profile_vault")],
        "auction_offer": [("payment.instrument", "highly_sensitive", "payment", "payment_broker")],
        "subscription_trial": [("payment.instrument", "highly_sensitive", "payment", "payment_broker")],
        "digital_license": [("credential.account", "sensitive", "account", "credential_broker")],
        "application_case": [("identity.legal_name", "personal", "none", "profile_vault")],
        "rental_usage_service": [("identity.legal_name", "personal", "none", "profile_vault")],
        "contract_membership": [("identity.legal_name", "personal", "none", "profile_vault")],
        "social_commitment": [("credential.account", "sensitive", "account", "credential_broker")],
    }
    for claim, sensitivity, verification, source in defaults.get(base, []):
        result.setdefault(claim, {"claim": claim, "required": True, "sensitivity": sensitivity, "verification": verification, "source": source})
    return sorted(result.values(), key=lambda x: x["claim"])


def infer_allocation(text: str, base: str) -> dict:
    if any(x in text for x in ("lottery", "drawing", "ballot")):
        mode = "lottery"
    elif any(x in text for x in ("queue", "waiting room")):
        mode = "queue"
    elif base == "auction_offer":
        mode = "auction"
    elif base == "counterparty_request":
        mode = "counterparty"
    elif any(x in text for x in ("limited", "availability", "sold out", "slot", "seat", "capacity", "reservation", "book")):
        mode = "finite"
    elif base in {"subscription_trial", "digital_license", "application_case", "contract_membership"}:
        mode = "eligibility"
    elif base == "physical_order":
        mode = "finite"
    else:
        mode = "unknown"
    if any(x in text for x in ("hold timer", "held for", "reserved for", "temporary hold")):
        hold = "explicit"
    elif any(x in text for x in ("may hold", "possible hold", "cart", "select seats")):
        hold = "possible"
    elif mode in {"eligibility", "auction"}:
        hold = "not_applicable"
    else:
        hold = "unknown"
    return {"mode": mode, "hold": hold, "hold_ttl_seconds": None}


def infer_financial(text: str, base: str, facts: list[dict]) -> dict:
    exposures = sorted({kind for patterns, kind in EXPOSURE_RULES if any(x in text for x in patterns)})
    has_payment_fact = any(x["kind"] in {"payment", "price", "liability"} for x in facts)
    if any(x in text for x in ("when host accepts", "when accepted", "upon acceptance")):
        timing = "on_counterparty_acceptance"
    elif any(x in text for x in ("pay at property", "pay later", "invoice later", "charged later")):
        timing = "deferred"
    elif base == "subscription_trial" or "recurring" in text or "renews" in text:
        timing = "recurring"
    elif base == "rental_usage_service" and any(x in text for x in ("per hour", "usage", "late return")):
        timing = "metered"
    elif any(x in text for x in ("buy", "pay", "price", "checkout", "order", "pledge", "donation", "ticket")) or has_payment_fact:
        timing = "upfront"
    else:
        timing = "unknown"
    currency_match = re.search(r"\b(?:usd|eur|gbp|inr|aed|jpy|cad|aud)\b", text, re.I)
    return {
        "payment_timing": timing,
        "exposures": exposures or (["unknown"] if timing != "none" else []),
        "price_drift_possible": any(x in text for x in ("may change", "fees", "tax", "shipping", "dynamic", "estimate")),
        "currency": currency_match.group(0).upper() if currency_match else None,
    }


def infer_commitment(text: str, base: str, custom: list[str], facts: list[dict]) -> dict:
    commitment_facts = " ".join(x["claim"].lower() for x in facts if x["kind"] in {"commitment", "terms", "liability"})
    source = text + " " + commitment_facts
    if custom and "conditional_funding_pledge" in custom:
        event, timing, offline = "project funding condition is satisfied", "conditional", True
    elif base == "counterparty_request" or any(x in source for x in ("host accepts", "provider accepts", "request accepted", "approval")):
        event, timing, offline = "counterparty acceptance", "delayed", True
    elif base == "auction_offer":
        event, timing, offline = "bid or offer becomes winning/binding", "conditional", True
    elif base == "subscription_trial":
        event, timing, offline = "trial or subscription activation and scheduled renewal", "recurring", True
    elif base == "application_case":
        event, timing, offline = "application submission", "immediate", False
    elif any(x in source for x in ("place order", "confirm booking", "reserve", "submit", "buy now", "purchase")):
        event, timing, offline = "provider confirmation after submit", "immediate", False
    else:
        event, timing, offline = "unknown", "unknown", None
    if any(x in source for x in ("free cancellation", "cancel for free")):
        cancellation = "free"
    elif any(x in source for x in ("nonrefundable", "non-refundable", "cannot be cancelled", "no refund")):
        cancellation = "nonrefundable"
    elif any(x in source for x in ("cancel", "refund", "return")):
        cancellation = "conditional"
    else:
        cancellation = "unknown"
    return {"binding_event": event, "timing": timing, "can_bind_offline": offline, "cancellation": cancellation, "terms_instance_specific": any(x in source for x in ("seller", "host", "venue", "provider-specific", "listing"))}


def lifecycle_graph(base: str, commitment: dict) -> tuple[list[dict], list[dict]]:
    def state(sid: str, kind: str, terminal: bool = False) -> dict:
        return {"id": sid, "kind": kind, "terminal": terminal}
    def edge(eid: str, src: str, dst: str, op: str, actor: str, side: bool, binding: str, rev: str, presence: str = "none") -> dict:
        return {"id": eid, "from": src, "to": dst, "operation": op, "actor": actor, "side_effect": side, "binding": binding, "reversibility": rev, "user_presence": presence, "conditions": [], "evidence": []}
    observed, preflight, approval, success = state("observed", "observed"), state("preflight", "preflight_required"), state("approval", "approval_required"), state("success", "succeeded")
    states = [observed, preflight]
    edges = [edge("discover", "observed", "preflight", "discover_and_qualify", "agent", False, "none", "reversible")]
    if base == "observe_notify":
        states.append(state("completed", "completed", True))
        edges.append(edge("notify", "preflight", "completed", "notify", "agent", False, "none", "reversible"))
    elif base == "counterparty_request":
        states += [approval, state("pending", "pending_external"), success]
        edges += [edge("authorize", "preflight", "approval", "request_authorization", "user", False, "none", "reversible"), edge("request", "approval", "pending", "submit_request", "agent", True, "possible", "conditional", "may_step_up"), edge("accept", "pending", "success", "counterparty_accept", "counterparty", True, "delayed", "conditional")]
    elif base == "auction_offer":
        states += [approval, state("pending", "scheduled_liability"), success]
        edges += [edge("authorize_bid", "preflight", "approval", "authorize_future_spend", "user", False, "none", "reversible"), edge("place_bid", "approval", "pending", "place_bid_or_offer", "agent", True, "conditional", "irreversible", "may_step_up"), edge("auction_result", "pending", "success", "auction_closes", "provider", True, "delayed", "conditional")]
    elif base == "subscription_trial":
        states += [approval, state("scheduled", "scheduled_liability"), success]
        edges += [edge("authorize_subscription", "preflight", "approval", "authorize_recurring_charge", "user", False, "none", "reversible"), edge("activate", "approval", "scheduled", "activate_trial_or_subscription", "agent", True, "immediate", "conditional", "may_step_up"), edge("verify_entitlement", "scheduled", "success", "verify_entitlement_and_schedule", "provider", False, "none", "conditional")]
    elif base == "application_case":
        states += [approval, state("pending", "pending_external"), success]
        edges += [edge("attest", "preflight", "approval", "review_and_attest", "user", False, "none", "reversible", "principal_only"), edge("submit", "approval", "pending", "submit_application", "agent", True, "immediate", "conditional", "principal_only"), edge("decision", "pending", "success", "provider_decision", "government", True, "delayed", "irreversible")]
    elif base in {"physical_order", "travel_itinerary", "instant_reservation", "rental_usage_service", "digital_license", "contract_membership", "social_commitment", "account_bootstrap", "custom"}:
        states += [state("quoted", "quoted"), approval, success]
        op = {"physical_order": "place_order", "travel_itinerary": "issue_ticket", "instant_reservation": "confirm_reservation", "rental_usage_service": "confirm_rental", "digital_license": "purchase_license", "contract_membership": "enter_contract_or_membership", "social_commitment": "publish_or_rsvp", "account_bootstrap": "create_account", "custom": "execute_custom_effect"}[base]
        binding = "unknown" if commitment["timing"] == "unknown" else ("conditional" if commitment["timing"] in {"conditional", "contingent", "mixed"} else "immediate")
        edges += [edge("quote", "preflight", "quoted", "obtain_fresh_quote", "agent", False, "none", "reversible"), edge("authorize", "quoted", "approval", "authorize_exact_effect", "user", False, "none", "reversible"), edge("commit", "approval", "success", op, "agent", True, binding, "unknown" if binding == "unknown" else "conditional", "may_step_up")]
        if base == "rental_usage_service":
            states += [state("servicing", "servicing"), state("completed", "completed", True)]
            edges += [edge("begin_service", "success", "servicing", "begin_usage", "provider", True, "conditional", "conditional"), edge("close_service", "servicing", "completed", "return_and_reconcile", "user", True, "conditional", "conditional", "may_step_up")]
    else:
        states += [approval, state("unknown", "unknown", True)]
        edges += [edge("authorize", "preflight", "approval", "authorize_exact_effect", "user", False, "none", "reversible"), edge("unknown_effect", "approval", "unknown", "unknown_effect", "agent", True, "unknown", "unknown", "required")]
    return states, edges


def infer_fulfillment(text: str, base: str) -> str:
    if base == "digital_license" or "digital entitlement" in text:
        return "digital_entitlement"
    if any(x in text for x in ("shipping", "delivery", "groceries", "marketplace item", "sneakers", "record")):
        return "shipment"
    if any(x in text for x in ("pickup", "collect")):
        return "pickup"
    if base == "travel_itinerary":
        return "transport" if "hostel" not in text else "accommodation"
    if any(x in text for x in ("hotel", "hostel", "house sit", "stay")):
        return "accommodation"
    if any(x in text for x in ("appointment", "clinic", "doctor", "vaccination")):
        return "appointment"
    if base == "application_case":
        return "government_issuance"
    if base in {"counterparty_request", "rental_usage_service", "contract_membership"}:
        return "counterparty_service"
    if any(x in text for x in ("ticket", "event", "class", "tour", "experience", "run")):
        return "attendance"
    return "unknown"


def infer_servicing(text: str, facts: list[dict], base: str) -> dict:
    operations = set()
    mapping = {
        "cancel": "cancel", "refund": "refund", "return": "return", "reschedule": "reschedule",
        "renew": "renew", "track": "track", "message": "message", "dispute": "dispute",
        "claim": "claim", "replace": "replace", "delivery": "track_delivery", "check-in": "check_in",
    }
    source = text + " " + " ".join(x["claim"].lower() for x in facts if x["kind"] == "servicing")
    for token, operation in mapping.items():
        if token in source:
            operations.add(operation)
    if operations:
        status = "partial"
    elif base == "observe_notify":
        status = "not_applicable"
    else:
        status = "unsupported_by_surface"
    return {"status": status, "operations": sorted(operations), "ongoing_obligations": []}


def compile_ir(target: sqlite3.Row, observation: dict) -> dict:
    text = corpus_text(observation)
    base = classify_base(text)
    custom = detect_custom_effects(text)
    facts = observation["facts"]
    requirements = infer_requirements(observation, text, base)
    allocation = infer_allocation(text, base)
    commitment = infer_commitment(text, base, custom, facts)
    financial = infer_financial(text, base, facts)
    principal = detect_principal_gates(text, facts)
    states, transitions = lifecycle_graph(base, commitment)
    proof_facts = [x["claim"] for x in facts if x["kind"] == "proof"]
    servicing = infer_servicing(text, facts, base)
    composed = []
    if base == "subscription_trial" and any(x in text for x in ("book", "credits", "membership")):
        composed.append("entitlement_or_booking_overlay")
    if base == "counterparty_request" and financial["payment_timing"] != "unknown":
        composed.append("payment_on_request_or_acceptance")
    if allocation["mode"] not in {"unknown", "not_applicable", "eligibility"}:
        composed.append(f"allocation:{allocation['mode']}")
    if custom:
        mapping = "custom_effect"
    elif composed:
        mapping = "known_composition"
    elif base == "custom":
        mapping = "unclassifiable"
    else:
        mapping = "exact_archetype"
    has_commitment = any(x["kind"] == "commitment" for x in facts)
    has_financial = any(x["kind"] in {"payment", "price", "liability"} for x in facts)
    has_proof = bool(proof_facts)
    access_factor = 0.45 if observation["access_status"] in {"blocked", "error"} else 0.7 if observation["access_status"] in {"account_gate", "app_gate", "partial"} else 1.0
    depth_factor = {"entry": 0.45, "surface": 0.65, "flow": 0.8, "safe_boundary": 1.0, "documented": 0.85}[observation["depth"]]
    confidence = {
        "intent": round((0.45 if base == "custom" else 0.9) * access_factor, 2),
        "boundary": round((0.8 if has_commitment else 0.35) * depth_factor * access_factor, 2),
        "financial": round((0.8 if has_financial else 0.3) * depth_factor * access_factor, 2),
        "proof": round((0.75 if has_proof else 0.2) * depth_factor * access_factor, 2),
        "overall": 0,
    }
    confidence["overall"] = round(sum(confidence.values()) / 4, 2)
    generated_unknowns = list(observation["unknowns"])
    if not has_commitment:
        generated_unknowns.append("binding event not established by observation")
    if financial["payment_timing"] == "unknown":
        generated_unknowns.append("payment timing not established")
    if not has_proof:
        generated_unknowns.append("provider proof and reconciliation not observed")
    if servicing["status"] == "unsupported_by_surface":
        generated_unknowns.append("post-commit servicing not observed")
    parties = [{"role": "principal", "kind": "user", "binding_authority": True}, {"role": "provider_platform", "kind": "provider", "binding_authority": True}]
    if base == "counterparty_request":
        parties.append({"role": "service_counterparty", "kind": "counterparty", "binding_authority": True})
    if base == "application_case":
        parties.append({"role": "decision_authority", "kind": "government", "binding_authority": True})
    if any(x in text for x in ("seller", "marketplace")):
        parties.append({"role": "seller", "kind": "seller", "binding_authority": True})
    return {
        "ir_version": "1.0",
        "capability": {"id": f"{target['id']}.{base}.web.v1", "provider": target["name"], "operation": base, "region": observation["region"], "channel": "app" if observation["access_status"] == "app_gate" else "web", "source_url": observation["final_url"], "observed_at": observation["observed_at"]},
        "intent": {"user_goal": target["intent"], "grounding": "unknown" if base == "custom" else "correct", "subject_constraints": []},
        "parties": parties,
        "subject": {"type": target["category"], "description": target["intent"], "identity_bound": bool(requirements), "scarce": allocation["mode"] in {"finite", "queue", "lottery", "auction", "capacity"}, "region_bound": observation["region"] != "global", "fulfillment": infer_fulfillment(text, base)},
        "lifecycle": {"base": base, "composed_with": sorted(set(composed)), "states": states, "transitions": transitions},
        "requirements": requirements,
        "allocation": allocation,
        "commitment": commitment,
        "financial": financial,
        "principal_gates": principal,
        "proof": {"status": "partial" if has_proof else "unsupported_by_surface", "artifacts": proof_facts, "reconciliation": "provider_lookup" if has_proof else "unknown"},
        "servicing": servicing,
        "novelty": {"mapping": mapping, "new_primitives": custom, "custom_effects": custom},
        "unknowns": sorted(set(generated_unknowns)),
        "confidence": confidence,
        "extensions": {},
    }


def canonical_claim(raw: str) -> tuple[str, bool]:
    lower = raw.lower()
    for patterns, claim, sensitivity, _verification in FIELD_RULES:
        if any(x in lower for x in patterns):
            return claim, sensitivity in {"sensitive", "highly_sensitive"}
    slug = re.sub(r"[^a-z0-9]+", "_", lower).strip("_") or "unknown"
    return f"provider.{slug}", False


def compile_adapter(target: sqlite3.Row, observation: dict, ir: dict) -> dict:
    origin = urlsplit(observation["final_url"])
    allowed_origin = f"{origin.scheme}://{origin.netloc}" if origin.scheme and origin.netloc else target["canonical_url"]
    state_recognizers = [{"state": "observed", "signals": [f"title:{observation['page_title']}", f"url:{observation['final_url']}"], "confidence": ir["confidence"]["intent"]}]
    field_mappings = []
    for raw in observation["visible_fields"]:
        claim, sensitive = canonical_claim(raw)
        field_mappings.append({"provider_field": raw, "canonical_claim": claim, "status": "observed", "sensitive": sensitive})
    transition_mappings = []
    effect_words = ("buy", "book", "reserve", "submit", "pay", "bid", "pledge", "donate", "join", "subscribe", "apply", "request", "order", "trade in")
    for idx, control in enumerate(observation["visible_controls"]):
        label = control["label"]
        low = label.lower()
        if control.get("observed_effect") == "possible_external_effect" or any(x in low for x in effect_words):
            execution = "requires_grant"
            effect_class = "possible_external_effect"
        elif any(x in low for x in ("sign in", "log in", "create account", "register")):
            execution = "principal_only"
            effect_class = "identity_or_account"
        elif control.get("observed_effect") in {"navigation", "reversible_configuration", "none"}:
            execution = "reversible" if control.get("observed_effect") == "reversible_configuration" else "read_only"
            effect_class = control.get("observed_effect") or "navigation"
        else:
            execution = "unknown"
            effect_class = "unknown"
        transition_mappings.append({"transition_id": f"control_{idx+1}", "control_signal": label, "effect_class": effect_class, "execution": execution})
    brokers = {"commitment", "reconciliation"}
    for req in ir["requirements"]:
        brokers.add({"profile_vault": "profile", "credential_broker": "credential", "payment_broker": "payment", "document_vault": "document"}.get(req.get("source"), "profile"))
    if ir["principal_gates"]:
        brokers.add("consent")
    if ir["servicing"]["operations"]:
        brokers.add("servicing")
    guards = {"stop_on_unknown_effect", "stop_on_terms_drift", "stop_on_price_drift", "reconcile_before_retry", "provider_permission_required"}
    if any(x in ir["principal_gates"] for x in ("legal_attestation", "medical_consent", "selfie_liveness", "biometric", "signature", "interview", "in_person", "original_document_custody")):
        guards.add("user_presence_required")
    if any(x["execution"] == "requires_grant" for x in transition_mappings):
        guards.add("stop_before_submit")
    if any("account" in x["claim"] for x in ir["requirements"]):
        guards.add("stop_before_account_creation")
    if "payment" in brokers:
        guards.add("stop_before_payment")
    if observation["access_status"] in {"blocked", "error"}:
        level, reason = "unsupported", "Public capability surface was inaccessible in the observed session."
    elif observation["access_status"] in {"account_gate", "app_gate"} or observation["depth"] == "entry":
        level, reason = "observed", "The relevant flow was gated before semantic completeness could be established."
    elif ir["confidence"]["boundary"] < 0.55 or ir["proof"]["status"] == "unsupported_by_surface":
        level, reason = "prepared", "Signed-out observation supports preparation but not safe dispatch or proof."
    else:
        level, reason = "supervised", "The draft requires a first supervised run and provider reconciliation before bounded autonomy."
    return {
        "adapter_version": "1.0",
        "capability_id": ir["capability"]["id"],
        "ir_digest": digest(ir),
        "scope": {"allowed_origins": [allowed_origin], "region": observation["region"], "channel": ir["capability"]["channel"], "entry_urls": [target["canonical_url"], observation["final_url"]]},
        "intent_binding": {"operation": ir["lifecycle"]["base"], "subject_type": target["category"], "required_constraints": [x["claim"] for x in ir["requirements"] if x.get("source") == "intent"]},
        "state_recognizers": state_recognizers,
        "field_mappings": field_mappings,
        "transition_mappings": transition_mappings,
        "guards": sorted(guards),
        "brokers": sorted(brokers),
        "proof": {"signals": ir["proof"]["artifacts"], "reconcile_before_retry": True},
        "servicing": ir["servicing"]["operations"],
        "promotion": {"maximum_level": level, "reason": reason, "tests_required": ["recorded_page_replay", "consequential_control_coverage", "terms_and_price_drift", "ambiguous_submit_reconciliation", "provider_access_review"]},
        "unknowns": ir["unknowns"],
        "extensions": {},
    }


def compile_target(target_id: str) -> None:
    cx = connect()
    target = cx.execute("SELECT * FROM targets WHERE id=?", (target_id,)).fetchone()
    row = cx.execute("SELECT * FROM observations WHERE target_id=?", (target_id,)).fetchone()
    if target is None or row is None:
        raise SystemExit(f"target or observation missing: {target_id}")
    observation = json.loads(row["observation_json"])
    ir = compile_ir(target, observation)
    adapter = compile_adapter(target, observation, ir)
    package = {"target_id": target_id, "compiler_version": COMPILER_VERSION, "input_observation_hash": row["observation_hash"], "ir": ir, "adapter": adapter}
    output_hash = digest(package)
    path = GENERATED / f"{target_id}.json"
    path.write_text(json.dumps(package, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    stamp = now()
    cx.execute(
        "INSERT OR REPLACE INTO compilations(target_id,compiler_version,input_hash,ir_json,adapter_json,output_hash,compiled_at) VALUES(?,?,?,?,?,?,?)",
        (target_id, COMPILER_VERSION, row["observation_hash"], json.dumps(ir, ensure_ascii=False, sort_keys=True), json.dumps(adapter, ensure_ascii=False, sort_keys=True), output_hash, stamp),
    )
    cx.execute("UPDATE targets SET state='compiled',updated_at=? WHERE id=?", (stamp, target_id))
    compiled = cx.execute("SELECT count(*) FROM compilations").fetchone()[0]
    cx.execute("INSERT INTO checkpoints(created_at,stage,target_id,summary_json) VALUES(?,?,?,?)", (stamp, "compiled", target_id, json.dumps({"compiled": compiled, "remaining": 50-compiled})))
    cx.commit()
    journal("target_compiled", {"target_id": target_id, "compiled": compiled, "remaining": 50-compiled, "output_hash": output_hash})
    print(json.dumps({"target_id": target_id, "compiled": compiled, "remaining": 50-compiled, "mapping": ir["novelty"]["mapping"]}))


def compile_all() -> None:
    cx = connect()
    ids = [r[0] for r in cx.execute("SELECT target_id FROM observations ORDER BY target_id")]
    for target_id in ids:
        compile_target(target_id)


def ingest_review(path: Path) -> None:
    data = json.loads(path.read_text(encoding="utf-8"))
    required = ["review_version", "target_id", "reviewed_at", "input_observation_hash", "compiled_output_hash", "labels", "material_misses", "supported_corrections", "new_primitives", "review_notes"]
    missing = [x for x in required if x not in data]
    if missing:
        raise SystemExit(f"review missing: {missing}")
    cx = connect()
    comp = cx.execute("SELECT * FROM compilations WHERE target_id=?", (data["target_id"],)).fetchone()
    if comp is None:
        raise SystemExit("compilation missing")
    if data["input_observation_hash"] != comp["input_hash"] or data["compiled_output_hash"] != comp["output_hash"]:
        raise SystemExit("review hashes do not match frozen input/output")
    encoded = json.dumps(data, ensure_ascii=False, sort_keys=True)
    cx.execute("INSERT OR REPLACE INTO reviews(target_id,review_json,review_hash,reviewed_at) VALUES(?,?,?,?)", (data["target_id"], encoded, digest(data), data["reviewed_at"]))
    cx.execute("UPDATE targets SET state='reviewed',updated_at=? WHERE id=?", (data["reviewed_at"], data["target_id"]))
    reviewed = cx.execute("SELECT count(*) FROM reviews").fetchone()[0]
    cx.execute("INSERT INTO checkpoints(created_at,stage,target_id,summary_json) VALUES(?,?,?,?)", (now(), "reviewed", data["target_id"], json.dumps({"reviewed": reviewed, "remaining": 50-reviewed})))
    cx.commit()
    journal("review_ingested", {"target_id": data["target_id"], "reviewed": reviewed, "remaining": 50-reviewed})
    print(json.dumps({"target_id": data["target_id"], "reviewed": reviewed, "remaining": 50-reviewed}))


def status() -> None:
    cx = connect()
    counts = {r["state"]: r["n"] for r in cx.execute("SELECT state,count(*) n FROM targets GROUP BY state ORDER BY state")}
    print(json.dumps({
        "targets": cx.execute("SELECT count(*) FROM targets").fetchone()[0],
        "gold": cx.execute("SELECT count(*) FROM gold_capabilities").fetchone()[0],
        "observations": cx.execute("SELECT count(*) FROM observations").fetchone()[0],
        "compilations": cx.execute("SELECT count(*) FROM compilations").fetchone()[0],
        "reviews": cx.execute("SELECT count(*) FROM reviews").fetchone()[0],
        "states": counts,
        "compiler_version": COMPILER_VERSION,
    }, indent=2))


def audit() -> None:
    validate_manifest()
    cx = connect()
    errors = []
    if cx.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
        errors.append("sqlite integrity check failed")
    for row in cx.execute("SELECT * FROM observations"):
        data = json.loads(row["observation_json"])
        if digest(data) != row["observation_hash"]:
            errors.append(f"observation hash mismatch: {row['target_id']}")
    for row in cx.execute("SELECT * FROM compilations"):
        if row["compiler_version"] != COMPILER_VERSION:
            errors.append(f"compiler version drift: {row['target_id']}")
        if cx.execute("SELECT observation_hash FROM observations WHERE target_id=?", (row["target_id"],)).fetchone()[0] != row["input_hash"]:
            errors.append(f"compilation input drift: {row['target_id']}")
        path = GENERATED / f"{row['target_id']}.json"
        if not path.exists():
            errors.append(f"missing generated file: {row['target_id']}")
    print(json.dumps({"integrity": "ok" if not errors else "failed", "errors": errors, "targets": cx.execute("SELECT count(*) FROM targets").fetchone()[0], "gold": cx.execute("SELECT count(*) FROM gold_capabilities").fetchone()[0], "observations": cx.execute("SELECT count(*) FROM observations").fetchone()[0], "compilations": cx.execute("SELECT count(*) FROM compilations").fetchone()[0], "reviews": cx.execute("SELECT count(*) FROM reviews").fetchone()[0]}, indent=2))
    if errors:
        raise SystemExit(1)


def main() -> None:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("init")
    sub.add_parser("import-gold")
    observe = sub.add_parser("ingest-observation")
    observe.add_argument("path", type=Path)
    compile_one = sub.add_parser("compile")
    compile_one.add_argument("target_id")
    sub.add_parser("compile-all")
    review = sub.add_parser("ingest-review")
    review.add_argument("path", type=Path)
    sub.add_parser("status")
    sub.add_parser("audit")
    args = parser.parse_args()
    if args.command == "init":
        init()
    elif args.command == "import-gold":
        import_gold()
    elif args.command == "ingest-observation":
        ingest_observation(args.path)
    elif args.command == "compile":
        compile_target(args.target_id)
    elif args.command == "compile-all":
        compile_all()
    elif args.command == "ingest-review":
        ingest_review(args.path)
    elif args.command == "status":
        status()
    else:
        audit()


if __name__ == "__main__":
    main()
