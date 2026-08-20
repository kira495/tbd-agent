"""Purpose-bound guest-details release composed from profile and email brokers."""

from __future__ import annotations

import json
import sqlite3
from dataclasses import asdict, dataclass
from datetime import timedelta
from pathlib import Path
from typing import Any

from .brokers import ClaimRequirement, ProfileVault
from .canonical import digest, isoformat, random_id
from .database import connect
from .email_broker import AliasScheme, EmailIdentityBroker

BOOKING_ORIGIN = "https://www.booking.com"
BOOKING_PURPOSE = "booking.com/hotel.search_and_book.v1/guest_details"


@dataclass(frozen=True)
class DisclosureItem:
    field_name: str
    source: str
    purpose: str
    binding_id: str
    reason: str


@dataclass(frozen=True)
class GuestDisclosureReceipt:
    disclosure_id: str
    run_id: str
    intent_id: str
    effect_id: str
    origin: str
    purpose: str
    placeholder: bool
    items: tuple[DisclosureItem, ...]
    created_at: str
    receipt_digest: str


@dataclass(frozen=True)
class GuestDisclosurePackage:
    """Raw fields exist only long enough for a privileged browser injector."""

    fields: dict[str, str]
    receipt: GuestDisclosureReceipt
    final_submission_allowed: bool


