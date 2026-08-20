#!/usr/bin/env python3
"""Crash-resilient storage and reporting for the Execution Coverage Atlas."""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import hashlib
import json
import sqlite3
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
ATLAS = ROOT / "research" / "execution-atlas"
DB = ATLAS / "atlas.sqlite"
TARGETS = ATLAS / "targets.tsv"
EVENTS = ATLAS / "events.jsonl"
RECORDS = ATLAS / "records"
EXPORTS = ATLAS / "exports"
SCHEMA_VERSION = "0.1"


def now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")


def connect() -> sqlite3.Connection:
    ATLAS.mkdir(parents=True, exist_ok=True)
    RECORDS.mkdir(parents=True, exist_ok=True)
    EXPORTS.mkdir(parents=True, exist_ok=True)
    cx = sqlite3.connect(DB)
    cx.row_factory = sqlite3.Row
    cx.execute("PRAGMA journal_mode=WAL")
    cx.execute("PRAGMA foreign_keys=ON")
    cx.executescript(
        """
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sites (
          id TEXT PRIMARY KEY,
          sample_index INTEGER NOT NULL UNIQUE,
          name TEXT NOT NULL,
          canonical_url TEXT NOT NULL UNIQUE,
          region TEXT NOT NULL,
          category TEXT NOT NULL,
          archetype TEXT NOT NULL,
          priority TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'queued',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS assessments (
          site_id TEXT PRIMARY KEY,
          final_url TEXT,
          page_title TEXT,
          live_status TEXT NOT NULL,
          depth TEXT NOT NULL,
          account_requirement TEXT NOT NULL,
          account_entrypoint TEXT,
          auth_methods_json TEXT NOT NULL,
          verification_methods_json TEXT NOT NULL,
          guest_checkout TEXT NOT NULL,
          payment_methods_json TEXT NOT NULL,
          pricing_behavior TEXT NOT NULL,
          inventory_hold TEXT NOT NULL,
          irreversible_boundary TEXT NOT NULL,
          human_gates_json TEXT NOT NULL,
          automation_signals_json TEXT NOT NULL,
          terms_signals_json TEXT NOT NULL,
          post_purchase_json TEXT NOT NULL,
          underlying_stack_json TEXT NOT NULL,
          autonomy_ceiling TEXT NOT NULL,
          preflight_opportunities_json TEXT NOT NULL,
          required_brokers_json TEXT NOT NULL,
          observed_facts_json TEXT NOT NULL,
          inferences_json TEXT NOT NULL,
          unknowns_json TEXT NOT NULL,
          notes TEXT NOT NULL,
          researched_at TEXT NOT NULL,
          FOREIGN KEY(site_id) REFERENCES sites(id)
        );
        CREATE TABLE IF NOT EXISTS evidence (
          id TEXT PRIMARY KEY,
          site_id TEXT NOT NULL,
          stage TEXT NOT NULL,
          method TEXT NOT NULL,
          source_url TEXT NOT NULL,
          claim TEXT NOT NULL,
          excerpt TEXT,
          confidence TEXT NOT NULL,
          observed_at TEXT NOT NULL,
          FOREIGN KEY(site_id) REFERENCES sites(id)
        );
        CREATE INDEX IF NOT EXISTS evidence_site ON evidence(site_id, stage);
        CREATE TABLE IF NOT EXISTS checkpoints (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          created_at TEXT NOT NULL,
          completed INTEGER NOT NULL,
          last_site_id TEXT,
          summary_json TEXT NOT NULL
        );
        """
    )
    cx.execute(
        "INSERT OR REPLACE INTO meta(key,value) VALUES('schema_version',?)",
        (SCHEMA_VERSION,),
    )
    cx.commit()
    return cx


def journal(event: str, payload: dict) -> None:
    with EVENTS.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps({"at": now(), "event": event, **payload}, ensure_ascii=False) + "\n")


def init() -> None:
    cx = connect()
    stamp = now()
    with TARGETS.open(encoding="utf-8", newline="") as fh:
        rows = list(csv.DictReader(fh, delimiter="\t"))
    if len(rows) != 100:
        raise SystemExit(f"target manifest must contain exactly 100 sites; found {len(rows)}")
    for row in rows:
        cx.execute(
            """
            INSERT INTO sites(id,sample_index,name,canonical_url,region,category,archetype,priority,state,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,?, 'queued', ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              sample_index=excluded.sample_index,
              name=excluded.name,
              canonical_url=excluded.canonical_url,
              region=excluded.region,
              category=excluded.category,
              archetype=excluded.archetype,
              priority=excluded.priority,
              updated_at=excluded.updated_at
            """,
            (
                row["id"], int(row["index"]), row["name"], row["url"], row["region"],
                row["category"], row["archetype"], row["priority"], stamp, stamp,
            ),
        )
    cx.commit()
    journal("initialized", {"targets": 100, "schema_version": SCHEMA_VERSION})
    print(f"initialized {DB} with 100 targets")


