"""Coalesced, adaptive, rate-governed website observation gateway.

This module is entirely in the untrusted observation plane.  It can fetch only
credential-free public resources through ``FetchTransport`` and can emit only
typed ``SiteObservation`` deliveries.  It cannot evaluate an intent, mint a
grant, reach a broker, or execute an effect.
"""

from __future__ import annotations

import json
import random
import sqlite3
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Callable, Mapping, Protocol
from urllib.parse import urlparse

from .canonical import canonical_json, isoformat, parse_time, stable_id, utc_now
from .database import connect
from .fetch_transport import (
    ChangeSignal,
    FetchRequest,
    FetchResponse,
    FetchTier,
    FetchTransport,
    content_change,
)
from .models import EvidenceRef, ObservationFact, SiteObservation


EventWindow = tuple[datetime, datetime]


@dataclass(frozen=True)
class ObservationKey:
    provider: str
    capability: str
    resource: str
    query_shape: str
    region: str
    channel: str = "web"

    def __post_init__(self) -> None:
        for name in ("provider", "capability", "resource", "region", "channel"):
            if not str(getattr(self, name)).strip():
                raise ValueError(f"observation key {name} must not be empty")
        parsed = urlparse(self.resource)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ValueError("observation resource must be an absolute HTTP(S) URL")
        if parsed.username is not None or parsed.password is not None:
            raise ValueError("observation resource must not contain credentials")

    @property
    def ref(self) -> str:
        return "/".join(
            (
                self.provider,
                self.capability,
                self.resource,
                self.query_shape,
                self.region,
                self.channel,
            )
        )

    @property
    def watch_id(self) -> str:
        return stable_id("watch", self)

    @property
    def source(self) -> str:
        parsed = urlparse(self.resource)
        return f"{parsed.scheme.lower()}://{parsed.netloc.lower()}"

    @classmethod
    def from_dict(cls, value: Mapping[str, object]) -> "ObservationKey":
        return cls(
            provider=str(value["provider"]),
            capability=str(value["capability"]),
            resource=str(value["resource"]),
            query_shape=str(value.get("query_shape") or ""),
            region=str(value["region"]),
            channel=str(value.get("channel") or "web"),
        )


@dataclass(frozen=True)
class WatchSchedule:
    """Persistable adaptive schedule; interval values are seconds."""

    base_interval: float
    min_interval: float
    max_interval: float
    current_interval: float
    next_due_at: datetime
    consecutive_no_change: int = 0

    def __post_init__(self) -> None:
        if not 0 < self.min_interval <= self.base_interval <= self.max_interval:
            raise ValueError("watch intervals must satisfy 0 < min <= base <= max")
        if not self.min_interval <= self.current_interval <= self.max_interval:
            raise ValueError("current watch interval is outside its bounds")
        if self.consecutive_no_change < 0:
            raise ValueError("consecutive_no_change must not be negative")
        _as_utc(self.next_due_at)

    @classmethod
    def initial(
        cls,
        now: datetime,
        *,
        base_interval: float,
        min_interval: float,
        max_interval: float,
    ) -> "WatchSchedule":
        return cls(
            base_interval=base_interval,
            min_interval=min_interval,
            max_interval=max_interval,
            current_interval=base_interval,
            next_due_at=_as_utc(now),
        )

    def after_unchanged(
        self,
        now: datetime,
        *,
        jitter_sample: float,
        jitter_fraction: float,
        event_window_active: bool = False,
    ) -> "WatchSchedule":
        interval = (
            self.min_interval
            if event_window_active
            else min(self.max_interval, max(self.base_interval, self.current_interval * 2))
        )
        return replace(
            self,
            current_interval=interval,
            next_due_at=_as_utc(now)
            + timedelta(seconds=_jittered(interval, jitter_sample, jitter_fraction, self.min_interval, self.max_interval)),
            consecutive_no_change=self.consecutive_no_change + 1,
        )

    def after_changed(
        self,
        now: datetime,
        *,
        jitter_sample: float,
        jitter_fraction: float,
        event_window_active: bool = False,
    ) -> "WatchSchedule":
        interval = self.min_interval if event_window_active else self.base_interval
        return replace(
            self,
            current_interval=interval,
            next_due_at=_as_utc(now)
            + timedelta(seconds=_jittered(interval, jitter_sample, jitter_fraction, self.min_interval, self.max_interval)),
            consecutive_no_change=0,
        )

    def after_failure(
        self,
        now: datetime,
        *,
        failure_count: int,
        jitter_sample: float,
        jitter_fraction: float,
        event_window_active: bool = False,
    ) -> "WatchSchedule":
        interval = min(
            self.max_interval,
            max(self.current_interval, self.base_interval) * (2 ** min(failure_count, 8)),
        )
        if event_window_active:
            interval = max(self.min_interval, min(interval, self.base_interval))
        return replace(
            self,
            current_interval=interval,
            next_due_at=_as_utc(now)
            + timedelta(seconds=_jittered(interval, jitter_sample, jitter_fraction, self.min_interval, self.max_interval)),
        )


@dataclass(frozen=True)
class Subscription:
    subscription_id: str
    watch_id: str
    subject_id: str
    intent_version: str
    purpose: str
    event_window: EventWindow | None


