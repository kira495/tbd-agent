#!/usr/bin/env python3
"""Crash-resilient research pipeline for the Intent Atlas.

The canonical store is SQLite in WAL mode. Each researched unit is committed
individually and mirrored to an append-only JSONL event journal. Network-backed
commands are safe to rerun: deterministic IDs and UPSERTs make them idempotent.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import csv
import datetime as dt
import hashlib
import html
import json
import os
import re
import sqlite3
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from collections import Counter, defaultdict
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Iterable


ROOT = Path(__file__).resolve().parents[1]
ATLAS = ROOT / "research" / "intent-atlas"
DB_PATH = ATLAS / "atlas.sqlite"
EVENTS_PATH = ATLAS / "events.jsonl"
MANIFEST_PATH = ATLAS / "RUN_MANIFEST.yaml"
CHECKPOINTS = ATLAS / "checkpoints"
EXPORTS = ATLAS / "exports" / "latest"
RAW = ATLAS / "raw"
LOGS = ATLAS / "logs"

USER_AGENT = "TheWindowIntentAtlasResearch/0.1 (+local research; one homepage request per domain)"
SCHEMA_VERSION = "0.3"
SCORING_VERSION = "0.2"

INITIAL_REGIONS = {
    "in": ("india", "India"),
    "ae": ("uae", "United Arab Emirates"),
    "jp": ("japan", "Japan"),
    "uk": ("uk", "United Kingdom / London seed"),
}

EXPANSION_REGIONS = {
    "sg": ("singapore", "Singapore"),
    "kr": ("south-korea", "South Korea"),
    "fr": ("france", "France / Paris seed"),
    "de": ("germany", "Germany / Berlin seed"),
    "ca": ("canada", "Canada / Toronto seed"),
    "au": ("australia", "Australia / Sydney seed"),
    "br": ("brazil", "Brazil / São Paulo seed"),
    "mx": ("mexico", "Mexico / Mexico City seed"),
    "es": ("spain", "Spain / Barcelona seed"),
    "nl": ("netherlands", "Netherlands / Amsterdam seed"),
}

APPLE_INITIAL = {
    "in": "india",
    "ae": "uae",
    "jp": "japan",
    "gb": "london",
    "us": "nyc",
}

APPLE_EXPANSION = {
    "sg": "singapore",
    "kr": "south-korea",
    "fr": "france",
    "de": "germany",
    "ca": "canada",
    "au": "australia",
    "br": "brazil",
    "mx": "mexico",
    "es": "spain",
    "nl": "netherlands",
}

WIKIDATA_INITIAL = {
    "india": ("Q668", "country"),
    "uae": ("Q878", "country"),
    "japan": ("Q17", "country"),
    "london": ("Q84", "admin"),
    "nyc": ("Q60", "admin"),
}

WIKIDATA_EXPANSION = {
    "singapore": ("Q334", "country"),
    "south-korea": ("Q884", "country"),
    "france": ("Q142", "country"),
    "germany": ("Q183", "country"),
    "canada": ("Q16", "country"),
    "australia": ("Q408", "country"),
    "brazil": ("Q155", "country"),
    "mexico": ("Q96", "country"),
    "spain": ("Q29", "country"),
    "netherlands": ("Q55", "country"),
}

OVERPASS_REGIONS = {
    "uae-dubai": ("uae", (24.78, 54.90, 25.45, 55.65)),
    "uae-abu-dhabi": ("uae", (24.20, 54.20, 24.65, 54.75)),
    "london": ("london", (51.28, -0.55, 51.70, 0.35)),
    "nyc": ("nyc", (40.49, -74.27, 40.93, -73.68)),
    "tokyo": ("japan", (35.52, 139.52, 35.90, 139.95)),
    "mumbai": ("india", (18.86, 72.75, 19.30, 73.05)),
    "bengaluru": ("india", (12.80, 77.40, 13.20, 77.80)),
}

SEED_FACETS = {
    "tennis": ("activity", False),
    "snowboarding": ("activity", False),
    "doraemon_collector": ("fandom", False),
    "walking_dead_collector": ("fandom", False),
    "nomad": ("lifestyle", False),
    "flexible_traveler": ("lifestyle", False),
    "walking": ("activity", False),
    "insufficient_exercise": ("need", True),
    "long_computer_hours": ("workstyle", False),
    "back_pain": ("health", True),
    "introvert": ("social_preference", False),
    "structured_friendship": ("social_preference", False),
}

EXPANSION_FACETS = {
    "gamer": ("activity", False),
    "developer": ("profession_or_interest", False),
    "artist": ("profession_or_interest", False),
    "musician": ("profession_or_interest", False),
    "general_collector": ("activity", False),
    "investor": ("profession_or_interest", True),
    "runner": ("activity", False),
    "cyclist": ("activity", False),
    "food_enthusiast": ("taste", False),
    "parent": ("life_stage", True),
    "student": ("life_stage", False),
    "pet_owner": ("life_stage", False),
    "photographer": ("activity", False),
    "fashion_enthusiast": ("taste", False),
    "book_lover": ("taste", False),
    "film_lover": ("taste", False),
    "religious_observer": ("religion", True),
}

INITIAL_TERMS = {
    "tennis": "tennis",
    "snowboarding": "snowboarding",
    "doraemon_collector": "Doraemon",
    "walking_dead_collector": "The Walking Dead",
    "nomad": "digital nomad",
    "walking": "walking hiking",
    "insufficient_exercise": "fitness movement",
    "back_pain": "back pain ergonomics",
    "structured_friendship": "meet friends groups",
    "general_collector": "collectibles auction",
}

EXPANSION_TERMS = {
    "gamer": "gaming esports",
    "developer": "developer programming",
    "artist": "art gallery artist",
    "musician": "music concerts",
    "investor": "investing stocks",
    "runner": "running races",
    "cyclist": "cycling bicycle",
    "food_enthusiast": "food restaurants",
    "parent": "parenting family",
    "student": "student learning",
    "pet_owner": "pets dog cat",
    "photographer": "photography camera",
    "fashion_enthusiast": "fashion limited release",
    "book_lover": "books reading",
    "film_lover": "cinema film festival",
}

FACET_KEYWORDS = {
    "tennis": ["tennis", "racquet", "racket", "テニス"],
    "snowboarding": ["snowboard", "snowboarding", "snow sport", "ski resort", "スノーボード", "スキー"],
    "doraemon_collector": ["doraemon", "ドラえもん", "fujiko", "藤子"],
    "walking_dead_collector": ["walking dead", "ウォーキング・デッド"],
    "nomad": ["nomad", "cowork", "co-working", "coliving", "remote work", "travel"],
    "flexible_traveler": ["travel", "flight", "hotel", "visa", "appointment", "booking", "train"],
    "walking": ["walking", "walk ", "hiking", "pedometer", "steps", "散歩", "ハイキング"],
    "insufficient_exercise": ["fitness", "exercise", "workout", "movement", "activity", "歩数"],
    "long_computer_hours": ["desk", "computer", "sitting", "screen time", "ergonomic", "posture"],
    "back_pain": ["back pain", "neck pain", "physio", "physical therapy", "ergonomic", "posture", "腰痛", "肩こり"],
    "introvert": ["introvert", "quiet group", "small group", "low pressure", "shy"],
    "structured_friendship": ["meet friends", "make friends", "meetup", "community", "small group", "newcomer", "social group"],
    "gamer": ["game", "gaming", "esports", "ゲーム"],
    "developer": ["developer", "programming", "coding", "software", "github", "開発"],
    "artist": ["artist", "art ", "gallery", "museum", "design", "美術"],
    "musician": ["music", "musician", "concert", "audio", "音楽"],
    "general_collector": ["collect", "auction", "rare item", "memorabilia", "limited edition", "manga", "anime"],
    "investor": ["invest", "stock", "broker", "trading", "finance"],
    "runner": ["running", "runner", "marathon", "5k", "10k"],
    "cyclist": ["cycling", "cyclist", "bicycle", "bike"],
    "food_enthusiast": ["food", "restaurant", "dining", "recipe", "cafe"],
    "parent": ["parent", "family", "kids", "children", "baby"],
    "student": ["student", "education", "course", "school", "university", "study"],
    "pet_owner": ["pet", "dog", "cat", "veterinary", "animal"],
    "photographer": ["photo", "photography", "camera", "写真"],
    "fashion_enthusiast": ["fashion", "apparel", "clothing", "sneaker", "style"],
    "book_lover": ["book", "reading", "library", "literary", "書籍"],
    "film_lover": ["film", "movie", "cinema", "screening", "映画"],
}

GENERIC_SELLER_DOMAINS = {
    "facebook.com", "instagram.com", "x.com", "youtube.com", "github.com",
    "google.com", "tiktok.com", "linkedin.com", "wordpress.com", "wix.com",
    "medium.com", "notion.so", "linktr.ee", "vk.com", "roblox.com", "openai.com",
}


CATEGORY_RULES: list[tuple[str, str, list[str]]] = [
    ("snow_sports", "snowboarding", ["snowboard", "snowboarding", "ski ", "skiing", "ski resort", "powder", "スノーボード", "スキー", "ゲレンデ"]),
    ("tennis", "tennis", ["tennis", "racquet", "racket", "wimbledon", "テニス", "atp ", "wta "]),
    ("doraemon_collecting", "doraemon_collector", ["doraemon", "ドラえもん", "fujiko", "藤子"]),
    ("walking_dead_collecting", "walking_dead_collector", ["walking dead", "ウォーキング・デッド"]),
    ("health_ergonomics", "back_pain", ["physio", "physiotherapy", "chiropr", "orthop", "back pain", "ergonomic", "理学療法", "整形外科", "physical therapy"]),
    ("walking_fitness", "walking", ["walking", "walks", "hiking", "fitness", "gym", "exercise", "trail", "wellness", "ハイキング", "散歩", "フィットネス"]),
    ("travel_mobility", "nomad", ["airline", "airport", "flight", "hotel", "hostel", "travel", "tourism", "booking", "visa", "cowork", "co-working", "coliving", "railway", "train", "resort"]),
    ("events_music", "musician", ["concert", "music", "festival", "gig", "ticket", "ライブ", "音楽", "チケット", "theatre", "theater"]),
    ("art_museum", "artist", ["museum", "gallery", "exhibition", "art ", "arts ", "美術館", "博物館", "展示"]),
    ("marketplace_collecting", "general_collector", ["auction", "collectib", "antiques", "memorabilia", "marketplace", "resale", "オークション", "限定", "comic", "manga", "anime"]),
    ("community_social", "structured_friendship", ["meetup", "community", "club", "friends", "social group", "newcomer", "交流", "コミュニティ"]),
    ("developer_technology", "developer", ["developer", "programming", "software", "open source", "github", "coding", "hackathon", "技術", "開発"]),
    ("gaming", "gamer", ["gaming", "game ", "games", "esports", "steam", "playstation", "xbox", "ゲーム"]),
    ("education_programs", "student", ["university", "college", "course", "workshop", "class", "education", "school", "admission", "scholarship", "大学", "講座"]),
    ("food_dining", "food_enthusiast", ["restaurant", "dining", "food", "cafe", "reservation", "料理", "レストラン"]),
    ("running", "runner", ["running", "marathon", "race", "5k", "10k", "ランニング", "マラソン"]),
    ("cycling", "cyclist", ["cycling", "bicycle", "bike", "cyclist", "自転車", "サイクリング"]),
    ("pets", "pet_owner", ["pet ", "pets", "veterinary", "veterinarian", "dog", "cat", "ペット"]),
    ("books_publishing", "book_lover", ["book", "books", "library", "publisher", "literary", "書店", "書籍", "図書館"]),
    ("cinema", "film_lover", ["cinema", "movie", "film", "screening", "映画"]),
    ("photography", "photographer", ["photography", "camera", "photo ", "写真", "カメラ"]),
    ("fashion_retail", "fashion_enthusiast", ["fashion", "streetwear", "sneaker", "apparel", "clothing", "ファッション"]),
    ("finance", "investor", ["invest", "broker", "stock", "trading", "finance", "bank", "crypto", "証券", "投資"]),
    ("appointments_admin", "flexible_traveler", ["appointment", "passport", "consulate", "embassy", "government", "permit", "license", "municipal"]),
    ("retail_release", "general_collector", ["shop", "store", "retail", "sale", "buy", "shopping", "商品", "通販"]),
    ("news_content", "", ["news", "newspaper", "media", "magazine", "blog", "ニュース"]),
    ("social_platform", "", ["social network", "chat", "messaging", "forum"]),
]

INTENT_SPECS = {
    "snow_sports": ("qualifying lesson, camp, lift product, rental, lodging, or conditions window opens", "reversible_hold", 88, "provider_confirmation"),
    "tennis": ("qualifying court, clinic, partner session, tournament entry, or ticket opens", "reversible_hold", 86, "provider_confirmation"),
    "doraemon_collecting": ("an authentic qualifying Doraemon item, exhibition, collaboration, or auction appears", "prepare_or_hold", 91, "provider_listing_and_confirmation"),
    "walking_dead_collecting": ("a qualifying certified item, convention appearance, variant, or screening appears", "prepare_or_hold", 89, "provider_listing_and_confirmation"),
    "health_ergonomics": ("an appropriate professional appointment or evidence-based program slot opens", "prepare_and_confirm", 69, "provider_confirmation"),
    "walking_fitness": ("a suitable low-friction walk, group, class, or conditions window appears", "rsvp_or_prepare", 67, "provider_confirmation"),
    "travel_mobility": ("a qualifying fare, room, route, workspace, appointment, or recovery option appears", "reversible_hold", 84, "provider_confirmation"),
    "events_music": ("a qualifying ticket, cancellation, guest appearance, or registration opens", "waitlist_or_hold", 82, "provider_confirmation"),
    "art_museum": ("a qualifying exhibition, timed entry, opening, workshop, or application appears", "reserve_or_prepare", 75, "provider_confirmation"),
    "marketplace_collecting": ("a qualifying rare, authentic, compatible, or under-cap listing appears", "prepare_or_hold", 90, "provider_listing_and_confirmation"),
    "community_social": ("a small structured group, newcomer event, walk, or recurring club opens", "rsvp_or_draft", 70, "provider_confirmation"),
    "developer_technology": ("a qualifying release, conference place, beta, grant, incident, or application opens", "register_or_prepare", 72, "provider_confirmation"),
    "gaming": ("a qualifying release, beta, tournament, limited item, or local event opens", "register_or_prepare", 73, "provider_confirmation"),
    "education_programs": ("a qualifying course, workshop, scholarship, residency, or application opens", "prepare_application", 78, "provider_confirmation"),
    "food_dining": ("a qualifying reservation or cancellation opens", "reversible_hold", 76, "provider_confirmation"),
    "running": ("a qualifying race place, group session, or conditions window opens", "register_or_rsvp", 73, "provider_confirmation"),
    "cycling": ("a qualifying ride, event place, rental, service, or conditions window opens", "register_or_rsvp", 69, "provider_confirmation"),
    "pets": ("a qualifying appointment, boarding place, class, or adoption event opens", "prepare_and_confirm", 67, "provider_confirmation"),
    "books_publishing": ("a qualifying rare edition, signing, release, event, or application appears", "reserve_or_prepare", 77, "provider_confirmation"),
    "cinema": ("a qualifying screening, festival ticket, restoration, or guest event opens", "reserve_or_hold", 78, "provider_confirmation"),
    "photography": ("a qualifying workshop, permit, equipment listing, exhibition, or conditions window appears", "reserve_or_prepare", 73, "provider_confirmation"),
    "fashion_retail": ("a qualifying limited release, restock, resale listing, or appointment appears", "cart_or_hold", 79, "provider_confirmation"),
    "finance": ("a user-defined market or filing condition becomes true", "notify_and_handoff", 55, "authoritative_market_source"),
    "appointments_admin": ("an earlier qualifying appointment or administrative opening appears", "prepare_and_confirm", 87, "provider_confirmation"),
    "retail_release": ("a qualifying restock, limited release, price threshold, or local availability appears", "cart_or_hold", 76, "provider_confirmation"),
    "sports_general": ("a qualifying court, facility slot, lesson, competition place, ticket, or local sporting event opens", "register_or_hold", 74, "provider_confirmation"),
}

GENRE_TO_CATEGORY = {
    "games": "gaming",
    "health & fitness": "walking_fitness",
    "medical": "health_ergonomics",
    "education": "education_programs",
    "entertainment": "events_music",
    "photo & video": "photography",
    "graphics & design": "art_museum",
    "lifestyle": "community_social",
    "finance": "finance",
    "shopping": "retail_release",
    "social networking": "community_social",
    "book": "books_publishing",
    "books": "books_publishing",
    "travel": "travel_mobility",
    "navigation": "travel_mobility",
    "sports": "sports_general",
    "music": "events_music",
    "food & drink": "food_dining",
    "developer tools": "developer_technology",
    "business": "developer_technology",
}


def utcnow() -> str:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat()


def future_iso(days: int) -> str:
    return (dt.datetime.now(dt.timezone.utc) + dt.timedelta(days=days)).replace(microsecond=0).isoformat()


def stable_id(*parts: str) -> str:
    joined = "\x1f".join(str(p) for p in parts)
    return hashlib.sha256(joined.encode("utf-8")).hexdigest()[:24]


def ensure_dirs() -> None:
    for path in (ATLAS, CHECKPOINTS, EXPORTS, RAW, LOGS):
        path.mkdir(parents=True, exist_ok=True)


def connect() -> sqlite3.Connection:
    ensure_dirs()
    conn = sqlite3.connect(DB_PATH, timeout=60)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=FULL")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA busy_timeout=60000")
    return conn


SCHEMA = r"""
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS regions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'market',
  parent_id TEXT,
  source TEXT,
  FOREIGN KEY(parent_id) REFERENCES regions(id)
);
CREATE TABLE IF NOT EXISTS facets (
  id TEXT PRIMARY KEY,
  family TEXT NOT NULL,
  sensitive INTEGER NOT NULL DEFAULT 0,
  label TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'research',
  ontology_version TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS facet_aliases (
  alias TEXT NOT NULL,
  facet_id TEXT NOT NULL,
  locale TEXT NOT NULL DEFAULT 'und',
  source TEXT NOT NULL,
  ontology_version TEXT NOT NULL,
  PRIMARY KEY(alias,facet_id,locale),
  FOREIGN KEY(facet_id) REFERENCES facets(id)
);
CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  kind TEXT NOT NULL,
  consent_basis TEXT NOT NULL,
  notes_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS profile_facets (
  profile_id TEXT NOT NULL,
  facet_id TEXT NOT NULL,
  weight REAL NOT NULL,
  confidence INTEGER NOT NULL,
  source TEXT NOT NULL,
  approved INTEGER NOT NULL,
  expires_at TEXT,
  PRIMARY KEY(profile_id,facet_id),
  FOREIGN KEY(profile_id) REFERENCES profiles(id),
  FOREIGN KEY(facet_id) REFERENCES facets(id)
);
CREATE TABLE IF NOT EXISTS profile_regions (
  profile_id TEXT NOT NULL,
  region_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  weight REAL NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY(profile_id,region_id,relation),
  FOREIGN KEY(profile_id) REFERENCES profiles(id),
  FOREIGN KEY(region_id) REFERENCES regions(id)
);
CREATE TABLE IF NOT EXISTS surfaces (
  id TEXT PRIMARY KEY,
  canonical_url TEXT NOT NULL UNIQUE,
  domain TEXT,
  name TEXT,
  surface_type TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  title TEXT,
  description TEXT,
  category TEXT,
  language TEXT,
  popularity_rank INTEGER,
  status TEXT NOT NULL DEFAULT 'harvested',
  http_status INTEGER,
  live_url TEXT,
  access_observation TEXT NOT NULL DEFAULT 'unknown',
  action_capability TEXT NOT NULL DEFAULT 'unknown',
  window_fit INTEGER,
  audience_relevance INTEGER,
  execution_feasibility INTEGER,
  evidence_confidence INTEGER,
  risk_penalty INTEGER NOT NULL DEFAULT 0,
  freshness_class TEXT NOT NULL DEFAULT 'periodic',
  next_check_at TEXT,
  researched_at TEXT,
  deep_reviewed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  schema_version TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_surfaces_status ON surfaces(status, surface_type);
CREATE INDEX IF NOT EXISTS idx_surfaces_domain ON surfaces(domain);
CREATE INDEX IF NOT EXISTS idx_surfaces_category ON surfaces(category);
CREATE TABLE IF NOT EXISTS surface_regions (
  surface_id TEXT NOT NULL,
  region_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  confidence INTEGER NOT NULL,
  evidence_id TEXT,
  PRIMARY KEY(surface_id, region_id, relation),
  FOREIGN KEY(surface_id) REFERENCES surfaces(id),
  FOREIGN KEY(region_id) REFERENCES regions(id)
);
CREATE TABLE IF NOT EXISTS surface_facets (
  surface_id TEXT NOT NULL,
  facet_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  confidence INTEGER NOT NULL,
  evidence_id TEXT,
  PRIMARY KEY(surface_id, facet_id, relation),
  FOREIGN KEY(surface_id) REFERENCES surfaces(id),
  FOREIGN KEY(facet_id) REFERENCES facets(id)
);
CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY,
  surface_id TEXT,
  source_name TEXT NOT NULL,
  source_url TEXT NOT NULL,
  claim_type TEXT NOT NULL,
  claim_text TEXT NOT NULL,
  excerpt TEXT,
  retrieved_at TEXT NOT NULL,
  content_hash TEXT,
  confidence INTEGER NOT NULL,
  freshness_class TEXT NOT NULL DEFAULT 'periodic',
  next_check_at TEXT,
  schema_version TEXT NOT NULL DEFAULT '0.3',
  FOREIGN KEY(surface_id) REFERENCES surfaces(id)
);
CREATE INDEX IF NOT EXISTS idx_evidence_surface ON evidence(surface_id);
CREATE TABLE IF NOT EXISTS opportunity_patterns (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL UNIQUE,
  event TEXT NOT NULL,
  default_action TEXT NOT NULL,
  default_window_fit INTEGER NOT NULL,
  verification_requirement TEXT NOT NULL,
  pattern_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS surface_opportunity_patterns (
  surface_id TEXT NOT NULL,
  pattern_id TEXT NOT NULL,
  confidence INTEGER NOT NULL,
  rationale TEXT NOT NULL,
  PRIMARY KEY(surface_id,pattern_id),
  FOREIGN KEY(surface_id) REFERENCES surfaces(id),
  FOREIGN KEY(pattern_id) REFERENCES opportunity_patterns(id)
);
CREATE TABLE IF NOT EXISTS intent_templates (
  id TEXT PRIMARY KEY,
  surface_id TEXT NOT NULL,
  region_id TEXT,
  category TEXT NOT NULL,
  user_wording TEXT NOT NULL,
  event TEXT NOT NULL,
  action_level TEXT NOT NULL,
  verification TEXT NOT NULL,
  hard_constraints TEXT NOT NULL,
  soft_preferences TEXT NOT NULL,
  observation_pattern TEXT NOT NULL,
  confirmation_boundary TEXT NOT NULL,
  reversibility TEXT NOT NULL,
  ambiguity_modes TEXT NOT NULL,
  compensation TEXT NOT NULL,
  window_fit INTEGER NOT NULL,
  audience_relevance INTEGER NOT NULL,
  execution_feasibility INTEGER NOT NULL,
  evidence_confidence INTEGER NOT NULL,
  risk_penalty INTEGER NOT NULL,
  composite_score REAL NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  scoring_version TEXT NOT NULL,
  UNIQUE(surface_id, category, region_id),
  FOREIGN KEY(surface_id) REFERENCES surfaces(id),
  FOREIGN KEY(region_id) REFERENCES regions(id)
);
CREATE INDEX IF NOT EXISTS idx_intents_score ON intent_templates(composite_score DESC);
CREATE TABLE IF NOT EXISTS intent_regions (
  intent_id TEXT NOT NULL,
  region_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  confidence INTEGER NOT NULL,
  PRIMARY KEY(intent_id,region_id,relation),
  FOREIGN KEY(intent_id) REFERENCES intent_templates(id),
  FOREIGN KEY(region_id) REFERENCES regions(id)
);
CREATE TABLE IF NOT EXISTS intent_facets (
  intent_id TEXT NOT NULL,
  facet_id TEXT NOT NULL,
  relevance INTEGER NOT NULL,
  rationale TEXT NOT NULL,
  PRIMARY KEY(intent_id, facet_id),
  FOREIGN KEY(intent_id) REFERENCES intent_templates(id),
  FOREIGN KEY(facet_id) REFERENCES facets(id)
);
CREATE TABLE IF NOT EXISTS architecture_observations (
  id TEXT PRIMARY KEY,
  intent_id TEXT NOT NULL,
  trace_json TEXT NOT NULL,
  failure_modes TEXT NOT NULL,
  provider_specific TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY(intent_id) REFERENCES intent_templates(id)
);
CREATE TABLE IF NOT EXISTS action_capabilities (
  id TEXT PRIMARY KEY,
  surface_id TEXT NOT NULL UNIQUE,
  observation_level TEXT NOT NULL,
  maximum_action TEXT NOT NULL,
  execution_feasibility INTEGER NOT NULL,
  status TEXT NOT NULL,
  provider_verification_required INTEGER NOT NULL,
  evidence_confidence INTEGER NOT NULL,
  observed_at TEXT NOT NULL,
  next_check_at TEXT,
  FOREIGN KEY(surface_id) REFERENCES surfaces(id)
);
CREATE TABLE IF NOT EXISTS recommendation_cache (
  cache_key TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  result_json TEXT NOT NULL,
  atlas_schema_version TEXT NOT NULL,
  scoring_version TEXT NOT NULL,
  derived_at TEXT NOT NULL,
  invalidated_at TEXT,
  FOREIGN KEY(profile_id) REFERENCES profiles(id)
);
CREATE TABLE IF NOT EXISTS research_tasks (
  id TEXT PRIMARY KEY,
  task_type TEXT NOT NULL,
  target TEXT NOT NULL,
  state TEXT NOT NULL,
  lease_expires_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(task_type, target)
);
CREATE TABLE IF NOT EXISTS checkpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  resume_cursor TEXT
);
"""


def journal(event: str, **payload: Any) -> None:
    ensure_dirs()
    record = {"at": utcnow(), "event": event, **payload}
    with EVENTS_PATH.open("a", encoding="utf-8") as f:
        f.write(json.dumps(record, ensure_ascii=False, sort_keys=True) + "\n")
        f.flush()
        os.fsync(f.fileno())


def set_meta(conn: sqlite3.Connection, key: str, value: str) -> None:
    conn.execute(
        "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        (key, value),
    )


def get_meta(conn: sqlite3.Connection, key: str, default: str | None = None) -> str | None:
    row = conn.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
    return row[0] if row else default


def write_manifest(conn: sqlite3.Connection, status: str = "active") -> None:
    started = get_meta(conn, "started_at", utcnow())
    content = f"""run_id: intent-atlas-v0
objective: research reusable website-region-facet-opportunity-action records
started_at: {started}
schema_version: {SCHEMA_VERSION}
scoring_version: {SCORING_VERSION}
canonical_store: atlas.sqlite
journal: events.jsonl
status: {status}
resume_command: python3 scripts/intent_atlas.py status
"""
    tmp = MANIFEST_PATH.with_suffix(".yaml.tmp")
    tmp.write_text(content, encoding="utf-8")
    os.replace(tmp, MANIFEST_PATH)


def init_db() -> None:
    conn = connect()
    conn.executescript(SCHEMA)
    surface_columns = {row[1] for row in conn.execute("PRAGMA table_info(surfaces)")}
    if "freshness_class" not in surface_columns:
        conn.execute("ALTER TABLE surfaces ADD COLUMN freshness_class TEXT NOT NULL DEFAULT 'periodic'")
    if "next_check_at" not in surface_columns:
        conn.execute("ALTER TABLE surfaces ADD COLUMN next_check_at TEXT")
    evidence_columns = {row[1] for row in conn.execute("PRAGMA table_info(evidence)")}
    if "freshness_class" not in evidence_columns:
        conn.execute("ALTER TABLE evidence ADD COLUMN freshness_class TEXT NOT NULL DEFAULT 'periodic'")
    if "next_check_at" not in evidence_columns:
        conn.execute("ALTER TABLE evidence ADD COLUMN next_check_at TEXT")
    if "schema_version" not in evidence_columns:
        conn.execute("ALTER TABLE evidence ADD COLUMN schema_version TEXT NOT NULL DEFAULT '0.3'")
    if not get_meta(conn, "started_at"):
        set_meta(conn, "started_at", utcnow())
    set_meta(conn, "schema_version", SCHEMA_VERSION)
    set_meta(conn, "scoring_version", SCORING_VERSION)
    regions = {
        "global": ("Global / digitally available", "global"),
        "india": ("India", "market"),
        "uae": ("United Arab Emirates", "market"),
        "japan": ("Japan", "market"),
        "london": ("London", "metro"),
        "nyc": ("New York City", "metro"),
        "uk": ("United Kingdom", "market"),
        **{rid: (name, "market") for rid, name in (v for v in EXPANSION_REGIONS.values())},
    }
    for rid, (name, kind) in regions.items():
        conn.execute(
            "INSERT INTO regions(id,name,kind,source) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name",
            (rid, name, kind, "atlas-plan"),
        )
    for fid, (family, sensitive) in {**SEED_FACETS, **EXPANSION_FACETS}.items():
        conn.execute(
            "INSERT INTO facets(id,family,sensitive,label,source,ontology_version) VALUES(?,?,?,?,?,?) "
            "ON CONFLICT(id) DO UPDATE SET family=excluded.family,sensitive=excluded.sensitive,label=excluded.label,ontology_version=excluded.ontology_version",
            (fid, family, int(sensitive), fid.replace("_", " ").title(), "explicit-seed" if fid in SEED_FACETS else "research-expansion", SCHEMA_VERSION),
        )
    for facet_id, keywords in FACET_KEYWORDS.items():
        for alias in keywords:
            conn.execute(
                "INSERT INTO facet_aliases(alias,facet_id,locale,source,ontology_version) VALUES(?,?,?,?,?) "
                "ON CONFLICT(alias,facet_id,locale) DO UPDATE SET ontology_version=excluded.ontology_version",
                (alias.casefold().strip(), facet_id, "und", "classifier-vocabulary", SCHEMA_VERSION),
            )
    now = utcnow()
    conn.execute(
        "INSERT INTO profiles(id,label,kind,consent_basis,notes_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?) "
        "ON CONFLICT(id) DO UPDATE SET notes_json=excluded.notes_json,updated_at=excluded.updated_at",
        ("seed-persona-v1", "Supplied multi-region test persona", "research_benchmark", "explicit_user_brief",
         json.dumps({"age_band": "25", "origin": "India", "residency": "UAE", "travel": ["Japan", "Europe", "United States"], "private_history_required": False}), now, now),
    )
    for facet_id in SEED_FACETS:
        conn.execute(
            "INSERT INTO profile_facets(profile_id,facet_id,weight,confidence,source,approved) VALUES(?,?,?,?,?,?) "
            "ON CONFLICT(profile_id,facet_id) DO UPDATE SET weight=excluded.weight,confidence=excluded.confidence,source=excluded.source,approved=excluded.approved",
            ("seed-persona-v1", facet_id, 1.0, 100, "explicit_user_brief", 1),
        )
    for region_id, relation, weight in (
        ("india", "origin", 1.0), ("uae", "resident", 1.0), ("japan", "frequent_visitor", 0.9),
        ("london", "frequent_visitor", 0.75), ("nyc", "frequent_visitor", 0.75),
    ):
        conn.execute(
            "INSERT INTO profile_regions(profile_id,region_id,relation,weight,source) VALUES(?,?,?,?,?) "
            "ON CONFLICT(profile_id,region_id,relation) DO UPDATE SET weight=excluded.weight,source=excluded.source",
            ("seed-persona-v1", region_id, relation, weight, "explicit_user_brief"),
        )
    for category, (event, action, window_fit, verification) in INTENT_SPECS.items():
        pattern_id = stable_id("opportunity-pattern", category)
        conn.execute(
            "INSERT INTO opportunity_patterns(id,category,event,default_action,default_window_fit,verification_requirement,pattern_version,created_at,updated_at) "
            "VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(category) DO UPDATE SET event=excluded.event,default_action=excluded.default_action,"
            "default_window_fit=excluded.default_window_fit,verification_requirement=excluded.verification_requirement,pattern_version=excluded.pattern_version,updated_at=excluded.updated_at",
            (pattern_id, category, event, action, window_fit, verification, SCORING_VERSION, now, now),
        )
    conn.execute(
        "UPDATE evidence SET freshness_class=CASE "
        "WHEN claim_type='surface_reachability' THEN 'site_change' "
        "WHEN claim_type IN ('regional_app_chart','facet_search_result') THEN 'weekly' "
        "WHEN claim_type='curated_profile_opportunity' THEN 'seasonal_or_event_driven' ELSE 'periodic' END "
        "WHERE freshness_class IS NULL OR freshness_class='periodic'"
    )
    conn.execute(
        "UPDATE evidence SET next_check_at=CASE freshness_class "
        "WHEN 'weekly' THEN ? WHEN 'site_change' THEN ? WHEN 'seasonal_or_event_driven' THEN ? ELSE ? END "
        "WHERE next_check_at IS NULL",
        (future_iso(7), future_iso(30), future_iso(60), future_iso(90)),
    )
    conn.execute("UPDATE evidence SET schema_version=?", (SCHEMA_VERSION,))
    conn.execute("UPDATE surfaces SET schema_version=?", (SCHEMA_VERSION,))
    conn.execute(
        "UPDATE surfaces SET freshness_class=CASE WHEN status IN ('failed','blocked') THEN 'retry_policy' "
        "WHEN source_kind LIKE '%curated-profile-research%' THEN 'seasonal_or_event_driven' ELSE 'periodic' END,"
        "next_check_at=CASE WHEN status IN ('failed','blocked') THEN ? "
        "WHEN source_kind LIKE '%curated-profile-research%' THEN ? ELSE ? END WHERE next_check_at IS NULL",
        (future_iso(14), future_iso(60), future_iso(90)),
    )
    conn.commit()
    write_manifest(conn)
    journal("initialized", db=str(DB_PATH), schema=SCHEMA_VERSION)
    conn.close()


def canonicalize_url(url: str, surface_type: str = "website") -> tuple[str, str]:
    url = html.unescape((url or "").strip())
    if not re.match(r"^https?://", url, flags=re.I):
        url = "https://" + url.lstrip("/")
    p = urllib.parse.urlsplit(url)
    host = (p.hostname or "").lower().strip(".")
    if host.startswith("www."):
        host = host[4:]
    if surface_type == "website":
        return f"https://{host}/", host
    clean_path = re.sub(r"/{2,}", "/", p.path or "/")
    return urllib.parse.urlunsplit(("https", p.netloc.lower(), clean_path, "", "")), host


def upsert_evidence(
    conn: sqlite3.Connection,
    surface_id: str | None,
    source_name: str,
    source_url: str,
    claim_type: str,
    claim_text: str,
    excerpt: str | None,
    confidence: int,
    content: str | None = None,
) -> str:
    eid = stable_id(source_name, source_url, claim_type, surface_id or "")
    digest = hashlib.sha256((content or excerpt or claim_text).encode("utf-8", errors="ignore")).hexdigest() if (content or excerpt or claim_text) else None
    freshness_class = (
        "weekly" if claim_type in ("regional_app_chart", "facet_search_result") else
        "site_change" if claim_type == "surface_reachability" else
        "seasonal_or_event_driven" if claim_type == "curated_profile_opportunity" else "periodic"
    )
    freshness_days = {"weekly": 7, "site_change": 30, "seasonal_or_event_driven": 60, "periodic": 90}[freshness_class]
    conn.execute(
        "INSERT INTO evidence(id,surface_id,source_name,source_url,claim_type,claim_text,excerpt,retrieved_at,content_hash,confidence,freshness_class,next_check_at,schema_version) "
        "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET claim_text=excluded.claim_text,excerpt=excluded.excerpt,retrieved_at=excluded.retrieved_at,"
        "content_hash=excluded.content_hash,confidence=excluded.confidence,freshness_class=excluded.freshness_class,next_check_at=excluded.next_check_at,schema_version=excluded.schema_version",
        (eid, surface_id, source_name, source_url, claim_type, claim_text, excerpt, utcnow(), digest, confidence, freshness_class, future_iso(freshness_days), SCHEMA_VERSION),
    )
    return eid


def upsert_surface(
    conn: sqlite3.Connection,
    url: str,
    name: str,
    surface_type: str,
    source_kind: str,
    region_id: str | None = None,
    region_relation: str = "available_in",
    region_confidence: int = 2,
    popularity_rank: int | None = None,
    title: str | None = None,
    description: str | None = None,
    category: str | None = None,
) -> str | None:
    canonical, domain = canonicalize_url(url, surface_type)
    if not domain or "." not in domain:
        return None
    sid = stable_id(surface_type, canonical)
    now = utcnow()
    conn.execute(
        "INSERT INTO surfaces(id,canonical_url,domain,name,surface_type,source_kind,title,description,category,popularity_rank,created_at,updated_at,schema_version) "
        "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(canonical_url) DO UPDATE SET "
        "name=COALESCE(NULLIF(excluded.name,''),surfaces.name),source_kind=CASE WHEN instr(surfaces.source_kind,excluded.source_kind)>0 THEN surfaces.source_kind ELSE surfaces.source_kind||','||excluded.source_kind END,"
        "title=COALESCE(excluded.title,surfaces.title),description=COALESCE(excluded.description,surfaces.description),category=COALESCE(excluded.category,surfaces.category),"
        "popularity_rank=CASE WHEN surfaces.popularity_rank IS NULL THEN excluded.popularity_rank WHEN excluded.popularity_rank IS NULL THEN surfaces.popularity_rank ELSE MIN(surfaces.popularity_rank,excluded.popularity_rank) END,"
        "updated_at=excluded.updated_at,schema_version=excluded.schema_version",
        (sid, canonical, domain, name, surface_type, source_kind, title, description, category, popularity_rank, now, now, SCHEMA_VERSION),
    )
    row = conn.execute("SELECT id FROM surfaces WHERE canonical_url=?", (canonical,)).fetchone()
    sid = row[0]
    if region_id:
        conn.execute(
            "INSERT INTO surface_regions(surface_id,region_id,relation,confidence) VALUES(?,?,?,?) "
            "ON CONFLICT(surface_id,region_id,relation) DO UPDATE SET confidence=MAX(confidence,excluded.confidence)",
            (sid, region_id, region_relation, region_confidence),
        )
    return sid


def link_facet(conn: sqlite3.Connection, surface_id: str, facet_id: str, relation: str, confidence: int, evidence_id: str | None = None) -> None:
    if not conn.execute("SELECT 1 FROM facets WHERE id=?", (facet_id,)).fetchone():
        return
    conn.execute(
        "INSERT INTO surface_facets(surface_id,facet_id,relation,confidence,evidence_id) VALUES(?,?,?,?,?) "
        "ON CONFLICT(surface_id,facet_id,relation) DO UPDATE SET confidence=MAX(confidence,excluded.confidence),evidence_id=COALESCE(excluded.evidence_id,evidence_id)",
        (surface_id, facet_id, relation, confidence, evidence_id),
    )


def ingest_tranco(path: Path, phase: str, per_region: int, global_count: int) -> None:
    conn = connect()
    maps = INITIAL_REGIONS if phase == "initial" else EXPANSION_REGIONS
    counts = Counter()
    global_added = 0
    source_url = "https://tranco-list.eu/top-1m.csv.zip"
    opener: Iterable[str]
    zf = None
    if path.suffix == ".zip":
        zf = zipfile.ZipFile(path)
        member = zf.namelist()[0]
        raw_file = zf.open(member)
        opener = (line.decode("utf-8", errors="replace") for line in raw_file)
    else:
        opener = path.open("r", encoding="utf-8", errors="replace")
    added = 0
    try:
        reader = csv.reader(opener)
        for row in reader:
            if len(row) < 2 or not row[0].isdigit():
                continue
            rank, domain = int(row[0]), row[1].strip().lower()
            suffix = domain.rsplit(".", 1)[-1]
            region = maps.get(suffix)
            region_id = region[0] if region else None
            take_global = phase == "initial" and global_added < global_count and domain.endswith(".com")
            if region_id and counts[region_id] < per_region:
                pass
            elif take_global:
                region_id = "global"
            else:
                if all(counts[rid] >= per_region for rid, _ in maps.values()) and (phase != "initial" or global_added >= global_count):
                    break
                continue
            sid = upsert_surface(conn, domain, domain, "website", f"tranco-{phase}", region_id, "ccTLD_or_global_rank_proxy", 2 if region_id != "global" else 1, rank)
            if not sid:
                continue
            eid = upsert_evidence(
                conn, sid, "Tranco", source_url, "popularity_seed",
                f"Domain appears at global Tranco rank {rank}; regional assignment is a ccTLD proxy when applicable.",
                f"{rank},{domain}", 3 if rank <= 10000 else 2,
            )
            conn.execute("UPDATE surface_regions SET evidence_id=? WHERE surface_id=? AND region_id=?", (eid, sid, region_id))
            if region_id == "global":
                global_added += 1
            else:
                counts[region_id] += 1
            added += 1
            conn.commit()
            if added % 100 == 0:
                journal("tranco_progress", phase=phase, added=added, counts=dict(counts))
    finally:
        if zf:
            zf.close()
    journal("tranco_ingested", phase=phase, added=added, counts=dict(counts), global_added=global_added)
    conn.close()


def ingest_curated(path: Path) -> None:
    """Ingest manually verified, profile-specific source candidates."""
    conn = connect()
    items = json.loads(path.read_text(encoding="utf-8"))
    added = 0
    for item in items:
        sid = upsert_surface(
            conn,
            item["url"],
            item["name"],
            "website",
            "curated-profile-research",
            item["region"],
            "serves_or_located_in",
            4,
            None,
            item["name"],
            item["claim"],
            item["category"],
        )
        if not sid:
            continue
        eid = upsert_evidence(
            conn,
            sid,
            item.get("source_name", "Official surface research"),
            item.get("source_url", item["url"]),
            "curated_profile_opportunity",
            item["claim"],
            item.get("evidence_excerpt", item["claim"]),
            int(item.get("confidence", 4)),
        )
        for facet in item.get("facets", []):
            link_facet(conn, sid, facet, "curated_relevance", 4, eid)
        conn.commit()
        added += 1
    journal("curated_ingested", file=str(path), added=added)
    conn.close()


def http_json(url: str, timeout: int = 30) -> Any:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.load(resp)


def fetch_apple(phase: str, per_chart: int, per_term: int) -> None:
    conn = connect()
    countries = APPLE_INITIAL if phase == "initial" else APPLE_EXPANSION
    terms = INITIAL_TERMS if phase == "initial" else EXPANSION_TERMS
    endpoint_count = 0
    surface_count = 0
    for country, region_id in countries.items():
        for chart in ("top-free", "top-paid"):
            url = f"https://rss.marketingtools.apple.com/api/v2/{country}/apps/{chart}/{per_chart}/apps.json"
            try:
                data = http_json(url)
                for rank, item in enumerate(data.get("feed", {}).get("results", []), 1):
                    app_url = item.get("url")
                    if not app_url:
                        continue
                    genres = ", ".join(g.get("name", "") for g in item.get("genres", []))
                    sid = upsert_surface(conn, app_url, item.get("name", ""), "app", f"apple-{chart}", region_id, "chart_market", 4, rank, item.get("name"), genres, genres)
                    if sid:
                        upsert_evidence(conn, sid, "Apple Marketing Tools", url, "regional_app_chart", f"Rank {rank} in {chart} apps for {country}.", item.get("name"), 4)
                        surface_count += 1
                conn.commit()
                endpoint_count += 1
                journal("apple_endpoint", phase=phase, country=country, chart=chart, results=len(data.get("feed", {}).get("results", [])))
            except Exception as exc:  # noqa: BLE001
                journal("apple_error", phase=phase, endpoint=url, error=repr(exc))
        for facet_id, term in terms.items():
            params = urllib.parse.urlencode({"term": term, "country": country, "entity": "software", "limit": per_term})
            url = "https://itunes.apple.com/search?" + params
            try:
                data = http_json(url)
                for rank, item in enumerate(data.get("results", []), 1):
                    app_url = item.get("trackViewUrl")
                    if not app_url:
                        continue
                    desc = re.sub(r"\s+", " ", item.get("description", ""))[:1200]
                    category = item.get("primaryGenreName") or "app"
                    sid = upsert_surface(conn, app_url, item.get("trackName", ""), "app", "apple-interest-search", region_id, "search_market", 3, rank, item.get("trackName"), desc, category)
                    if not sid:
                        continue
                    eid = upsert_evidence(conn, sid, "Apple Search API", url, "facet_search_result", f"Returned for {term!r} in {country} at position {rank}.", item.get("trackName"), 3)
                    link_facet(conn, sid, facet_id, "search_match", 3, eid)
                    seller_url = item.get("sellerUrl")
                    if seller_url:
                        wsid = upsert_surface(conn, seller_url, item.get("sellerName", ""), "website", "apple-seller-url", region_id, "serves_market", 2, None, item.get("sellerName"), desc[:400], category)
                        if wsid:
                            weid = upsert_evidence(conn, wsid, "Apple Search API", url, "official_app_seller_site", f"Seller URL for app {item.get('trackName','')} returned for facet query {term!r}.", seller_url, 3)
                            link_facet(conn, wsid, facet_id, "app_ecosystem_match", 3, weid)
                    surface_count += 1
                conn.commit()
                endpoint_count += 1
                journal("apple_interest_endpoint", phase=phase, country=country, facet=facet_id, results=len(data.get("results", [])))
            except Exception as exc:  # noqa: BLE001
                journal("apple_error", phase=phase, endpoint=url, error=repr(exc))
    journal("apple_ingested", phase=phase, endpoints=endpoint_count, surfaces_seen=surface_count)
    conn.close()


def wikidata_query(qid: str, mode: str, limit: int) -> str:
    if mode == "country":
        location_clause = f"?item wdt:P17 wd:{qid} ."
    else:
        location_clause = f"?item wdt:P131* wd:{qid} ."
    return f"""
SELECT DISTINCT ?item ?itemLabel ?website ?typeLabel WHERE {{
  {location_clause}
  ?item wdt:P856 ?website .
  OPTIONAL {{ ?item wdt:P31 ?type . }}
  SERVICE wikibase:label {{ bd:serviceParam wikibase:language "en,ja,ar,fr,de,es,pt,ko". }}
}} LIMIT {limit}
"""


def fetch_wikidata(phase: str, limit: int) -> None:
    conn = connect()
    regions = WIKIDATA_INITIAL if phase == "initial" else WIKIDATA_EXPANSION
    total = 0
    for region_id, (qid, mode) in regions.items():
        query = wikidata_query(qid, mode, limit)
        url = "https://query.wikidata.org/sparql?" + urllib.parse.urlencode({"query": query, "format": "json"})
        try:
            data = http_json(url, timeout=60)
            rows = data.get("results", {}).get("bindings", [])
            for row in rows:
                website = row.get("website", {}).get("value")
                if not website:
                    continue
                name = row.get("itemLabel", {}).get("value", website)
                type_label = row.get("typeLabel", {}).get("value", "organization_or_place")
                item_url = row.get("item", {}).get("value", "")
                sid = upsert_surface(conn, website, name, "website", "wikidata", region_id, "located_or_based_in", 3, None, name, type_label, type_label)
                if sid:
                    upsert_evidence(conn, sid, "Wikidata", item_url or url, "regional_official_website", f"Wikidata records this official website for an entity associated with {region_id}.", f"{name} — {type_label}", 3)
                    total += 1
                conn.commit()
            journal("wikidata_region", phase=phase, region=region_id, rows=len(rows))
        except Exception as exc:  # noqa: BLE001
            journal("wikidata_error", phase=phase, region=region_id, error=repr(exc))
    journal("wikidata_ingested", phase=phase, surfaces_seen=total)
    conn.close()


def fetch_overpass(region_keys: list[str], limit: int) -> None:
    """Harvest local official websites from OpenStreetMap website tags."""
    conn = connect()
    endpoint = "https://overpass-api.de/api/interpreter"
    total = 0
    for key in region_keys:
        if key not in OVERPASS_REGIONS:
            journal("overpass_error", region=key, error="unknown region key")
            continue
        region_id, bbox = OVERPASS_REGIONS[key]
        south, west, north, east = bbox
        query = f"""[out:json][timeout:90];
(
  nwr[\"website\"]({south},{west},{north},{east});
  nwr[\"contact:website\"]({south},{west},{north},{east});
);
out tags center {limit};"""
        data = urllib.parse.urlencode({"data": query}).encode("utf-8")
        req = urllib.request.Request(endpoint, data=data, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                payload = json.load(resp)
            rows = payload.get("elements", [])
            added = 0
            for item in rows:
                tags = item.get("tags", {})
                website = tags.get("website") or tags.get("contact:website")
                if not website:
                    continue
                name = tags.get("name:en") or tags.get("name") or tags.get("brand") or website
                category_bits = [tags.get(k, "") for k in ("amenity", "tourism", "leisure", "sport", "shop", "club", "office", "healthcare")]
                description = " | ".join(f"{k}={tags[k]}" for k in ("amenity", "tourism", "leisure", "sport", "shop", "club", "office", "healthcare") if tags.get(k))
                osm_url = f"https://www.openstreetmap.org/{item.get('type','node')}/{item.get('id')}"
                inferred_category, facets = classify_text(" ".join([name, description, " ".join(category_bits)]))
                if tags.get("sport") == "tennis":
                    inferred_category, facets = "tennis", list(dict.fromkeys(facets + ["tennis"]))
                sid = upsert_surface(conn, website, name, "website", "openstreetmap", region_id, "located_in", 4, None, name, description, inferred_category)
                if not sid:
                    continue
                eid = upsert_evidence(conn, sid, "OpenStreetMap", osm_url, "local_official_website_tag", f"An OSM feature inside {key} supplies this website tag.", description or name, 3)
                conn.execute("UPDATE surface_regions SET evidence_id=? WHERE surface_id=? AND region_id=?", (eid, sid, region_id))
                for facet in facets:
                    link_facet(conn, sid, facet, "local_tag_match", 3, eid)
                conn.commit()
                added += 1
                total += 1
            journal("overpass_region", region=key, returned=len(rows), added=added)
        except Exception as exc:  # noqa: BLE001
            journal("overpass_error", region=key, error=repr(exc))
    journal("overpass_ingested", regions=region_keys, surfaces_seen=total)
    conn.close()


def facet_keyword_match(facet_id: str, text: str) -> bool:
    lowered = " " + html.unescape(text or "").lower() + " "
    return any(keyword.lower() in lowered for keyword in FACET_KEYWORDS.get(facet_id, []))


def clean_facet_edges() -> None:
    """Remove search-result inheritance that is not supported by surface text."""
    conn = connect()
    # The hand-reviewed profile pack is authoritative for applicability.  A
    # surface may also have entered through a broad chart/search source; do not
    # let those lower-confidence edges pollute the curated profile assignment.
    curated_removed = conn.execute(
        "DELETE FROM surface_facets WHERE surface_id IN "
        "(SELECT id FROM surfaces WHERE source_kind LIKE '%curated-profile-research%') "
        "AND relation!='curated_relevance'"
    ).rowcount
    rows = conn.execute(
        "SELECT sf.surface_id,sf.facet_id,sf.relation,s.domain,s.name,s.title,s.description,s.category "
        "FROM surface_facets sf JOIN surfaces s ON s.id=sf.surface_id "
        "WHERE sf.relation IN ('search_match','app_ecosystem_match')"
    ).fetchall()
    removed = 0
    for row in rows:
        text = " ".join(filter(None, [row["domain"], row["name"], row["title"], row["description"], row["category"]]))
        unsupported = not facet_keyword_match(row["facet_id"], text)
        generic_inheritance = row["relation"] == "app_ecosystem_match" and row["domain"] in GENERIC_SELLER_DOMAINS
        if unsupported or generic_inheritance:
            conn.execute(
                "DELETE FROM surface_facets WHERE surface_id=? AND facet_id=? AND relation=?",
                (row["surface_id"], row["facet_id"], row["relation"]),
            )
            removed += 1
    # Add explicit cross-facet edges only where the current surface text supports them.
    candidates = conn.execute("SELECT id,domain,name,title,description,category,source_kind FROM surfaces").fetchall()
    added = 0
    for row in candidates:
        if "curated-profile-research" in (row["source_kind"] or ""):
            continue
        text = " ".join(filter(None, [row["domain"], row["name"], row["title"], row["description"], row["category"]]))
        for facet in ("long_computer_hours", "introvert"):
            if facet_keyword_match(facet, text):
                link_facet(conn, row["id"], facet, "explicit_text_match", 3)
                added += 1
    conn.execute("DELETE FROM intent_facets")
    valid_categories = tuple(INTENT_SPECS)
    stale_sql = (
        "SELECT i.id FROM intent_templates i JOIN surfaces s ON s.id=i.surface_id "
        "WHERE s.category IN (%s) AND i.category!=s.category" % ",".join("?" for _ in valid_categories)
    )
    conn.execute(f"DELETE FROM architecture_observations WHERE intent_id IN ({stale_sql})", valid_categories)
    conn.execute(f"DELETE FROM intent_regions WHERE intent_id IN ({stale_sql})", valid_categories)
    conn.execute(f"DELETE FROM intent_templates WHERE id IN ({stale_sql})", valid_categories)
    conn.commit()
    journal("facet_edges_cleaned", removed=removed, curated_removed=curated_removed, added=added)
    conn.close()


class MetaParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.in_title = False
        self.title_parts: list[str] = []
        self.description = ""
        self.lang = ""

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        data = {k.lower(): v or "" for k, v in attrs}
        if tag.lower() == "title":
            self.in_title = True
        elif tag.lower() == "html":
            self.lang = data.get("lang", "")[:20]
        elif tag.lower() == "meta":
            key = (data.get("name") or data.get("property") or "").lower()
            if key in ("description", "og:description", "twitter:description") and not self.description:
                self.description = data.get("content", "")[:1500]

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() == "title":
            self.in_title = False

    def handle_data(self, data: str) -> None:
        if self.in_title:
            self.title_parts.append(data)

    @property
    def title(self) -> str:
        return re.sub(r"\s+", " ", " ".join(self.title_parts)).strip()[:500]


def fetch_homepage(url: str) -> dict[str, Any]:
    candidates = [url]
    if url.startswith("https://"):
        candidates.append("http://" + url[len("https://"):])
    ctx = ssl.create_default_context()
    for candidate in candidates:
        try:
            req = urllib.request.Request(candidate, headers={"User-Agent": USER_AGENT, "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1", "Range": "bytes=0-262143"})
            with urllib.request.urlopen(req, timeout=8, context=ctx) as resp:
                status = getattr(resp, "status", 200)
                content_type = resp.headers.get("Content-Type", "")
                body = resp.read(262144)
                text = body.decode(resp.headers.get_content_charset() or "utf-8", errors="replace")
                parser = MetaParser()
                if "html" in content_type.lower() or "<html" in text[:2000].lower():
                    parser.feed(text)
                return {
                    "status": "verified",
                    "http_status": status,
                    "live_url": resp.geturl(),
                    "title": parser.title,
                    "description": re.sub(r"\s+", " ", html.unescape(parser.description)).strip(),
                    "language": parser.lang,
                    "content_hash": hashlib.sha256(body).hexdigest(),
                    "content_type": content_type,
                }
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403, 406, 429, 451):
                return {"status": "blocked", "http_status": exc.code, "live_url": candidate, "error": str(exc)}
            last = {"status": "failed", "http_status": exc.code, "live_url": candidate, "error": str(exc)}
        except Exception as exc:  # noqa: BLE001
            last = {"status": "failed", "http_status": None, "live_url": candidate, "error": repr(exc)}
    return last


def classify_text(text: str) -> tuple[str | None, list[str]]:
    lowered = " " + html.unescape(text or "").lower() + " "
    matches: list[tuple[str, str]] = []
    for category, facet, keywords in CATEGORY_RULES:
        if category == "walking_fitness" and ("walking dead" in lowered or "ウォーキング・デッド" in lowered):
            continue
        if any(k.lower() in lowered for k in keywords):
            matches.append((category, facet))
    if not matches:
        return None, []
    # More specific rules are ordered first.
    category = matches[0][0]
    facets = [facet for _, facet in matches if facet]
    return category, list(dict.fromkeys(facets))


def update_first_milestone(conn: sqlite3.Connection) -> None:
    if get_meta(conn, "first_1000_researched_at"):
        return
    count = conn.execute("SELECT COUNT(DISTINCT domain) FROM surfaces WHERE surface_type='website' AND researched_at IS NOT NULL").fetchone()[0]
    if count >= 1000:
        set_meta(conn, "first_1000_researched_at", utcnow())
        conn.commit()
        journal("first_1000_researched", count=count)


def inspect_websites(limit: int, workers: int, retry_failed: bool = False, source_kind: str | None = None) -> None:
    conn = connect()
    where = "surface_type='website' AND researched_at IS NULL"
    if retry_failed:
        where = "surface_type='website' AND (researched_at IS NULL OR status='failed')"
    params: list[Any] = []
    if source_kind:
        where += " AND source_kind LIKE ?"
        params.append(f"%{source_kind}%")
    params.append(limit)
    rows = conn.execute(f"SELECT id,canonical_url,domain,name,description,category,source_kind FROM surfaces WHERE {where} ORDER BY COALESCE(popularity_rank,999999999),created_at LIMIT ?", params).fetchall()
    if not rows:
        print("No queued websites.")
        return
    completed = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {pool.submit(fetch_homepage, row["canonical_url"]): dict(row) for row in rows}
        for future in concurrent.futures.as_completed(futures):
            row = futures[future]
            try:
                result = future.result()
            except Exception as exc:  # noqa: BLE001
                result = {"status": "failed", "error": repr(exc), "http_status": None, "live_url": row["canonical_url"]}
            combined = " ".join(filter(None, [row.get("domain"), row.get("name"), row.get("description"), row.get("category"), result.get("title"), result.get("description")]))
            category, facets = classify_text(combined)
            status = result.get("status", "failed")
            confidence = 4 if status == "verified" else 2 if status == "blocked" else 1
            feasibility = 58 if status == "verified" else 35 if status == "blocked" else 15
            category_for_update = row.get("category") if "curated-profile-research" in (row.get("source_kind") or "") else category
            conn.execute(
                "UPDATE surfaces SET status=?,http_status=?,live_url=?,title=COALESCE(NULLIF(?,''),title),description=COALESCE(NULLIF(?,''),description),"
                "language=COALESCE(NULLIF(?,''),language),category=COALESCE(?,category),access_observation=?,execution_feasibility=?,evidence_confidence=?,"
                "freshness_class=?,next_check_at=?,researched_at=?,updated_at=? WHERE id=?",
                (status, result.get("http_status"), result.get("live_url"), result.get("title", ""), result.get("description", ""), result.get("language", ""), category_for_update,
                 "public_homepage" if status == "verified" else "blocked_or_unavailable", feasibility, confidence * 20,
                 "site_change" if status == "verified" else "retry_policy", future_iso(30 if status == "verified" else 14), utcnow(), utcnow(), row["id"]),
            )
            eid = upsert_evidence(
                conn, row["id"], "Live homepage inspection", result.get("live_url") or row["canonical_url"], "surface_reachability",
                f"Homepage inspection status: {status}; HTTP status: {result.get('http_status')}.",
                " — ".join(filter(None, [result.get("title", ""), result.get("description", "")]))[:1800] or result.get("error"), confidence,
                result.get("content_hash"),
            )
            for facet in facets:
                link_facet(conn, row["id"], facet, "content_match", 3 if status == "verified" else 2, eid)
            conn.commit()
            completed += 1
            if completed % 25 == 0:
                update_first_milestone(conn)
                journal("inspection_progress", completed=completed, requested=len(rows))
                checkpoint(conn, f"inspect:{completed}/{len(rows)}", write_files=False)
    update_first_milestone(conn)
    journal("inspection_batch_complete", completed=completed)
    conn.close()


def infer_action_capability(category: str, status: str) -> tuple[str, int, int, str, str]:
    spec = INTENT_SPECS.get(category)
    if not spec:
        return "notify_only", 35, 35, "unknown", "none"
    action = spec[1]
    if status != "verified":
        return "notify_or_handoff", 30, 45, "unknown", "unknown"
    if category in ("finance", "health_ergonomics"):
        return action, 45, 55, "official_source_required", "confirmation_required"
    return action, 60, 68, "public_homepage_only", "release_or_cancel_if_supported"


def derive_intents(limit: int | None = None) -> None:
    conn = connect()
    query = "SELECT s.*, sr.region_id FROM surfaces s LEFT JOIN surface_regions sr ON sr.surface_id=s.id ORDER BY s.researched_at IS NULL, COALESCE(s.popularity_rank,999999999)"
    params: list[Any] = []
    if limit:
        query += " LIMIT ?"
        params.append(limit)
    rows = conn.execute(query, params).fetchall()
    created = 0
    for row in rows:
        category = row["category"]
        if category not in INTENT_SPECS:
            inferred_category, inferred_facets = classify_text(" ".join(filter(None, [row["domain"], row["name"], row["title"], row["description"], category])))
            category = inferred_category or GENRE_TO_CATEGORY.get((category or "").split(",", 1)[0].strip().lower())
            if not category or category not in INTENT_SPECS:
                continue
            conn.execute("UPDATE surfaces SET category=?,updated_at=? WHERE id=?", (category, utcnow(), row["id"]))
            for facet in inferred_facets:
                link_facet(conn, row["id"], facet, "category_normalization", 2)
        event, default_action, base_window, verification = INTENT_SPECS[category]
        facets = [r[0] for r in conn.execute("SELECT DISTINCT facet_id FROM surface_facets WHERE surface_id=? ORDER BY confidence DESC", (row["id"],)).fetchall()]
        if not facets:
            _, inferred = classify_text(" ".join(filter(None, [row["domain"], row["name"], row["title"], row["description"], category])))
            facets = inferred
            for facet in facets:
                link_facet(conn, row["id"], facet, "category_match", 2)
        region_id = row["region_id"] or "global"
        action, action_score, feasibility, observation, compensation = infer_action_capability(category, row["status"])
        name = row["name"] or row["title"] or row["domain"]
        facet_phrase = ", ".join(f.replace("_", " ") for f in facets[:3]) or category.replace("_", " ")
        wording = f"When {name} shows that {event}, check my region, timing, budget, eligibility, and {facet_phrase} constraints; {action.replace('_',' ')}, require confirmation at the commitment boundary, and preserve provider proof."
        audience = min(95, 45 + (12 if row["region_id"] else 0) + 8 * min(4, len(facets)))
        evidence_row = conn.execute("SELECT MAX(confidence) FROM evidence WHERE surface_id=?", (row["id"],)).fetchone()
        source_evidence_conf = int((evidence_row[0] or 0) * 20)
        evidence_conf = max(row["evidence_confidence"] or 0, source_evidence_conf, 60 if row["researched_at"] else 35)
        risk = 20 if category in ("finance", "health_ergonomics", "appointments_admin") else 8 if "hold" in action or "cart" in action else 3
        composite = round((base_window * 0.34 + audience * 0.24 + feasibility * 0.24 + evidence_conf * 0.18) - risk, 2)
        iid = stable_id(row["id"], category, region_id)
        now = utcnow()
        conn.execute(
            "INSERT INTO intent_templates(id,surface_id,region_id,category,user_wording,event,action_level,verification,hard_constraints,soft_preferences,observation_pattern,confirmation_boundary,reversibility,ambiguity_modes,compensation,window_fit,audience_relevance,execution_feasibility,evidence_confidence,risk_penalty,composite_score,status,created_at,updated_at,scoring_version) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(surface_id,category,region_id) DO UPDATE SET user_wording=excluded.user_wording,event=excluded.event,action_level=excluded.action_level,verification=excluded.verification,observation_pattern=excluded.observation_pattern,window_fit=excluded.window_fit,audience_relevance=excluded.audience_relevance,execution_feasibility=excluded.execution_feasibility,evidence_confidence=excluded.evidence_confidence,risk_penalty=excluded.risk_penalty,composite_score=excluded.composite_score,updated_at=excluded.updated_at,scoring_version=excluded.scoring_version",
            (iid, row["id"], region_id, category, wording, event, action, verification, "region; time; budget; eligibility; explicit exclusions", "quality; convenience; adjacency; novelty", observation,
             "before payment, legal submission, medical commitment, financial trade, cancellation, or public communication", "reversible_or_handoff", "stale state; conflicting candidate; price drift; duplicate effect; lost response; semantic mismatch", compensation,
             base_window, audience, feasibility, evidence_conf, risk, composite, "candidate", now, now, SCORING_VERSION),
        )
        pattern_id = stable_id("opportunity-pattern", category)
        conn.execute(
            "INSERT INTO surface_opportunity_patterns(surface_id,pattern_id,confidence,rationale) VALUES(?,?,?,?) "
            "ON CONFLICT(surface_id,pattern_id) DO UPDATE SET confidence=excluded.confidence,rationale=excluded.rationale",
            (row["id"], pattern_id, min(100, evidence_conf), "Observed category and source evidence support this reusable state-change pattern."),
        )
        conn.execute(
            "INSERT INTO intent_regions(intent_id,region_id,relation,confidence) VALUES(?,?,?,?) "
            "ON CONFLICT(intent_id,region_id,relation) DO UPDATE SET confidence=excluded.confidence",
            (iid, region_id, "applicable_in", 80 if row["region_id"] else 50),
        )
        conn.execute(
            "INSERT INTO action_capabilities(id,surface_id,observation_level,maximum_action,execution_feasibility,status,provider_verification_required,evidence_confidence,observed_at,next_check_at) "
            "VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(surface_id) DO UPDATE SET observation_level=excluded.observation_level,maximum_action=excluded.maximum_action,"
            "execution_feasibility=excluded.execution_feasibility,status=excluded.status,provider_verification_required=excluded.provider_verification_required,"
            "evidence_confidence=excluded.evidence_confidence,observed_at=excluded.observed_at,next_check_at=excluded.next_check_at",
            (stable_id("capability", row["id"]), row["id"], observation, action, feasibility,
             "observed" if row["status"] == "verified" else "unknown_or_constrained", 1, evidence_conf, now, future_iso(30 if row["status"] == "verified" else 14)),
        )
        for facet in facets:
            conn.execute(
                "INSERT INTO intent_facets(intent_id,facet_id,relevance,rationale) VALUES(?,?,?,?) ON CONFLICT(intent_id,facet_id) DO UPDATE SET relevance=excluded.relevance,rationale=excluded.rationale",
                (iid, facet, 80, f"Surface content or source query links this intent to {facet}."),
            )
        conn.execute(
            "UPDATE surfaces SET action_capability=?,window_fit=?,audience_relevance=?,execution_feasibility=?,risk_penalty=?,updated_at=? WHERE id=?",
            (action, base_window, audience, feasibility, risk, now, row["id"]),
        )
        conn.commit()
        created += 1
        if created % 100 == 0:
            journal("intent_derivation_progress", created=created)
    journal("intents_derived", created=created)
    conn.close()


def model_architecture(limit: int) -> None:
    conn = connect()
    rows = conn.execute(
        "SELECT i.*,s.name,s.domain,s.status AS surface_status,s.access_observation FROM intent_templates i JOIN surfaces s ON s.id=i.surface_id ORDER BY i.composite_score DESC LIMIT ?",
        (limit,),
    ).fetchall()
    for row in rows:
        trace = {
            "source_event": row["event"],
            "observation": row["observation_pattern"],
            "qualification": ["fresh provider state", "hard constraints", "eligibility", "budget", "calendar/location when relevant"],
            "authorization": row["confirmation_boundary"],
            "effect": row["action_level"],
            "verification": row["verification"],
            "ambiguous_effect": "mark Unknown; reconcile against provider; never repeat consequence blindly",
            "receipt": "append evidence and provider confirmation",
            "compensation": row["compensation"],
        }
        failure_modes = row["ambiguity_modes"] + "; provider access remains " + (row["access_observation"] or "unknown")
        oid = stable_id("architecture", row["id"])
        conn.execute(
            "INSERT INTO architecture_observations(id,intent_id,trace_json,failure_modes,provider_specific,created_at) VALUES(?,?,?,?,?,?) "
            "ON CONFLICT(id) DO UPDATE SET trace_json=excluded.trace_json,failure_modes=excluded.failure_modes,provider_specific=excluded.provider_specific,created_at=excluded.created_at",
            (oid, row["id"], json.dumps(trace, ensure_ascii=False), failure_modes, f"Actual API, terms, authentication, hold semantics, and provider proof for {row['domain']} require provider-specific verification.", utcnow()),
        )
        conn.execute("UPDATE surfaces SET deep_reviewed_at=?,updated_at=? WHERE id=(SELECT surface_id FROM intent_templates WHERE id=?)", (utcnow(), utcnow(), row["id"]))
        conn.commit()
    journal("architecture_modelled", count=len(rows))
    conn.close()


def scalar(conn: sqlite3.Connection, sql: str, params: tuple[Any, ...] = ()) -> int:
    return int(conn.execute(sql, params).fetchone()[0] or 0)


def checkpoint(conn: sqlite3.Connection, resume_cursor: str, write_files: bool = True) -> dict[str, Any]:
    summary = {
        "at": utcnow(),
        "website_surfaces": scalar(conn, "SELECT COUNT(DISTINCT domain) FROM surfaces WHERE surface_type='website'"),
        "websites_researched": scalar(conn, "SELECT COUNT(DISTINCT domain) FROM surfaces WHERE surface_type='website' AND researched_at IS NOT NULL"),
        "websites_verified": scalar(conn, "SELECT COUNT(DISTINCT domain) FROM surfaces WHERE surface_type='website' AND status='verified'"),
        "websites_blocked": scalar(conn, "SELECT COUNT(DISTINCT domain) FROM surfaces WHERE surface_type='website' AND status='blocked'"),
        "apps": scalar(conn, "SELECT COUNT(*) FROM surfaces WHERE surface_type='app'"),
        "intents": scalar(conn, "SELECT COUNT(*) FROM intent_templates"),
        "evidence": scalar(conn, "SELECT COUNT(*) FROM evidence"),
        "regions": scalar(conn, "SELECT COUNT(DISTINCT region_id) FROM surface_regions"),
        "facets_linked": scalar(conn, "SELECT COUNT(DISTINCT facet_id) FROM surface_facets"),
        "architecture_traces": scalar(conn, "SELECT COUNT(*) FROM architecture_observations"),
        "deep_reviewed": scalar(conn, "SELECT COUNT(*) FROM surfaces WHERE deep_reviewed_at IS NOT NULL"),
        "resume_cursor": resume_cursor,
    }
    conn.execute("INSERT INTO checkpoints(created_at,summary_json,resume_cursor) VALUES(?,?,?)", (summary["at"], json.dumps(summary, sort_keys=True), resume_cursor))
    conn.commit()
    if write_files:
        seq = scalar(conn, "SELECT MAX(id) FROM checkpoints")
        path = CHECKPOINTS / f"checkpoint-{seq:04d}.md"
        lines = ["# Intent Atlas checkpoint", "", f"Created: {summary['at']}", "", f"Resume cursor: `{resume_cursor}`", ""]
        lines.extend(f"- {k.replace('_',' ').title()}: {v}" for k, v in summary.items() if k not in ("at", "resume_cursor"))
        tmp = path.with_suffix(".md.tmp")
        tmp.write_text("\n".join(lines) + "\n", encoding="utf-8")
        os.replace(tmp, path)
    return summary


def csv_export(conn: sqlite3.Connection, name: str, query: str, params: tuple[Any, ...] = ()) -> None:
    rows = conn.execute(query, params).fetchall()
    path = EXPORTS / name
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("w", newline="", encoding="utf-8") as f:
        if rows:
            writer = csv.writer(f)
            writer.writerow(rows[0].keys())
            writer.writerows([tuple(row) for row in rows])
    os.replace(tmp, path)


def export_all() -> None:
    conn = connect()
    csv_export(conn, "surfaces.csv", "SELECT * FROM surfaces ORDER BY surface_type,COALESCE(popularity_rank,999999999),domain")
    csv_export(conn, "intent_templates.csv", "SELECT i.*,s.name AS surface_name,s.domain,s.canonical_url FROM intent_templates i JOIN surfaces s ON s.id=i.surface_id ORDER BY composite_score DESC")
    csv_export(conn, "evidence.csv", "SELECT * FROM evidence ORDER BY retrieved_at,id")
    csv_export(conn, "facets.csv", "SELECT * FROM facets ORDER BY family,id")
    csv_export(conn, "facet_aliases.csv", "SELECT * FROM facet_aliases ORDER BY facet_id,locale,alias")
    csv_export(conn, "profiles.csv", "SELECT * FROM profiles ORDER BY id")
    csv_export(conn, "profile_facets.csv", "SELECT * FROM profile_facets ORDER BY profile_id,facet_id")
    csv_export(conn, "profile_regions.csv", "SELECT * FROM profile_regions ORDER BY profile_id,weight DESC,region_id")
    csv_export(conn, "applicability_edges.csv", "SELECT 'surface' AS edge_owner,surface_id AS owner_id,facet_id AS target_id,relation,confidence,evidence_id FROM surface_facets UNION ALL SELECT 'intent',intent_id,facet_id,'relevant_to',relevance,NULL FROM intent_facets ORDER BY edge_owner,owner_id,target_id")
    csv_export(conn, "intent_regions.csv", "SELECT * FROM intent_regions ORDER BY region_id,intent_id")
    csv_export(conn, "action_capabilities.csv", "SELECT a.*,s.domain,s.canonical_url FROM action_capabilities a JOIN surfaces s ON s.id=a.surface_id ORDER BY execution_feasibility DESC,evidence_confidence DESC")
    csv_export(conn, "architecture_traces.csv", "SELECT a.*,i.category,i.user_wording,s.domain,s.canonical_url FROM architecture_observations a JOIN intent_templates i ON i.id=a.intent_id JOIN surfaces s ON s.id=i.surface_id ORDER BY i.composite_score DESC")
    csv_export(
        conn,
        "opportunity_patterns.csv",
        "SELECT p.*,COUNT(DISTINCT sp.surface_id) AS surface_count,COUNT(DISTINCT i.id) AS intent_count,"
        "COUNT(DISTINCT i.region_id) AS region_count,ROUND(AVG(i.composite_score),2) AS average_score,"
        "ROUND(AVG(i.execution_feasibility),2) AS average_feasibility "
        "FROM opportunity_patterns p LEFT JOIN surface_opportunity_patterns sp ON sp.pattern_id=p.id "
        "LEFT JOIN intent_templates i ON i.surface_id=sp.surface_id AND i.category=p.category "
        "GROUP BY p.id ORDER BY intent_count DESC,average_score DESC",
    )
    csv_export(
        conn,
        "region_facet_matrix.csv",
        "SELECT r.id AS region_id,f.id AS facet_id,"
        "COUNT(DISTINCT CASE WHEN sf.facet_id IS NOT NULL THEN s.id END) AS surface_count,"
        "COUNT(DISTINCT CASE WHEN sf.facet_id IS NOT NULL AND s.status='verified' THEN s.id END) AS verified_surface_count "
        "FROM regions r CROSS JOIN facets f LEFT JOIN surface_regions sr ON sr.region_id=r.id "
        "LEFT JOIN surfaces s ON s.id=sr.surface_id LEFT JOIN surface_facets sf ON sf.surface_id=s.id AND sf.facet_id=f.id "
        "GROUP BY r.id,f.id ORDER BY r.id,surface_count DESC,f.id",
    )
    csv_export(
        conn,
        "rejected_or_constrained_surfaces.csv",
        "SELECT id,domain,canonical_url,source_kind,status,http_status,category,access_observation,"
        "CASE WHEN category IS NULL THEN 'no supported opportunity category' "
        "WHEN status='blocked' THEN 'provider blocked automated homepage access' "
        "WHEN status='failed' THEN 'homepage unavailable or inspection failed' ELSE 'manual constraint review' END AS reason "
        "FROM surfaces WHERE surface_type='website' AND researched_at IS NOT NULL "
        "AND (category IS NULL OR status IN ('blocked','failed')) ORDER BY status,domain",
    )
    excluded_provider_domains = ",".join("'" + d.replace("'", "''") + "'" for d in sorted(GENERIC_SELLER_DOMAINS))
    csv_export(
        conn,
        "provider_priorities.csv",
        "SELECT s.domain,COUNT(DISTINCT i.id) AS intent_count,COUNT(DISTINCT i.category) AS pattern_count,COUNT(DISTINCT sf.facet_id) AS facet_count,"
        "COUNT(DISTINCT i.region_id) AS region_count,ROUND(AVG(i.composite_score),2) AS average_score,"
        "MAX(i.execution_feasibility) AS best_feasibility,s.status,s.access_observation,s.canonical_url "
        "FROM intent_templates i JOIN surfaces s ON s.id=i.surface_id LEFT JOIN surface_facets sf ON sf.surface_id=s.id "
        f"WHERE s.surface_type='website' AND s.status='verified' AND s.domain NOT IN ({excluded_provider_domains}) "
        "GROUP BY s.domain ORDER BY (CASE WHEN s.source_kind LIKE '%curated-profile-research%' THEN 1 ELSE 0 END) DESC,"
        "facet_count DESC,region_count DESC,average_score DESC LIMIT 500",
    )

    summary = checkpoint(conn, "export-complete", write_files=True)
    candidates = conn.execute(
        "SELECT i.*,s.name,s.domain,s.canonical_url,s.surface_type,GROUP_CONCAT(DISTINCT f.facet_id) facets "
        "FROM intent_templates i JOIN surfaces s ON s.id=i.surface_id LEFT JOIN intent_facets f ON f.intent_id=i.id "
        "GROUP BY i.id HAVING SUM(CASE WHEN f.facet_id IN (%s) THEN 1 ELSE 0 END)>0 "
        "ORDER BY (CASE WHEN s.source_kind LIKE '%%curated-profile-research%%' THEN 1 ELSE 0 END) DESC,"
        "(CASE WHEN EXISTS (SELECT 1 FROM surface_regions srp WHERE srp.surface_id=i.surface_id "
        "AND srp.region_id=i.region_id AND srp.relation='serves_or_located_in') THEN 1 ELSE 0 END) DESC,"
        "(CASE WHEN s.surface_type='website' THEN 1 ELSE 0 END) DESC,i.evidence_confidence DESC,i.composite_score DESC LIMIT 5000" % ",".join("?" for _ in SEED_FACETS),
        tuple(SEED_FACETS),
    ).fetchall()
    top: list[sqlite3.Row] = []
    seen_surfaces: set[str] = set()
    seen_names: set[str] = set()
    category_quota: Counter[str] = Counter()
    region_quota: Counter[str] = Counter()

    def add_candidate(row: sqlite3.Row) -> bool:
        normalized_name = re.sub(r"[^a-z0-9]+", "", (row["name"] or row["domain"] or "").lower())
        if row["surface_id"] in seen_surfaces or normalized_name in seen_names:
            return False
        if row["surface_type"] == "website" and row["domain"] in GENERIC_SELLER_DOMAINS:
            return False
        if category_quota[row["category"]] >= 6 or region_quota[row["region_id"] or "global"] >= 8:
            return False
        top.append(row)
        seen_surfaces.add(row["surface_id"])
        seen_names.add(normalized_name)
        category_quota[row["category"]] += 1
        region_quota[row["region_id"] or "global"] += 1
        return True

    homepage_facets = ["tennis", "snowboarding", "doraemon_collector", "walking_dead_collector", "nomad", "walking", "back_pain", "long_computer_hours", "introvert", "structured_friendship"]
    for facet in homepage_facets:
        chosen = 0
        for row in candidates:
            if facet in (row["facets"] or "").split(",") and add_candidate(row):
                chosen += 1
                if chosen >= 2:
                    break
    for row in candidates:
        if len(top) >= 30:
            break
        add_candidate(row)
    cache_payload = [
        {"intent_id": row["id"], "surface_id": row["surface_id"], "region_id": row["region_id"], "score": row["composite_score"]}
        for row in top
    ]
    cache_fingerprint = stable_id("seed-persona-v1", SCHEMA_VERSION, SCORING_VERSION, *sorted(SEED_FACETS))
    conn.execute(
        "INSERT INTO recommendation_cache(cache_key,profile_id,request_fingerprint,result_json,atlas_schema_version,scoring_version,derived_at,invalidated_at) "
        "VALUES(?,?,?,?,?,?,?,NULL) ON CONFLICT(cache_key) DO UPDATE SET result_json=excluded.result_json,atlas_schema_version=excluded.atlas_schema_version,"
        "scoring_version=excluded.scoring_version,derived_at=excluded.derived_at,invalidated_at=NULL",
        (stable_id("recommendation-cache", cache_fingerprint), "seed-persona-v1", cache_fingerprint, json.dumps(cache_payload), SCHEMA_VERSION, SCORING_VERSION, utcnow()),
    )
    conn.commit()
    csv_export(conn, "recommendation_cache.csv", "SELECT * FROM recommendation_cache ORDER BY derived_at DESC")
    region_counts = conn.execute("SELECT region_id,COUNT(DISTINCT surface_id) n FROM surface_regions GROUP BY region_id ORDER BY n DESC").fetchall()
    facet_counts = conn.execute("SELECT facet_id,COUNT(DISTINCT surface_id) n FROM surface_facets GROUP BY facet_id ORDER BY n DESC").fetchall()
    category_counts = conn.execute("SELECT COALESCE(NULLIF(category,''),'unclassified') category,COUNT(*) n FROM surfaces GROUP BY COALESCE(NULLIF(category,''),'unclassified') ORDER BY n DESC LIMIT 30").fetchall()

    lines = [
        "# Intent Atlas — Current Research Summary", "",
        f"Generated: {summary['at']}", "",
        "## Durable corpus", "",
    ]
    lines.extend(f"- {k.replace('_',' ').title()}: {v}" for k, v in summary.items() if k not in ("at", "resume_cursor"))
    lines += ["", "## Region coverage", "", "| Region | Surfaces |", "|---|---:|"]
    lines.extend(f"| {r['region_id']} | {r['n']} |" for r in region_counts)
    lines += ["", "## Facet coverage", "", "| Facet | Surfaces |", "|---|---:|"]
    lines.extend(f"| {r['facet_id']} | {r['n']} |" for r in facet_counts)
    lines += ["", "## Surface categories", "", "| Category | Surfaces |", "|---|---:|"]
    lines.extend(f"| {r['category']} | {r['n']} |" for r in category_counts)
    lines += ["", "## Seed-persona homepage candidates", ""]
    for idx, row in enumerate(top, 1):
        lines += [
            f"### {idx}. {row['name'] or row['domain']}", "",
            f"- URL: {row['canonical_url']}",
            f"- Region: {row['region_id']}",
            f"- Facets: {row['facets'] or 'category-derived'}",
            f"- Category: {row['category']}",
            f"- Composite score: {row['composite_score']}",
            f"- Suggested intent: {row['user_wording']}",
            f"- Access caveat: observation/action permission remains `{row['observation_pattern']}` / `{row['action_level']}` until provider-specific verification.", "",
        ]
    lines += [
        "## Interpretation boundary", "",
        "This atlas is a discovery and architecture-research corpus. A live homepage, chart position, ccTLD, Wikidata association, or app-search match does not by itself prove that automated observation or action is permitted. Provider-specific terms, APIs, authentication, effect semantics, and proof must be verified before implementation.", "",
    ]
    path = ATLAS / "ATLAS_SUMMARY.md"
    tmp = path.with_suffix(".md.tmp")
    tmp.write_text("\n".join(lines), encoding="utf-8")
    os.replace(tmp, path)

    curated = conn.execute(
        "SELECT s.id,s.name,s.domain,s.canonical_url,s.category,s.status,sr.region_id,"
        "GROUP_CONCAT(DISTINCT sf.facet_id) facets,MAX(i.user_wording) user_wording,"
        "MAX(i.action_level) action_level,COUNT(DISTINCT e.id) evidence_count "
        "FROM surfaces s JOIN surface_regions sr ON sr.surface_id=s.id "
        "JOIN surface_facets sf ON sf.surface_id=s.id "
        "LEFT JOIN intent_templates i ON i.surface_id=s.id AND i.region_id=sr.region_id "
        "LEFT JOIN evidence e ON e.surface_id=s.id "
        "WHERE s.source_kind LIKE '%curated-profile-research%' AND sr.relation='serves_or_located_in' "
        "GROUP BY s.id,sr.region_id ORDER BY sf.facet_id,sr.region_id,s.name"
    ).fetchall()
    profile_lines = [
        "# Seed Persona Opportunity Pack", "",
        f"Generated: {summary['at']}", "",
        "These are the hand-reviewed sources closest to the supplied profile. They are candidates, not claims that unattended action is supported.", "",
    ]
    for row in curated:
        profile_lines += [
            f"## {row['name'] or row['domain']}", "",
            f"- Website: {row['canonical_url']}",
            f"- Region: {row['region_id']}",
            f"- Facets: {row['facets']}",
            f"- Opportunity class: {row['category']}",
            f"- Research status: {row['status']} ({row['evidence_count']} evidence records)",
            f"- Possible action: {row['action_level'] or 'notify_or_handoff'}",
            f"- Intent: {row['user_wording'] or 'Provider-specific intent modelling pending'}", "",
        ]
    profile_path = ATLAS / "PROFILE_PACKS.md"
    profile_tmp = profile_path.with_suffix(".md.tmp")
    profile_tmp.write_text("\n".join(profile_lines), encoding="utf-8")
    os.replace(profile_tmp, profile_path)

    source_mix = conn.execute(
        "SELECT source_kind,COUNT(*) n,SUM(CASE WHEN researched_at IS NOT NULL THEN 1 ELSE 0 END) researched "
        "FROM surfaces WHERE surface_type='website' GROUP BY source_kind ORDER BY n DESC"
    ).fetchall()
    pattern_counts = conn.execute(
        "SELECT category,COUNT(*) n,ROUND(AVG(composite_score),1) avg_score,"
        "COUNT(DISTINCT region_id) regions FROM intent_templates GROUP BY category ORDER BY n DESC"
    ).fetchall()
    capability_counts = conn.execute(
        "SELECT observation_level,maximum_action,COUNT(*) n FROM action_capabilities GROUP BY observation_level,maximum_action ORDER BY n DESC"
    ).fetchall()
    architecture_lines = [
        "# Architecture Findings", "", f"Generated: {summary['at']}", "",
        "## What the corpus implies", "",
        "- The reusable unit is an opportunity pattern, while website, region, and profile facets remain evidence-backed applicability edges.",
        "- Discovery confidence must stay separate from execution capability. A reachable homepage proves observability only at the public-page level.",
        "- Every consequential action needs a fresh provider read, explicit confirmation boundary, idempotency protection, verification receipt, and Unknown-state reconciliation.",
        "- Region should be a composable facet, not the root taxonomy; the same provider can serve a location, a fandom, a workstyle, and a mobility context.",
        "- Sensitive facets are stored as explicit research facets only; this corpus does not infer health, religion, finances, or family status into a user profile.", "",
        "## Recommended product boundary", "",
        "The MVP should ask for explicit regions, interests, constraints, and action comfort; match that small profile against the cached atlas; and show evidence-backed intent templates. Google history can remain an optional later enrichment path, not an onboarding dependency.", "",
        "```text",
        "explicit profile + transient trip context",
        "  -> facet/region matcher",
        "  -> cached opportunity-pattern retrieval",
        "  -> evidence and freshness gate",
        "  -> provider observer",
        "  -> qualification policy",
        "  -> confirmation/authority gate",
        "  -> reversible effect or handoff",
        "  -> provider verification + receipt + reconciliation",
        "```", "",
        "Keep four boundaries separate: discovery may use broad public signals; recommendation requires applicability evidence; observation requires current provider access; execution requires provider-specific permission and proof. The corpus deliberately downgrades unverified surfaces to notification/handoff.", "",
        "## Source mix", "", "| Source provenance | Surfaces | Researched |", "|---|---:|---:|",
    ]
    architecture_lines.extend(f"| {r['source_kind']} | {r['n']} | {r['researched']} |" for r in source_mix)
    architecture_lines += ["", "## Reusable opportunity patterns", "", "| Category | Intents | Regions | Avg score |", "|---|---:|---:|---:|"]
    architecture_lines.extend(f"| {r['category']} | {r['n']} | {r['regions']} | {r['avg_score']} |" for r in pattern_counts)
    architecture_lines += ["", "## Observed capability ceiling", "", "| Observation | Maximum action | Surfaces |", "|---|---|---:|"]
    architecture_lines.extend(f"| {r['observation_level']} | {r['maximum_action']} | {r['n']} |" for r in capability_counts)
    architecture_lines += [
        "", "This distribution is the central implementation finding: useful discovery is plentiful, but most surfaces still lack provider-specific access proof. Build the matcher and monitoring/handoff path first; add transactional adapters only where official access, confirmation semantics, and effect verification are established.",
    ]
    architecture_lines += [
        "", "## Known limitations", "",
        "- Popularity signals are a triangulation of Tranco domain rank, Apple country charts/search, OpenStreetMap local tags, and curated official sources; they are not a single comparable DAU metric.",
        "- Wikidata SPARQL was rate-limited during this run; the failed requests remain in the durable event journal rather than being silently dropped.",
        "- Homepage inspection can miss JavaScript-rendered or authenticated inventory and cannot establish API permission, transactional semantics, or provider terms.",
        "- Literal keyword classifiers created false positives (notably Walking Dead versus walking); the final pass adds collision controls and preserves curated provenance.",
        "- Blocked and failed sites count as researched access outcomes, but never as verified executable providers.", "",
    ]
    findings_path = ATLAS / "ARCHITECTURE_FINDINGS.md"
    findings_tmp = findings_path.with_suffix(".md.tmp")
    findings_tmp.write_text("\n".join(architecture_lines), encoding="utf-8")
    os.replace(findings_tmp, findings_path)

    status_lines = ["# Intent Atlas status", "", f"Updated: {summary['at']}", ""]
    status_lines.extend(f"- {k}: {v}" for k, v in summary.items() if k not in ("at", "resume_cursor"))
    (EXPORTS / "status.md").write_text("\n".join(status_lines) + "\n", encoding="utf-8")
    journal("export_complete", **summary)
    conn.close()


def audit() -> int:
    conn = connect()
    integrity = conn.execute("PRAGMA integrity_check").fetchone()[0]
    started = dt.datetime.fromisoformat(get_meta(conn, "started_at") or utcnow())
    first_1000_raw = get_meta(conn, "first_1000_researched_at")
    first_elapsed = None
    if first_1000_raw:
        first_elapsed = (dt.datetime.fromisoformat(first_1000_raw) - started).total_seconds()
    researched = scalar(conn, "SELECT COUNT(DISTINCT domain) FROM surfaces WHERE surface_type='website' AND researched_at IS NOT NULL")
    required = 2000 if first_elapsed is not None and first_elapsed < 7200 else 1000
    verified_total = scalar(conn, "SELECT COUNT(DISTINCT domain) FROM surfaces WHERE surface_type='website' AND status='verified'")
    required_regions = ("india", "uae", "japan", "london", "nyc")
    region_verified_rows = conn.execute(
        "SELECT sr.region_id,COUNT(DISTINCT s.id) n FROM surface_regions sr JOIN surfaces s ON s.id=sr.surface_id "
        "WHERE sr.region_id IN (%s) AND s.status='verified' GROUP BY sr.region_id" % ",".join("?" for _ in required_regions),
        required_regions,
    ).fetchall()
    region_verified = {row["region_id"]: row["n"] for row in region_verified_rows}
    specialist = scalar(
        conn,
        "SELECT COUNT(DISTINCT domain) FROM surfaces WHERE surface_type='website' AND status='verified' "
        "AND (source_kind LIKE '%openstreetmap%' OR source_kind LIKE '%curated-profile-research%')",
    )
    specialist_ratio = specialist / verified_total if verified_total else 0
    curated_count = scalar(conn, "SELECT COUNT(*) FROM surfaces WHERE source_kind LIKE '%curated-profile-research%'")
    curated_with_two_evidence = scalar(
        conn,
        "SELECT COUNT(*) FROM (SELECT s.id FROM surfaces s JOIN evidence e ON e.surface_id=s.id "
        "WHERE s.source_kind LIKE '%curated-profile-research%' GROUP BY s.id HAVING COUNT(DISTINCT e.id)>=2)",
    )
    curated_polluted = scalar(
        conn,
        "SELECT COUNT(*) FROM surface_facets sf JOIN surfaces s ON s.id=sf.surface_id "
        "WHERE s.source_kind LIKE '%curated-profile-research%' AND sf.relation!='curated_relevance'",
    )
    collision_errors = scalar(
        conn,
        "SELECT COUNT(DISTINCT s.id) FROM surfaces s JOIN surface_facets sf ON sf.surface_id=s.id "
        "WHERE s.source_kind LIKE '%curated-profile-research%' AND ("
        "(sf.facet_id='walking_dead_collector' AND s.category!='walking_dead_collecting') OR "
        "(sf.facet_id='doraemon_collector' AND s.category!='doraemon_collecting') OR "
        "(sf.facet_id='snowboarding' AND s.category!='snow_sports') OR "
        "(sf.facet_id='tennis' AND s.category!='tennis'))",
    )
    headings: list[str] = []
    summary_path = ATLAS / "ATLAS_SUMMARY.md"
    if summary_path.exists():
        headings = re.findall(r"^### \d+\. (.+)$", summary_path.read_text(encoding="utf-8"), flags=re.M)
    featured_with_two_evidence = 0
    if headings:
        featured_with_two_evidence = scalar(
            conn,
            "SELECT COUNT(*) FROM (SELECT s.id FROM surfaces s JOIN evidence e ON e.surface_id=s.id "
            "WHERE s.name IN (%s) GROUP BY s.id HAVING COUNT(DISTINCT e.id)>=2)" % ",".join("?" for _ in headings),
            tuple(headings),
        )
    category_depth_rows = conn.execute(
        "SELECT region_id,COUNT(DISTINCT category) n FROM intent_templates WHERE region_id IN (%s) GROUP BY region_id" % ",".join("?" for _ in required_regions),
        required_regions,
    ).fetchall()
    category_depth = {row["region_id"]: row["n"] for row in category_depth_rows}
    profile_count = scalar(conn, "SELECT COUNT(*) FROM profiles")
    seed_profile_facet_count = scalar(conn, "SELECT COUNT(*) FROM profile_facets WHERE profile_id='seed-persona-v1'")
    live_cache_count = scalar(conn, "SELECT COUNT(*) FROM recommendation_cache WHERE invalidated_at IS NULL")
    expected_exports = (
        "surfaces.csv", "intent_templates.csv", "evidence.csv", "facets.csv", "applicability_edges.csv",
        "architecture_traces.csv", "opportunity_patterns.csv", "region_facet_matrix.csv",
        "rejected_or_constrained_surfaces.csv", "facet_aliases.csv", "profiles.csv", "profile_facets.csv",
        "profile_regions.csv", "intent_regions.csv", "action_capabilities.csv", "provider_priorities.csv",
        "recommendation_cache.csv", "status.md",
    )
    checks: list[tuple[str, bool, Any]] = [
        ("sqlite_integrity", integrity == "ok", integrity),
        ("researched_website_requirement", researched >= required, f"{researched}/{required}"),
        ("first_1000_recorded", first_1000_raw is not None, first_1000_raw),
        ("schema_version", get_meta(conn, "schema_version") == SCHEMA_VERSION and scalar(conn, "SELECT COUNT(*) FROM surfaces WHERE schema_version!=?", (SCHEMA_VERSION,)) == 0 and scalar(conn, "SELECT COUNT(*) FROM evidence WHERE schema_version!=?", (SCHEMA_VERSION,)) == 0, f"meta={get_meta(conn, 'schema_version')}; stale_surfaces={scalar(conn, 'SELECT COUNT(*) FROM surfaces WHERE schema_version!=?', (SCHEMA_VERSION,))}; stale_evidence={scalar(conn, 'SELECT COUNT(*) FROM evidence WHERE schema_version!=?', (SCHEMA_VERSION,))}"),
        ("evidence_present", scalar(conn, "SELECT COUNT(*) FROM evidence") >= researched, scalar(conn, "SELECT COUNT(*) FROM evidence")),
        ("intent_target", scalar(conn, "SELECT COUNT(*) FROM intent_templates") >= 600, scalar(conn, "SELECT COUNT(*) FROM intent_templates")),
        ("architecture_traces", scalar(conn, "SELECT COUNT(*) FROM architecture_observations") >= 100, scalar(conn, "SELECT COUNT(*) FROM architecture_observations")),
        ("deep_modelled", scalar(conn, "SELECT COUNT(*) FROM surfaces WHERE deep_reviewed_at IS NOT NULL") >= 100, scalar(conn, "SELECT COUNT(*) FROM surfaces WHERE deep_reviewed_at IS NOT NULL")),
        ("region_coverage", scalar(conn, "SELECT COUNT(DISTINCT region_id) FROM surface_regions") >= 5, scalar(conn, "SELECT COUNT(DISTINCT region_id) FROM surface_regions")),
        ("facet_coverage", scalar(conn, "SELECT COUNT(DISTINCT facet_id) FROM surface_facets") >= 20, scalar(conn, "SELECT COUNT(DISTINCT facet_id) FROM surface_facets")),
        ("seed_facets", scalar(conn, "SELECT COUNT(DISTINCT facet_id) FROM surface_facets WHERE facet_id IN (%s)" % ",".join("?" for _ in SEED_FACETS), tuple(SEED_FACETS)) == len(SEED_FACETS), scalar(conn, "SELECT COUNT(DISTINCT facet_id) FROM surface_facets WHERE facet_id IN (%s)" % ",".join("?" for _ in SEED_FACETS), tuple(SEED_FACETS))),
        ("initial_region_verified_depth", all(region_verified.get(r, 0) >= 50 for r in required_regions), json.dumps(region_verified, sort_keys=True)),
        ("initial_region_category_depth", all(category_depth.get(r, 0) >= 10 for r in required_regions), json.dumps(category_depth, sort_keys=True)),
        ("local_specialist_share", specialist_ratio >= 0.20, f"{specialist}/{verified_total} verified ({specialist_ratio:.1%})"),
        ("negative_controls_preserved", scalar(conn, "SELECT COUNT(*) FROM surfaces WHERE surface_type='website' AND researched_at IS NOT NULL AND category IS NULL") >= 30, scalar(conn, "SELECT COUNT(*) FROM surfaces WHERE surface_type='website' AND researched_at IS NOT NULL AND category IS NULL")),
        ("curated_profile_pack", curated_count >= 40 and curated_with_two_evidence == curated_count, f"{curated_count} surfaces; {curated_with_two_evidence} with >=2 evidence records"),
        ("curated_facet_provenance", curated_polluted == 0, f"{curated_polluted} non-curated edges"),
        ("known_keyword_collisions", collision_errors == 0, f"{collision_errors} category collisions"),
        ("opportunity_pattern_clusters", scalar(conn, "SELECT COUNT(DISTINCT category) FROM intent_templates") >= 15, scalar(conn, "SELECT COUNT(DISTINCT category) FROM intent_templates")),
        ("normalized_atlas_objects", scalar(conn, "SELECT COUNT(*) FROM opportunity_patterns") >= 20 and scalar(conn, "SELECT COUNT(*) FROM surface_opportunity_patterns") >= 600 and scalar(conn, "SELECT COUNT(*) FROM action_capabilities") >= 600, f"patterns={scalar(conn, 'SELECT COUNT(*) FROM opportunity_patterns')}; surface_edges={scalar(conn, 'SELECT COUNT(*) FROM surface_opportunity_patterns')}; capabilities={scalar(conn, 'SELECT COUNT(*) FROM action_capabilities')}"),
        ("research_once_profile_cache", profile_count >= 1 and seed_profile_facet_count == len(SEED_FACETS) and live_cache_count >= 1, f"profiles={profile_count}; seed_facets={seed_profile_facet_count}; caches={live_cache_count}"),
        ("sensitive_profile_consent", scalar(conn, "SELECT COUNT(*) FROM profile_facets pf JOIN facets f ON f.id=pf.facet_id WHERE f.sensitive=1 AND (pf.source!='explicit_user_brief' OR pf.approved!=1)") == 0, scalar(conn, "SELECT COUNT(*) FROM profile_facets pf JOIN facets f ON f.id=pf.facet_id WHERE f.sensitive=1 AND (pf.source!='explicit_user_brief' OR pf.approved!=1)")),
        ("freshness_attached", scalar(conn, "SELECT COUNT(*) FROM surfaces WHERE next_check_at IS NULL") == 0 and scalar(conn, "SELECT COUNT(*) FROM evidence WHERE next_check_at IS NULL") == 0, f"surface_missing={scalar(conn, 'SELECT COUNT(*) FROM surfaces WHERE next_check_at IS NULL')}; evidence_missing={scalar(conn, 'SELECT COUNT(*) FROM evidence WHERE next_check_at IS NULL')}"),
        ("provider_access_explicit", scalar(conn, "SELECT COUNT(*) FROM intent_templates WHERE observation_pattern IS NULL OR observation_pattern='' OR action_level IS NULL OR action_level=''") == 0, scalar(conn, "SELECT COUNT(*) FROM intent_templates WHERE observation_pattern IS NULL OR observation_pattern='' OR action_level IS NULL OR action_level=''")),
        ("homepage_candidates_unique", len(headings) == 30 and len(set(headings)) == 30, f"{len(headings)} headings; {len(set(headings))} unique"),
        ("featured_evidence_depth", featured_with_two_evidence == 30, f"{featured_with_two_evidence}/30 with >=2 evidence records"),
        ("durable_journal_and_checkpoints", EVENTS_PATH.exists() and scalar(conn, "SELECT COUNT(*) FROM checkpoints") >= 5, f"journal={EVENTS_PATH.exists()}; checkpoints={scalar(conn, 'SELECT COUNT(*) FROM checkpoints')}"),
        ("exports_exist", all((EXPORTS / n).exists() for n in expected_exports) and (ATLAS / "PROFILE_PACKS.md").exists() and (ATLAS / "ARCHITECTURE_FINDINGS.md").exists(), str(EXPORTS)),
    ]
    report = ["# Intent Atlas completion audit", "", f"Generated: {utcnow()}", "", f"First 1,000 elapsed seconds: {first_elapsed}", f"Required researched websites: {required}", "", "| Check | Result | Evidence |", "|---|---|---|"]
    for name, ok, evidence in checks:
        report.append(f"| {name} | {'PASS' if ok else 'FAIL'} | {str(evidence).replace('|','/')} |")
    report += ["", "Completion is proven only when every row passes. `blocked` or `failed` homepage inspections still count as researched surfaces because the access failure is recorded as evidence; they do not count as verified or executable providers.", ""]
    path = ATLAS / "COMPLETION_AUDIT.md"
    tmp = path.with_suffix(".md.tmp")
    tmp.write_text("\n".join(report), encoding="utf-8")
    os.replace(tmp, path)
    all_ok = all(ok for _, ok, _ in checks)
    if all_ok:
        set_meta(conn, "completed_at", utcnow())
        conn.commit()
        write_manifest(conn, "complete")
    print("\n".join(report))
    journal("audit", passed=all_ok, checks={name: ok for name, ok, _ in checks})
    conn.close()
    return 0 if all_ok else 1


def show_status() -> None:
    conn = connect()
    summary = checkpoint(conn, "status", write_files=False)
    print(json.dumps(summary, indent=2, sort_keys=True))
    conn.close()


def main() -> int:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("init")
    p = sub.add_parser("ingest-tranco")
    p.add_argument("--file", type=Path, required=True)
    p.add_argument("--phase", choices=("initial", "expansion"), required=True)
    p.add_argument("--per-region", type=int, default=250)
    p.add_argument("--global-count", type=int, default=300)
    p = sub.add_parser("ingest-curated")
    p.add_argument("--file", type=Path, required=True)
    p = sub.add_parser("fetch-apple")
    p.add_argument("--phase", choices=("initial", "expansion"), required=True)
    p.add_argument("--per-chart", type=int, default=100)
    p.add_argument("--per-term", type=int, default=50)
    p = sub.add_parser("fetch-wikidata")
    p.add_argument("--phase", choices=("initial", "expansion"), required=True)
    p.add_argument("--limit", type=int, default=300)
    p = sub.add_parser("fetch-overpass")
    p.add_argument("--regions", nargs="+", choices=tuple(OVERPASS_REGIONS), default=list(OVERPASS_REGIONS))
    p.add_argument("--limit", type=int, default=300)
    p = sub.add_parser("inspect")
    p.add_argument("--limit", type=int, default=1000)
    p.add_argument("--workers", type=int, default=20)
    p.add_argument("--retry-failed", action="store_true")
    p.add_argument("--source-kind")
    p = sub.add_parser("derive")
    p.add_argument("--limit", type=int)
    sub.add_parser("clean-facets")
    p = sub.add_parser("model-architecture")
    p.add_argument("--limit", type=int, default=100)
    sub.add_parser("export")
    sub.add_parser("status")
    sub.add_parser("audit")
    args = parser.parse_args()

    if args.cmd == "init":
        init_db()
    elif args.cmd == "ingest-tranco":
        ingest_tranco(args.file, args.phase, args.per_region, args.global_count)
    elif args.cmd == "ingest-curated":
        ingest_curated(args.file)
    elif args.cmd == "fetch-apple":
        fetch_apple(args.phase, args.per_chart, args.per_term)
    elif args.cmd == "fetch-wikidata":
        fetch_wikidata(args.phase, args.limit)
    elif args.cmd == "fetch-overpass":
        fetch_overpass(args.regions, args.limit)
    elif args.cmd == "inspect":
        inspect_websites(args.limit, args.workers, args.retry_failed, args.source_kind)
    elif args.cmd == "derive":
        derive_intents(args.limit)
    elif args.cmd == "clean-facets":
        clean_facet_edges()
    elif args.cmd == "model-architecture":
        model_architecture(args.limit)
    elif args.cmd == "export":
        export_all()
    elif args.cmd == "status":
        show_status()
    elif args.cmd == "audit":
        return audit()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