class GuestDisclosureBroker:
    """Composes ProfileVault claim bindings with one email-alias binding."""

    CLAIM_FIELDS = (
        ("identity.given_name", "givenName"),
        ("identity.family_name", "familyName"),
        ("contact.phone", "phone"),
        ("residence.country_code", "countryCode"),
    )

    def __init__(
        self,
        path: str | Path,
        *,
        profiles: ProfileVault,
        aliases: EmailIdentityBroker,
    ) -> None:
        self.path = str(path)
        self.profiles = profiles
        self.aliases = aliases
        with self._connect() as connection:
            connection.executescript(
                """
                CREATE TABLE IF NOT EXISTS guest_profile_state (
                    subject_id TEXT PRIMARY KEY,
                    placeholder INTEGER NOT NULL CHECK(placeholder IN (0,1)),
                    source TEXT NOT NULL,
                    explicit_swap_id TEXT,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS guest_disclosures (
                    disclosure_id TEXT PRIMARY KEY,
                    run_id TEXT NOT NULL UNIQUE,
                    intent_id TEXT NOT NULL,
                    effect_id TEXT NOT NULL UNIQUE,
                    origin TEXT NOT NULL,
                    purpose TEXT NOT NULL,
                    placeholder INTEGER NOT NULL CHECK(placeholder IN (0,1)),
                    items_json TEXT NOT NULL,
                    receipt_digest TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                """
            )

    def _connect(self) -> sqlite3.Connection:
        connection = connect(self.path)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA journal_mode = WAL")
        return connection

    def seed_placeholder_profile(self, *, subject_id: str) -> None:
        """Create explicit synthetic claims; these can arm but can never confirm."""

        self._put_profile(
            subject_id=subject_id,
            values={
                "identity.given_name": "Window",
                "identity.family_name": "Placeholder",
                "contact.phone": "+919999999999",
                "residence.country_code": "IN",
            },
            placeholder=True,
            source="synthetic-placeholder",
            explicit_swap_id=None,
        )

    def seed_real_profile(
        self,
        *,
        subject_id: str,
        values: dict[str, str],
        explicit_swap_id: str,
    ) -> None:
        """Install attended real claims only after an explicit, logged morning swap."""

        if not explicit_swap_id.strip():
            raise PermissionError("real profile activation requires an explicit swap id")
        missing = [key for key, _ in self.CLAIM_FIELDS if not str(values.get(key, "")).strip()]
        if missing:
            raise ValueError(f"real profile is missing claims: {', '.join(missing)}")
        self._put_profile(
            subject_id=subject_id,
            values=values,
            placeholder=False,
            source="attended-explicit-swap",
            explicit_swap_id=explicit_swap_id,
        )

    def _put_profile(
        self,
        *,
        subject_id: str,
        values: dict[str, str],
        placeholder: bool,
        source: str,
        explicit_swap_id: str | None,
    ) -> None:
        now = isoformat()
        for key, _ in self.CLAIM_FIELDS:
            value = values[key]
            self.profiles.put_claim(
                subject_id=subject_id,
                key=key,
                value=value,
                sensitivity="personal",
                source=source,
                verified_at=None if placeholder else now,
            )
        with self._connect() as connection:
            connection.execute(
                """
                INSERT INTO guest_profile_state(subject_id, placeholder, source, explicit_swap_id, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(subject_id) DO UPDATE SET
                    placeholder = excluded.placeholder,
                    source = excluded.source,
                    explicit_swap_id = excluded.explicit_swap_id,
                    updated_at = excluded.updated_at
                """,
                (subject_id, int(placeholder), source, explicit_swap_id, now),
            )

    def prepare(
        self,
        *,
        subject_id: str,
        run_id: str,
        intent_id: str,
        effect_id: str,
        provider: str = "booking.com",
        origin: str = BOOKING_ORIGIN,
        alias_scheme: AliasScheme = AliasScheme.PLUS,
    ) -> GuestDisclosurePackage:
        with self._connect() as connection:
            state = connection.execute(
                "SELECT * FROM guest_profile_state WHERE subject_id = ?", (subject_id,)
            ).fetchone()
            existing = connection.execute(
                "SELECT * FROM guest_disclosures WHERE run_id = ?", (run_id,)
            ).fetchone()
        if state is None:
            raise PermissionError("guest profile is not seeded")
        if existing is not None:
            raise PermissionError("guest disclosure for this run was already released")
        requirements = tuple(
            ClaimRequirement(
                key=key,
                purpose=BOOKING_PURPOSE,
                field_name=field_name,
                require_verified=not bool(state["placeholder"]),
            )
            for key, field_name in self.CLAIM_FIELDS
        )
        release = self.profiles.release(
            subject_id=subject_id,
            provider=provider,
            origin=origin,
            effect_id=effect_id,
            requirements=requirements,
            ttl=timedelta(minutes=2),
            max_uses=1,
        )
        if release.missing or release.stale or release.verification_required:
            raise PermissionError(
                "profile release failed closed: "
                f"missing={release.missing}, stale={release.stale}, verification={release.verification_required}"
            )
        alias = self.aliases.mint(
            run_id=run_id,
            intent_id=intent_id,
            provider=provider,
            origin=origin,
            scheme=alias_scheme,
        )
        fields: dict[str, str] = {}
        items: list[DisclosureItem] = []
        for binding in release.bindings:
            value: Any = self.profiles.resolve(
                binding.binding_id,
                origin=origin,
                purpose=BOOKING_PURPOSE,
            )
            if not isinstance(value, str) or not value.strip():
                raise PermissionError(f"profile claim {binding.key} is not an injectable string")
            fields[binding.field_name] = value
            items.append(
                DisclosureItem(
                    field_name=binding.field_name,
                    source=binding.key,
                    purpose=BOOKING_PURPOSE,
                    binding_id=binding.binding_id,
                    reason="required Booking guest-details claim",
                )
            )
        fields["email"] = alias.alias
        items.append(
            DisclosureItem(
                field_name="email",
                source=f"email_alias:{alias.scheme.value}",
                purpose=BOOKING_PURPOSE,
                binding_id=alias.binding_id,
                reason="run-bound confirmation and relay identity",
            )
        )
        disclosure_id = random_id("disclose")
        created_at = isoformat()
        base_receipt = GuestDisclosureReceipt(
            disclosure_id=disclosure_id,
            run_id=run_id,
            intent_id=intent_id,
            effect_id=effect_id,
            origin=origin,
            purpose=BOOKING_PURPOSE,
            placeholder=bool(state["placeholder"]),
            items=tuple(items),
            created_at=created_at,
            receipt_digest="",
        )
        receipt_digest = digest(asdict(base_receipt) | {"receipt_digest": None})
        receipt = GuestDisclosureReceipt(**(asdict(base_receipt) | {"receipt_digest": receipt_digest, "items": tuple(items)}))
        with self._connect() as connection:
            connection.execute(
                """
                INSERT INTO guest_disclosures(
                    disclosure_id, run_id, intent_id, effect_id, origin, purpose,
                    placeholder, items_json, receipt_digest, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    disclosure_id,
                    run_id,
                    intent_id,
                    effect_id,
                    origin,
                    BOOKING_PURPOSE,
                    int(receipt.placeholder),
                    json.dumps([asdict(item) for item in items], sort_keys=True),
                    receipt_digest,
                    created_at,
                ),
            )
        return GuestDisclosurePackage(
            fields=fields,
            receipt=receipt,
            final_submission_allowed=not receipt.placeholder,
        )

    def assert_final_submission_allowed(self, disclosure_id: str) -> None:
        with self._connect() as connection:
            row = connection.execute(
                "SELECT placeholder FROM guest_disclosures WHERE disclosure_id = ?", (disclosure_id,)
            ).fetchone()
        if row is None:
            raise KeyError(disclosure_id)
        if bool(row["placeholder"]):
            raise PermissionError(
                "placeholder claims may reach armed state but can never authorize final submission"
            )