@dataclass(frozen=True)
class WatchRecord:
    watch_id: str
    key: ObservationKey
    schedule: WatchSchedule
    status: str
    fetch_tier: FetchTier
    etag: str | None
    last_modified: str | None
    content_digest: str | None
    normalized_fragment: str
    failure_count: int
    needs_render: bool


@dataclass(frozen=True)
class ObservationEvent:
    """One idempotent delivery for one active intent subscription."""

    event_id: str
    idempotency_key: str
    watch_id: str
    subscription_id: str
    subject_id: str
    intent_version: str
    purpose: str
    change_signal: ChangeSignal
    needs_render: bool
    observation: SiteObservation


class ObservationSink(Protocol):
    def emit(self, event: ObservationEvent) -> None: ...


class WatchStore:
    """WAL SQLite state for coalesced watches, budgets, and observation delivery."""

    def __init__(self, path: str | Path) -> None:
        self.path = str(path)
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
                CREATE TABLE IF NOT EXISTS watches (
                    watch_id TEXT PRIMARY KEY,
                    key_json TEXT NOT NULL,
                    provider TEXT NOT NULL,
                    source TEXT NOT NULL,
                    status TEXT NOT NULL CHECK(status IN ('active','inactive','leased')),
                    fetch_tier TEXT NOT NULL CHECK(fetch_tier IN ('conditional','feed')),
                    base_interval REAL NOT NULL,
                    min_interval REAL NOT NULL,
                    max_interval REAL NOT NULL,
                    current_interval REAL NOT NULL,
                    next_due_at TEXT NOT NULL,
                    consecutive_no_change INTEGER NOT NULL DEFAULT 0,
                    etag TEXT,
                    last_modified TEXT,
                    content_digest TEXT,
                    normalized_fragment TEXT NOT NULL DEFAULT '',
                    failure_count INTEGER NOT NULL DEFAULT 0,
                    needs_render INTEGER NOT NULL DEFAULT 0,
                    lease_until TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS subscriptions (
                    subscription_id TEXT PRIMARY KEY,
                    watch_id TEXT NOT NULL REFERENCES watches(watch_id),
                    subject_id TEXT NOT NULL,
                    intent_version TEXT NOT NULL,
                    purpose TEXT NOT NULL,
                    event_window_start TEXT,
                    event_window_end TEXT,
                    status TEXT NOT NULL CHECK(status IN ('active','inactive')),
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    UNIQUE(watch_id, subject_id, intent_version)
                );
                CREATE TABLE IF NOT EXISTS rate_budget (
                    provider TEXT NOT NULL,
                    source TEXT NOT NULL,
                    tokens REAL NOT NULL,
                    last_refill_at TEXT NOT NULL,
                    cooldown_until TEXT,
                    hard_limit_count INTEGER NOT NULL DEFAULT 0,
                    paused INTEGER NOT NULL DEFAULT 0,
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY(provider, source)
                );
                CREATE TABLE IF NOT EXISTS observation_outbox (
                    event_id TEXT PRIMARY KEY,
                    idempotency_key TEXT NOT NULL UNIQUE,
                    watch_id TEXT NOT NULL REFERENCES watches(watch_id),
                    subscription_id TEXT NOT NULL REFERENCES subscriptions(subscription_id),
                    subject_id TEXT NOT NULL,
                    intent_version TEXT NOT NULL,
                    purpose TEXT NOT NULL,
                    observation_json TEXT NOT NULL,
                    content_digest TEXT NOT NULL,
                    needs_render INTEGER NOT NULL,
                    status TEXT NOT NULL CHECK(status IN ('pending','delivering','done')),
                    available_at TEXT NOT NULL,
                    lease_until TEXT,
                    attempt_count INTEGER NOT NULL DEFAULT 0,
                    last_error TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS watches_due ON watches(status, next_due_at);
                CREATE INDEX IF NOT EXISTS subscriptions_active ON subscriptions(watch_id, status);
                CREATE INDEX IF NOT EXISTS observation_outbox_ready
                    ON observation_outbox(status, available_at);
                """
            )

    def subscribe(
        self,
        key: ObservationKey,
        subject_id: str,
        intent_version: str,
        *,
        purpose: str,
        event_window: EventWindow | None,
        schedule: WatchSchedule,
        fetch_tier: FetchTier,
        now: datetime,
    ) -> str:
        now_text = isoformat(_as_utc(now))
        subscription_id = stable_id(
            "sub",
            {
                "watch_id": key.watch_id,
                "subject_id": subject_id,
                "intent_version": intent_version,
            },
        )
        start = isoformat(event_window[0]) if event_window else None
        end = isoformat(event_window[1]) if event_window else None
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute(
                """
                INSERT OR IGNORE INTO watches(
                    watch_id, key_json, provider, source, status, fetch_tier,
                    base_interval, min_interval, max_interval, current_interval,
                    next_due_at, consecutive_no_change, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, 0, ?, ?)
                """,
                (
                    key.watch_id,
                    canonical_json(key),
                    key.provider,
                    key.source,
                    fetch_tier.value,
                    schedule.base_interval,
                    schedule.min_interval,
                    schedule.max_interval,
                    schedule.current_interval,
                    isoformat(schedule.next_due_at),
                    now_text,
                    now_text,
                ),
            )
            connection.execute(
                """
                UPDATE watches
                SET status = 'active', next_due_at = MIN(next_due_at, ?), updated_at = ?
                WHERE watch_id = ?
                """,
                (now_text, now_text, key.watch_id),
            )
            connection.execute(
                """
                INSERT INTO subscriptions(
                    subscription_id, watch_id, subject_id, intent_version, purpose,
                    event_window_start, event_window_end, status, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
                ON CONFLICT(watch_id, subject_id, intent_version) DO UPDATE SET
                    purpose = excluded.purpose,
                    event_window_start = excluded.event_window_start,
                    event_window_end = excluded.event_window_end,
                    status = 'active',
                    updated_at = excluded.updated_at
                """,
                (
                    subscription_id,
                    key.watch_id,
                    subject_id,
                    intent_version,
                    purpose,
                    start,
                    end,
                    now_text,
                    now_text,
                ),
            )
        return key.watch_id

    def unsubscribe(
        self,
        watch_id: str,
        subject_id: str,
        intent_version: str,
        *,
        now: datetime,
    ) -> bool:
        now_text = isoformat(_as_utc(now))
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            changed = connection.execute(
                """
                UPDATE subscriptions SET status = 'inactive', updated_at = ?
                WHERE watch_id = ? AND subject_id = ? AND intent_version = ? AND status = 'active'
                """,
                (now_text, watch_id, subject_id, intent_version),
            ).rowcount
            remaining = connection.execute(
                "SELECT 1 FROM subscriptions WHERE watch_id = ? AND status = 'active' LIMIT 1",
                (watch_id,),
            ).fetchone()
            if remaining is None:
                connection.execute(
                    "UPDATE watches SET status = 'inactive', lease_until = NULL, updated_at = ? WHERE watch_id = ?",
                    (now_text, watch_id),
                )
        return changed == 1

    def get_watch(self, watch_id: str) -> WatchRecord:
        with self._connect() as connection:
            row = connection.execute(
                "SELECT * FROM watches WHERE watch_id = ?", (watch_id,)
            ).fetchone()
        if row is None:
            raise KeyError(f"unknown watch: {watch_id}")
        return _watch_from_row(row)

    def claim_due(self, now: datetime, *, lease_seconds: float = 60.0) -> WatchRecord | None:
        now = _as_utc(now)
        now_text = isoformat(now)
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute(
                """
                UPDATE watches SET status = 'active', lease_until = NULL, updated_at = ?
                WHERE status = 'leased' AND lease_until <= ?
                """,
                (now_text, now_text),
            )
            row = connection.execute(
                """
                SELECT w.* FROM watches w
                WHERE w.status = 'active' AND w.next_due_at <= ?
                  AND EXISTS (
                    SELECT 1 FROM subscriptions s
                    WHERE s.watch_id = w.watch_id AND s.status = 'active'
                  )
                ORDER BY w.next_due_at, w.watch_id
                LIMIT 1
                """,
                (now_text,),
            ).fetchone()
            if row is None:
                return None
            changed = connection.execute(
                """
                UPDATE watches SET status = 'leased', lease_until = ?, updated_at = ?
                WHERE watch_id = ? AND status = 'active'
                """,
                (
                    isoformat(now + timedelta(seconds=lease_seconds)),
                    now_text,
                    row["watch_id"],
                ),
            ).rowcount
            if changed != 1:
                return None
        return _watch_from_row(row)

    def release_watch(
        self,
        record: WatchRecord,
        *,
        schedule: WatchSchedule,
        etag: str | None,
        last_modified: str | None,
        content_digest: str | None,
        normalized_fragment: str,
        failure_count: int,
        needs_render: bool,
        now: datetime,
    ) -> None:
        with self._connect() as connection:
            changed = connection.execute(
                """
                UPDATE watches SET
                    status = 'active', current_interval = ?, next_due_at = ?,
                    consecutive_no_change = ?, etag = ?, last_modified = ?,
                    content_digest = ?, normalized_fragment = ?, failure_count = ?,
                    needs_render = ?, lease_until = NULL, updated_at = ?
                WHERE watch_id = ? AND status = 'leased'
                """,
                (
                    schedule.current_interval,
                    isoformat(schedule.next_due_at),
                    schedule.consecutive_no_change,
                    etag,
                    last_modified,
                    content_digest,
                    normalized_fragment,
                    failure_count,
                    int(needs_render),
                    isoformat(_as_utc(now)),
                    record.watch_id,
                ),
            ).rowcount
        if changed != 1:
            raise RuntimeError("watch lease was lost before release")

    def commit_observation(
        self,
        record: WatchRecord,
        *,
        schedule: WatchSchedule,
        response: FetchResponse,
        observation: SiteObservation,
        needs_render: bool,
        now: datetime,
    ) -> int:
        if not response.content_digest:
            raise ValueError("changed observation requires a content digest")
        now_text = isoformat(_as_utc(now))
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            changed = connection.execute(
                """
                UPDATE watches SET
                    status = 'active', current_interval = ?, next_due_at = ?,
                    consecutive_no_change = ?, etag = ?, last_modified = ?,
                    content_digest = ?, normalized_fragment = ?, failure_count = 0,
                    needs_render = ?, lease_until = NULL, updated_at = ?
                WHERE watch_id = ? AND status = 'leased'
                """,
                (
                    schedule.current_interval,
                    isoformat(schedule.next_due_at),
                    schedule.consecutive_no_change,
                    response.etag or record.etag,
                    response.last_modified or record.last_modified,
                    response.content_digest,
                    response.normalized_fragment,
                    int(needs_render),
                    now_text,
                    record.watch_id,
                ),
            ).rowcount
            if changed != 1:
                raise RuntimeError("watch lease was lost before observation commit")
            subscriptions = connection.execute(
                """
                SELECT * FROM subscriptions
                WHERE watch_id = ? AND status = 'active'
                ORDER BY subscription_id
                """,
                (record.watch_id,),
            ).fetchall()
            inserted = 0
            observation_id = stable_id(
                "observation",
                {"watch_id": record.watch_id, "content_digest": response.content_digest},
            )
            for subscription in subscriptions:
                idempotency_key = ":".join(
                    (observation_id, str(subscription["subscription_id"]))
                )
                event_id = stable_id("obsevent", idempotency_key)
                inserted += connection.execute(
                    """
                    INSERT OR IGNORE INTO observation_outbox(
                        event_id, idempotency_key, watch_id, subscription_id,
                        subject_id, intent_version, purpose, observation_json,
                        content_digest, needs_render, status, available_at,
                        created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
                    """,
                    (
                        event_id,
                        idempotency_key,
                        record.watch_id,
                        subscription["subscription_id"],
                        subscription["subject_id"],
                        subscription["intent_version"],
                        subscription["purpose"],
                        canonical_json(observation),
                        response.content_digest,
                        int(needs_render),
                        now_text,
                        now_text,
                        now_text,
                    ),
                ).rowcount
        return inserted

    def active_subscriptions(self, watch_id: str) -> tuple[Subscription, ...]:
        with self._connect() as connection:
            rows = connection.execute(
                """
                SELECT * FROM subscriptions
                WHERE watch_id = ? AND status = 'active'
                ORDER BY subscription_id
                """,
                (watch_id,),
            ).fetchall()
        return tuple(_subscription_from_row(row) for row in rows)

    def event_window_active(self, watch_id: str, now: datetime) -> bool:
        now_text = isoformat(_as_utc(now))
        with self._connect() as connection:
            row = connection.execute(
                """
                SELECT 1 FROM subscriptions
                WHERE watch_id = ? AND status = 'active'
                  AND event_window_start IS NOT NULL
                  AND event_window_start <= ? AND event_window_end >= ?
                LIMIT 1
                """,
                (watch_id, now_text, now_text),
            ).fetchone()
        return row is not None

    def claim_delivery(
        self,
        now: datetime,
        *,
        lease_seconds: float = 60.0,
    ) -> ObservationEvent | None:
        now = _as_utc(now)
        now_text = isoformat(now)
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute(
                """
                UPDATE observation_outbox
                SET status = 'pending', lease_until = NULL, updated_at = ?
                WHERE status = 'delivering' AND lease_until <= ?
                """,
                (now_text, now_text),
            )
            row = connection.execute(
                """
                SELECT * FROM observation_outbox
                WHERE status = 'pending' AND available_at <= ?
                ORDER BY available_at, event_id LIMIT 1
                """,
                (now_text,),
            ).fetchone()
            if row is None:
                return None
            changed = connection.execute(
                """
                UPDATE observation_outbox
                SET status = 'delivering', lease_until = ?,
                    attempt_count = attempt_count + 1, updated_at = ?
                WHERE event_id = ? AND status = 'pending'
                """,
                (
                    isoformat(now + timedelta(seconds=lease_seconds)),
                    now_text,
                    row["event_id"],
                ),
            ).rowcount
            if changed != 1:
                return None
        return _event_from_row(row)

    def complete_delivery(self, event_id: str, *, now: datetime) -> None:
        with self._connect() as connection:
            changed = connection.execute(
                """
                UPDATE observation_outbox
                SET status = 'done', lease_until = NULL, last_error = NULL, updated_at = ?
                WHERE event_id = ? AND status = 'delivering'
                """,
                (isoformat(_as_utc(now)), event_id),
            ).rowcount
        if changed != 1:
            raise RuntimeError("observation delivery lease was lost")

    def fail_delivery(
        self,
        event_id: str,
        error: str,
        *,
        now: datetime,
        retry_seconds: float = 5.0,
    ) -> None:
        now = _as_utc(now)
        with self._connect() as connection:
            connection.execute(
                """
                UPDATE observation_outbox
                SET status = 'pending', available_at = ?, lease_until = NULL,
                    last_error = ?, updated_at = ?
                WHERE event_id = ? AND status = 'delivering'
                """,
                (
                    isoformat(now + timedelta(seconds=retry_seconds)),
                    error[:500],
                    isoformat(now),
                    event_id,
                ),
            )

    def pending_delivery_count(self) -> int:
        with self._connect() as connection:
            row = connection.execute(
                "SELECT COUNT(*) AS count FROM observation_outbox WHERE status != 'done'"
            ).fetchone()
        return int(row["count"])


@dataclass(frozen=True)
class RateState:
    provider: str
    source: str
    tokens: float
    cooldown_until: datetime | None
    hard_limit_count: int
    paused: bool


class RateGovernor:
    """Persistent per-source token bucket with provider-wide cooldown and pause."""

    def __init__(
        self,
        store: WatchStore,
        *,
        capacity: float = 5.0,
        refill_rate_per_second: float = 1 / 60,
        hard_limit_pause_threshold: int = 3,
        default_retry_after_seconds: float = 60.0,
    ) -> None:
        if capacity < 1 or refill_rate_per_second <= 0:
            raise ValueError("rate capacity and refill rate must be positive")
        if hard_limit_pause_threshold < 1 or default_retry_after_seconds <= 0:
            raise ValueError("rate pause threshold and retry delay must be positive")
        self.store = store
        self.capacity = float(capacity)
        self.refill_rate_per_second = float(refill_rate_per_second)
        self.hard_limit_pause_threshold = hard_limit_pause_threshold
        self.default_retry_after_seconds = default_retry_after_seconds

    def try_acquire(self, provider: str, source: str, *, now: datetime | None = None) -> bool:
        now = _as_utc(now or utc_now())
        now_text = isoformat(now)
        with self.store._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            self._ensure(connection, provider, source, now_text)
            controls = connection.execute(
                "SELECT paused, cooldown_until FROM rate_budget WHERE provider = ?",
                (provider,),
            ).fetchall()
            if any(bool(row["paused"]) for row in controls):
                return False
            cooldowns = [
                parse_time(row["cooldown_until"])
                for row in controls
                if row["cooldown_until"]
            ]
            if cooldowns and max(cooldowns) > now:
                return False
            row = connection.execute(
                "SELECT * FROM rate_budget WHERE provider = ? AND source = ?",
                (provider, source),
            ).fetchone()
            elapsed = max(0.0, (now - parse_time(row["last_refill_at"])).total_seconds())
            tokens = min(
                self.capacity,
                float(row["tokens"]) + elapsed * self.refill_rate_per_second,
            )
            if tokens < 1.0:
                connection.execute(
                    """
                    UPDATE rate_budget SET tokens = ?, last_refill_at = ?, updated_at = ?
                    WHERE provider = ? AND source = ?
                    """,
                    (tokens, now_text, now_text, provider, source),
                )
                return False
            connection.execute(
                """
                UPDATE rate_budget SET tokens = ?, last_refill_at = ?,
                    cooldown_until = NULL, updated_at = ?
                WHERE provider = ? AND source = ?
                """,
                (tokens - 1.0, now_text, now_text, provider, source),
            )
        return True

    def record_response(
        self,
        provider: str,
        source: str,
        response: FetchResponse,
        *,
        now: datetime | None = None,
    ) -> None:
        now = _as_utc(now or utc_now())
        now_text = isoformat(now)
        with self.store._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            self._ensure(connection, provider, source, now_text)
            if response.status in {429, 503}:
                prior = connection.execute(
                    "SELECT MAX(hard_limit_count) AS count FROM rate_budget WHERE provider = ?",
                    (provider,),
                ).fetchone()
                hard_count = int(prior["count"] or 0) + (1 if response.status == 429 else 0)
                retry_seconds = (
                    response.retry_after_seconds
                    if response.retry_after_seconds is not None
                    else self.default_retry_after_seconds * (2 ** min(hard_count, 6))
                )
                cooldown_until = now + timedelta(seconds=max(0.0, retry_seconds))
                paused = hard_count >= self.hard_limit_pause_threshold
                connection.execute(
                    """
                    UPDATE rate_budget SET cooldown_until = ?, hard_limit_count = ?,
                        paused = MAX(paused, ?), updated_at = ?
                    WHERE provider = ?
                    """,
                    (isoformat(cooldown_until), hard_count, int(paused), now_text, provider),
                )
            elif response.status == 304 or (
                response.status is not None and 200 <= response.status < 300 and not response.error
            ):
                connection.execute(
                    """
                    UPDATE rate_budget SET hard_limit_count = 0,
                        cooldown_until = CASE
                            WHEN cooldown_until <= ? THEN NULL ELSE cooldown_until END,
                        updated_at = ?
                    WHERE provider = ?
                    """,
                    (now_text, now_text, provider),
                )

    def next_available(
        self,
        provider: str,
        source: str,
        *,
        now: datetime | None = None,
    ) -> datetime | None:
        now = _as_utc(now or utc_now())
        with self.store._connect() as connection:
            rows = connection.execute(
                "SELECT * FROM rate_budget WHERE provider = ?", (provider,)
            ).fetchall()
        if any(bool(row["paused"]) for row in rows):
            return None
        cooldowns = [parse_time(row["cooldown_until"]) for row in rows if row["cooldown_until"]]
        if cooldowns and max(cooldowns) > now:
            return max(cooldowns)
        exact = next((row for row in rows if row["source"] == source), None)
        if exact is None:
            return now
        elapsed = max(0.0, (now - parse_time(exact["last_refill_at"])).total_seconds())
        tokens = min(
            self.capacity,
            float(exact["tokens"]) + elapsed * self.refill_rate_per_second,
        )
        if tokens >= 1:
            return now
        return now + timedelta(seconds=(1 - tokens) / self.refill_rate_per_second)

    def state(self, provider: str, source: str) -> RateState:
        with self.store._connect() as connection:
            row = connection.execute(
                "SELECT * FROM rate_budget WHERE provider = ? AND source = ?",
                (provider, source),
            ).fetchone()
            controls = connection.execute(
                "SELECT * FROM rate_budget WHERE provider = ?", (provider,)
            ).fetchall()
        cooldowns = [parse_time(item["cooldown_until"]) for item in controls if item["cooldown_until"]]
        return RateState(
            provider=provider,
            source=source,
            tokens=float(row["tokens"]) if row is not None else self.capacity,
            cooldown_until=max(cooldowns) if cooldowns else None,
            hard_limit_count=max(
                (int(item["hard_limit_count"]) for item in controls),
                default=0,
            ),
            paused=any(bool(item["paused"]) for item in controls),
        )

    def pause_provider(self, provider: str, *, now: datetime | None = None) -> None:
        now_text = isoformat(_as_utc(now or utc_now()))
        with self.store._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            self._ensure(connection, provider, "*", now_text)
            connection.execute(
                "UPDATE rate_budget SET paused = 1, updated_at = ? WHERE provider = ?",
                (now_text, provider),
            )

    def clear_provider(self, provider: str, *, now: datetime | None = None) -> None:
        now_text = isoformat(_as_utc(now or utc_now()))
        with self.store._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute(
                """
                UPDATE rate_budget SET paused = 0, cooldown_until = NULL,
                    hard_limit_count = 0, tokens = ?, last_refill_at = ?, updated_at = ?
                WHERE provider = ?
                """,
                (self.capacity, now_text, now_text, provider),
            )
            connection.execute(
                """
                UPDATE watches SET next_due_at = MIN(next_due_at, ?), updated_at = ?
                WHERE provider = ? AND status = 'active'
                """,
                (now_text, now_text, provider),
            )

    def _ensure(
        self,
        connection: sqlite3.Connection,
        provider: str,
        source: str,
        now_text: str,
    ) -> None:
        connection.execute(
            """
            INSERT OR IGNORE INTO rate_budget(
                provider, source, tokens, last_refill_at, updated_at
            ) VALUES (?, ?, ?, ?, ?)
            """,
            (provider, source, self.capacity, now_text, now_text),
        )


class ObservationGateway:
    """Driver that coalesces intent subscriptions into polite resource watches."""

    def __init__(
        self,
        path: str | Path,
        *,
        transport: FetchTransport,
        clock: Callable[[], datetime] = utc_now,
        jitter: Callable[[], float] | None = None,
        base_interval: float = 120.0,
        min_interval: float = 30.0,
        max_interval: float = 3600.0,
        jitter_fraction: float = 0.1,
        timeout_seconds: float = 15.0,
        rate_capacity: float = 5.0,
        rate_refill_per_second: float = 1 / 60,
        hard_limit_pause_threshold: int = 3,
    ) -> None:
        # Validate interval bounds once through the same public schedule type.
        WatchSchedule.initial(
            datetime(2000, 1, 1, tzinfo=UTC),
            base_interval=base_interval,
            min_interval=min_interval,
            max_interval=max_interval,
        )
        if not 0 <= jitter_fraction <= 0.5:
            raise ValueError("jitter_fraction must be between 0 and 0.5")
        if timeout_seconds <= 0:
            raise ValueError("timeout_seconds must be positive")
        self.store = WatchStore(path)
        self.transport = transport
        self.clock = clock
        self.jitter = jitter or random.SystemRandom().random
        self.base_interval = base_interval
        self.min_interval = min_interval
        self.max_interval = max_interval
        self.jitter_fraction = jitter_fraction
        self.timeout_seconds = timeout_seconds
        self.rate_governor = RateGovernor(
            self.store,
            capacity=rate_capacity,
            refill_rate_per_second=rate_refill_per_second,
            hard_limit_pause_threshold=hard_limit_pause_threshold,
        )

    def subscribe(
        self,
        key: ObservationKey,
        subject_id: str,
        intent_version: str,
        *,
        purpose: str,
        event_window: EventWindow | Mapping[str, datetime] | None = None,
        fetch_tier: FetchTier = FetchTier.CONDITIONAL,
    ) -> str:
        if not subject_id.strip() or not intent_version.strip() or not purpose.strip():
            raise ValueError("subscription subject, intent version, and purpose are required")
        if fetch_tier is FetchTier.RENDER:
            raise ValueError("render tier must be fulfilled by the browser runtime")
        now = _as_utc(self.clock())
        window = _event_window(event_window)
        schedule = WatchSchedule.initial(
            now,
            base_interval=self.base_interval,
            min_interval=self.min_interval,
            max_interval=self.max_interval,
        )
        return self.store.subscribe(
            key,
            subject_id,
            intent_version,
            purpose=purpose,
            event_window=window,
            schedule=schedule,
            fetch_tier=fetch_tier,
            now=now,
        )

    def unsubscribe(
        self,
        key_or_watch_id: ObservationKey | str,
        subject_id: str,
        intent_version: str,
    ) -> bool:
        watch_id = (
            key_or_watch_id.watch_id
            if isinstance(key_or_watch_id, ObservationKey)
            else key_or_watch_id
        )
        return self.store.unsubscribe(
            watch_id,
            subject_id,
            intent_version,
            now=_as_utc(self.clock()),
        )

    def run_watch_once(self, now: datetime | None = None) -> bool:
        now = _as_utc(now or self.clock())
        record = self.store.claim_due(now)
        if record is None:
            return False
        event_window_active = self.store.event_window_active(record.watch_id, now)
        if not self.rate_governor.try_acquire(record.key.provider, record.key.source, now=now):
            available = self.rate_governor.next_available(
                record.key.provider, record.key.source, now=now
            )
            next_due = available or now + timedelta(seconds=record.schedule.max_interval)
            if next_due <= now:
                next_due = now + timedelta(seconds=record.schedule.min_interval)
            self.store.release_watch(
                record,
                schedule=replace(record.schedule, next_due_at=next_due),
                etag=record.etag,
                last_modified=record.last_modified,
                content_digest=record.content_digest,
                normalized_fragment=record.normalized_fragment,
                failure_count=record.failure_count,
                needs_render=record.needs_render,
                now=now,
            )
            return True

        request = FetchRequest(
            url=record.key.resource,
            tier=record.fetch_tier,
            prior_etag=record.etag,
            prior_last_modified=record.last_modified,
            timeout_seconds=self.timeout_seconds,
        )
        try:
            response = self.transport.fetch(request)
        except Exception as exc:
            response = FetchResponse.failed(
                f"fetch transport raised {type(exc).__name__}",
                fetched_at=now,
                final_url=record.key.resource,
            )

        if response.status in {429, 503}:
            self.rate_governor.record_response(
                record.key.provider, record.key.source, response, now=now
            )
            available = self.rate_governor.next_available(
                record.key.provider, record.key.source, now=now
            )
            next_due = available or now + timedelta(seconds=record.schedule.max_interval)
            if next_due <= now:
                next_due = now + timedelta(seconds=record.schedule.min_interval)
            self.store.release_watch(
                record,
                schedule=replace(record.schedule, next_due_at=next_due),
                etag=record.etag,
                last_modified=record.last_modified,
                content_digest=record.content_digest,
                normalized_fragment=record.normalized_fragment,
                failure_count=record.failure_count,
                needs_render=record.needs_render,
                now=now,
            )
            return True

        signal = content_change(record.content_digest, response)
        if signal is ChangeSignal.INDETERMINATE:
            failure_count = record.failure_count + 1
            schedule = record.schedule.after_failure(
                now,
                failure_count=failure_count,
                jitter_sample=self.jitter(),
                jitter_fraction=self.jitter_fraction,
                event_window_active=event_window_active,
            )
            self.store.release_watch(
                record,
                schedule=schedule,
                etag=record.etag,
                last_modified=record.last_modified,
                content_digest=record.content_digest,
                normalized_fragment=record.normalized_fragment,
                failure_count=failure_count,
                needs_render=record.needs_render,
                now=now,
            )
            return True

        self.rate_governor.record_response(
            record.key.provider, record.key.source, response, now=now
        )
        if signal is ChangeSignal.UNCHANGED:
            schedule = record.schedule.after_unchanged(
                now,
                jitter_sample=self.jitter(),
                jitter_fraction=self.jitter_fraction,
                event_window_active=event_window_active,
            )
            if record.content_digest:
                # INSERT OR IGNORE keeps existing subscribers duplicate-free while
                # allowing a newly joined subscriber to receive the current,
                # freshly revalidated observation for this content digest.
                current = FetchResponse(
                    status=response.status,
                    not_modified=response.not_modified,
                    etag=response.etag or record.etag,
                    last_modified=response.last_modified or record.last_modified,
                    cache_control=response.cache_control,
                    normalized_fragment=(
                        response.normalized_fragment
                        if response.content_digest
                        else record.normalized_fragment
                    ),
                    content_digest=record.content_digest,
                    fetched_at=response.fetched_at,
                    final_url=response.final_url or record.key.resource,
                )
                observation = _site_observation(record, current, needs_render=False)
                self.store.commit_observation(
                    record,
                    schedule=schedule,
                    response=current,
                    observation=observation,
                    needs_render=False,
                    now=now,
                )
            else:
                self.store.release_watch(
                    record,
                    schedule=schedule,
                    etag=response.etag or record.etag,
                    last_modified=response.last_modified or record.last_modified,
                    content_digest=None,
                    normalized_fragment=record.normalized_fragment,
                    failure_count=0,
                    needs_render=False,
                    now=now,
                )
            return True

        schedule = record.schedule.after_changed(
            now,
            jitter_sample=self.jitter(),
            jitter_fraction=self.jitter_fraction,
            event_window_active=event_window_active,
        )
        needs_render = record.fetch_tier is not FetchTier.RENDER
        observation = _site_observation(record, response, needs_render=needs_render)
        self.store.commit_observation(
            record,
            schedule=schedule,
            response=response,
            observation=observation,
            needs_render=needs_render,
            now=now,
        )
        return True

    def drain_observations(
        self,
        sink: ObservationSink | Callable[[ObservationEvent], None],
        *,
        now: datetime | None = None,
        limit: int | None = None,
    ) -> int:
        delivered = 0
        while limit is None or delivered < limit:
            current = _as_utc(now or self.clock())
            event = self.store.claim_delivery(current)
            if event is None:
                break
            try:
                emit = getattr(sink, "emit", None)
                if emit is not None:
                    emit(event)
                elif callable(sink):
                    sink(event)
                else:
                    raise TypeError("observation sink must be callable or provide emit(event)")
            except Exception as exc:
                self.store.fail_delivery(
                    event.event_id,
                    f"{type(exc).__name__}: {exc}",
                    now=current,
                )
                raise
            self.store.complete_delivery(event.event_id, now=current)
            delivered += 1
        return delivered

    def pause_provider(self, provider: str) -> None:
        self.rate_governor.pause_provider(provider, now=_as_utc(self.clock()))

    def clear_provider_pause(self, provider: str) -> None:
        self.rate_governor.clear_provider(provider, now=_as_utc(self.clock()))


def _watch_from_row(row: sqlite3.Row) -> WatchRecord:
    key = ObservationKey.from_dict(json.loads(row["key_json"]))
    return WatchRecord(
        watch_id=str(row["watch_id"]),
        key=key,
        schedule=WatchSchedule(
            base_interval=float(row["base_interval"]),
            min_interval=float(row["min_interval"]),
            max_interval=float(row["max_interval"]),
            current_interval=float(row["current_interval"]),
            next_due_at=parse_time(row["next_due_at"]),
            consecutive_no_change=int(row["consecutive_no_change"]),
        ),
        status=str(row["status"]),
        fetch_tier=FetchTier(row["fetch_tier"]),
        etag=row["etag"],
        last_modified=row["last_modified"],
        content_digest=row["content_digest"],
        normalized_fragment=str(row["normalized_fragment"]),
        failure_count=int(row["failure_count"]),
        needs_render=bool(row["needs_render"]),
    )


def _subscription_from_row(row: sqlite3.Row) -> Subscription:
    event_window = None
    if row["event_window_start"] and row["event_window_end"]:
        event_window = (
            parse_time(row["event_window_start"]),
            parse_time(row["event_window_end"]),
        )
    return Subscription(
        subscription_id=str(row["subscription_id"]),
        watch_id=str(row["watch_id"]),
        subject_id=str(row["subject_id"]),
        intent_version=str(row["intent_version"]),
        purpose=str(row["purpose"]),
        event_window=event_window,
    )


def _event_from_row(row: sqlite3.Row) -> ObservationEvent:
    return ObservationEvent(
        event_id=str(row["event_id"]),
        idempotency_key=str(row["idempotency_key"]),
        watch_id=str(row["watch_id"]),
        subscription_id=str(row["subscription_id"]),
        subject_id=str(row["subject_id"]),
        intent_version=str(row["intent_version"]),
        purpose=str(row["purpose"]),
        change_signal=ChangeSignal.CHANGED,
        needs_render=bool(row["needs_render"]),
        observation=SiteObservation.from_dict(json.loads(row["observation_json"])),
    )


def _site_observation(
    record: WatchRecord,
    response: FetchResponse,
    *,
    needs_render: bool,
) -> SiteObservation:
    final_url = response.final_url or record.key.resource
    claim = f"Public content changed for {record.key.capability}"
    return SiteObservation(
        target_id=record.watch_id,
        requested_url=record.key.resource,
        final_url=final_url,
        page_title="",
        access_status="live",
        depth=f"{record.fetch_tier.value}_change_signal",
        intent=record.key.capability,
        region=record.key.region,
        channel=record.key.channel,
        visible_text=(response.normalized_fragment,) if response.normalized_fragment else (),
        facts=(
            ObservationFact(
                kind="resource_change",
                claim=claim,
                confidence="deterministic",
                evidence_index=0,
            ),
        ),
        unknowns=("needs_render",) if needs_render else (),
        evidence=(
            EvidenceRef(
                source_url=final_url,
                claim=claim,
                method=f"official_web_{record.fetch_tier.value}",
                captured_at=isoformat(_as_utc(response.fetched_at)),
                content_digest=response.content_digest,
            ),
        ),
    )


def _event_window(
    value: EventWindow | Mapping[str, datetime] | None,
) -> EventWindow | None:
    if value is None:
        return None
    if isinstance(value, Mapping):
        start = value.get("start") or value.get("start_at")
        end = value.get("end") or value.get("end_at")
    else:
        try:
            start, end = value
        except (TypeError, ValueError) as exc:
            raise ValueError("event_window must contain start and end datetimes") from exc
    if not isinstance(start, datetime) or not isinstance(end, datetime):
        raise ValueError("event_window start and end must be datetimes")
    start = _as_utc(start)
    end = _as_utc(end)
    if end <= start:
        raise ValueError("event_window end must be after start")
    return start, end


def _as_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        raise ValueError("gateway datetimes must be timezone-aware")
    return value.astimezone(UTC)


def _jittered(
    interval: float,
    sample: float,
    fraction: float,
    minimum: float,
    maximum: float,
) -> float:
    if not 0 <= sample <= 1:
        raise ValueError("jitter source must return a value between 0 and 1")
    offset = interval * fraction * ((2 * sample) - 1)
    return min(maximum, max(minimum, interval + offset))