def load_record(path: Path) -> None:
    data = json.loads(path.read_text(encoding="utf-8"))
    site_id = data["site_id"]
    required = [
        "live_status", "depth", "account_requirement", "guest_checkout",
        "pricing_behavior", "inventory_hold", "irreversible_boundary",
        "autonomy_ceiling", "notes",
    ]
    missing = [key for key in required if key not in data]
    if missing:
        raise SystemExit(f"{path}: missing {', '.join(missing)}")
    cx = connect()
    if cx.execute("SELECT 1 FROM sites WHERE id=?", (site_id,)).fetchone() is None:
        raise SystemExit(f"unknown site id: {site_id}")
    json_fields = [
        "auth_methods", "verification_methods", "payment_methods", "human_gates",
        "automation_signals", "terms_signals", "post_purchase", "underlying_stack",
        "preflight_opportunities", "required_brokers", "observed_facts", "inferences", "unknowns",
    ]
    values = {key: json.dumps(data.get(key, []), ensure_ascii=False, sort_keys=True) for key in json_fields}
    researched_at = data.get("researched_at", now())
    cx.execute(
        """
        INSERT INTO assessments(
          site_id,final_url,page_title,live_status,depth,account_requirement,account_entrypoint,
          auth_methods_json,verification_methods_json,guest_checkout,payment_methods_json,
          pricing_behavior,inventory_hold,irreversible_boundary,human_gates_json,
          automation_signals_json,terms_signals_json,post_purchase_json,underlying_stack_json,
          autonomy_ceiling,preflight_opportunities_json,required_brokers_json,
          observed_facts_json,inferences_json,unknowns_json,notes,researched_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(site_id) DO UPDATE SET
          final_url=excluded.final_url,page_title=excluded.page_title,live_status=excluded.live_status,
          depth=excluded.depth,account_requirement=excluded.account_requirement,
          account_entrypoint=excluded.account_entrypoint,auth_methods_json=excluded.auth_methods_json,
          verification_methods_json=excluded.verification_methods_json,guest_checkout=excluded.guest_checkout,
          payment_methods_json=excluded.payment_methods_json,pricing_behavior=excluded.pricing_behavior,
          inventory_hold=excluded.inventory_hold,irreversible_boundary=excluded.irreversible_boundary,
          human_gates_json=excluded.human_gates_json,automation_signals_json=excluded.automation_signals_json,
          terms_signals_json=excluded.terms_signals_json,post_purchase_json=excluded.post_purchase_json,
          underlying_stack_json=excluded.underlying_stack_json,autonomy_ceiling=excluded.autonomy_ceiling,
          preflight_opportunities_json=excluded.preflight_opportunities_json,
          required_brokers_json=excluded.required_brokers_json,observed_facts_json=excluded.observed_facts_json,
          inferences_json=excluded.inferences_json,unknowns_json=excluded.unknowns_json,
          notes=excluded.notes,researched_at=excluded.researched_at
        """,
        (
            site_id, data.get("final_url"), data.get("page_title"), data["live_status"], data["depth"],
            data["account_requirement"], data.get("account_entrypoint"), values["auth_methods"],
            values["verification_methods"], data["guest_checkout"], values["payment_methods"],
            data["pricing_behavior"], data["inventory_hold"], data["irreversible_boundary"],
            values["human_gates"], values["automation_signals"], values["terms_signals"],
            values["post_purchase"], values["underlying_stack"], data["autonomy_ceiling"],
            values["preflight_opportunities"], values["required_brokers"], values["observed_facts"],
            values["inferences"], values["unknowns"], data["notes"], researched_at,
        ),
    )
    cx.execute("DELETE FROM evidence WHERE site_id=?", (site_id,))
    for item in data.get("evidence", []):
        digest = hashlib.sha256(
            f"{site_id}|{item['stage']}|{item['source_url']}|{item['claim']}".encode()
        ).hexdigest()[:24]
        cx.execute(
            "INSERT INTO evidence(id,site_id,stage,method,source_url,claim,excerpt,confidence,observed_at) VALUES(?,?,?,?,?,?,?,?,?)",
            (digest, site_id, item["stage"], item["method"], item["source_url"], item["claim"],
             item.get("excerpt"), item.get("confidence", "observed"), item.get("observed_at", researched_at)),
        )
    cx.execute("UPDATE sites SET state='researched',updated_at=? WHERE id=?", (researched_at, site_id))
    completed = cx.execute("SELECT count(*) FROM assessments").fetchone()[0]
    summary = {"completed": completed, "remaining": 100 - completed}
    cx.execute(
        "INSERT INTO checkpoints(created_at,completed,last_site_id,summary_json) VALUES(?,?,?,?)",
        (now(), completed, site_id, json.dumps(summary, sort_keys=True)),
    )
    cx.commit()
    journal("site_researched", {"site_id": site_id, **summary})
    print(json.dumps({"site_id": site_id, **summary}))


def status() -> None:
    cx = connect()
    counts = cx.execute(
        "SELECT state,count(*) AS n FROM sites GROUP BY state ORDER BY state"
    ).fetchall()
    completed = cx.execute("SELECT count(*) FROM assessments").fetchone()[0]
    evidence = cx.execute("SELECT count(*) FROM evidence").fetchone()[0]
    print(json.dumps({
        "targets": 100,
        "completed": completed,
        "remaining": 100 - completed,
        "evidence": evidence,
        "states": {row["state"]: row["n"] for row in counts},
    }, indent=2))


def main() -> None:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("init")
    sub.add_parser("status")
    ingest = sub.add_parser("ingest")
    ingest.add_argument("record", type=Path)
    args = parser.parse_args()
    if args.command == "init":
        init()
    elif args.command == "status":
        status()
    else:
        load_record(args.record)


if __name__ == "__main__":
    main()
