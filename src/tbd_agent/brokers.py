"""Opaque vaults and low-intervention account/payment broker contracts.

This is a local reference implementation of the privileged broker boundary. Raw
profile values, passwords, payment tokens, OTPs, and challenge continuations do
not appear in plans, effect requests, or broker metadata. Production deployment
replaces :class:`MemorySecretBackend` with Secret Manager/KMS-backed storage and
keeps the same opaque-handle contracts.
"""

from __future__ import annotations

import json
import secrets
import sqlite3
from dataclasses import dataclass
from datetime import timedelta
from enum import StrEnum
from pathlib import Path
from typing import Any, Mapping, Protocol
from urllib.parse import urlparse

from .canonical import canonical_json, digest, isoformat, parse_time, random_id, stable_id, utc_now
from .database import connect
from .models import PrincipalGate


class BrokerError(RuntimeError):
    pass


class BrokerStatus(StrEnum):
    READY = "ready"
    EXISTING = "existing"
    NEEDS_SETUP = "needs_setup"
    BLOCKED = "blocked"


class SecretBackend(Protocol):
    """Secret-value storage used only inside the privileged broker plane."""

    def put(self, namespace: str, value: str) -> str: ...

    def get(self, reference: str) -> str: ...

    def delete(self, reference: str) -> None: ...


class MemorySecretBackend:
    """Explicitly non-production backend used by tests and local rehearsal."""

    def __init__(self) -> None:
        self._values: dict[str, str] = {}

    def put(self, namespace: str, value: str) -> str:
        reference = f"memsec_{namespace}_{secrets.token_hex(16)}"
        self._values[reference] = value
        return reference

    def get(self, reference: str) -> str:
        try:
            return self._values[reference]
        except KeyError as exc:
            raise BrokerError("secret reference is missing or revoked") from exc

    def delete(self, reference: str) -> None:
        self._values.pop(reference, None)


def _origin(value: str) -> str:
    parsed = urlparse(value)
    if parsed.scheme != "https" or not parsed.netloc or parsed.path not in {"", "/"} or parsed.params or parsed.query or parsed.fragment:
        raise ValueError("origin must be an exact https origin without a path")
    return f"https://{parsed.netloc.lower()}"


def _not_expired(value: str | None) -> bool:
    return value is None or utc_now() < parse_time(value)


@dataclass(frozen=True)
class SecretBinding:
    binding_id: str
    credential_id: str
    provider: str
    origin: str
    purpose: str
    effect_id: str
    expires_at: str


class CredentialVault:
    """Stores secret metadata separately from secret values and mints bindings."""

    def __init__(self, path: str | Path, *, backend: SecretBackend) -> None:
        self.path = str(path)
        self.backend = backend
        with self._connect() as connection:
            connection.executescript(
                """
                CREATE TABLE IF NOT EXISTS credentials (
                    credential_id TEXT PRIMARY KEY,
                    subject_id TEXT NOT NULL,
                    provider TEXT NOT NULL,
                    origin TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    logical_key TEXT NOT NULL,
                    secret_ref TEXT NOT NULL,
                    status TEXT NOT NULL CHECK(status IN ('active','revoked')),
                    created_at TEXT NOT NULL,
                    expires_at TEXT,
                    UNIQUE(subject_id, provider, origin, kind, logical_key)
                );
                CREATE TABLE IF NOT EXISTS credential_bindings (
                    binding_id TEXT PRIMARY KEY,
                    credential_id TEXT NOT NULL REFERENCES credentials(credential_id),
                    subject_id TEXT NOT NULL,
                    provider TEXT NOT NULL,
                    origin TEXT NOT NULL,
                    purpose TEXT NOT NULL,
                    effect_id TEXT NOT NULL,
                    expires_at TEXT NOT NULL,
                    max_uses INTEGER NOT NULL,
                    uses INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL,
                    UNIQUE(credential_id, purpose, effect_id)
                );
                """
            )

    def _connect(self) -> sqlite3.Connection:
        connection = connect(self.path)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        connection.execute("PRAGMA journal_mode = WAL")
        return connection

    def store(
        self,
        *,
        subject_id: str,
        provider: str,
        origin: str,
        kind: str,
        logical_key: str,
        secret: str,
        expires_at: str | None = None,
    ) -> str:
        exact_origin = _origin(origin)
        if not all((subject_id, provider, kind, logical_key, secret)):
            raise ValueError("credential metadata and secret must be non-empty")
        with self._connect() as connection:
            existing = connection.execute(
                """
                SELECT credential_id FROM credentials
                WHERE subject_id = ? AND provider = ? AND origin = ? AND kind = ?
                  AND logical_key = ? AND status = 'active'
                """,
                (subject_id, provider, exact_origin, kind, logical_key),
            ).fetchone()
            if existing is not None:
                return str(existing["credential_id"])
        secret_ref = self.backend.put(f"credential-{kind}", secret)
        credential_id = random_id("cred")
        try:
            with self._connect() as connection:
                connection.execute(
                    """
                    INSERT INTO credentials(
                        credential_id, subject_id, provider, origin, kind,
                        logical_key, secret_ref, status, created_at, expires_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
                    """,
                    (
                        credential_id,
                        subject_id,
                        provider,
                        exact_origin,
                        kind,
                        logical_key,
                        secret_ref,
                        isoformat(),
                        expires_at,
                    ),
                )
        except sqlite3.IntegrityError:
            self.backend.delete(secret_ref)
            with self._connect() as connection:
                row = connection.execute(
                    """
                    SELECT credential_id FROM credentials
                    WHERE subject_id = ? AND provider = ? AND origin = ? AND kind = ?
                      AND logical_key = ? AND status = 'active'
                    """,
                    (subject_id, provider, exact_origin, kind, logical_key),
                ).fetchone()
            if row is None:
                raise
            return str(row["credential_id"])
        return credential_id

    def generate_password(self, *, subject_id: str, provider: str, origin: str) -> str:
        return self.store(
            subject_id=subject_id,
            provider=provider,
            origin=origin,
            kind="password",
            logical_key="primary",
            secret=secrets.token_urlsafe(32),
        )

    def bind(
        self,
        credential_id: str,
        *,
        subject_id: str,
        provider: str,
        origin: str,
        purpose: str,
        effect_id: str,
        ttl: timedelta = timedelta(minutes=10),
        max_uses: int = 1,
    ) -> SecretBinding:
        exact_origin = _origin(origin)
        if max_uses < 1:
            raise ValueError("max_uses must be positive")
        with self._connect() as connection:
            credential = connection.execute(
                "SELECT * FROM credentials WHERE credential_id = ?", (credential_id,)
            ).fetchone()
            if credential is None:
                raise KeyError(credential_id)
            if credential["status"] != "active" or not _not_expired(credential["expires_at"]):
                raise PermissionError("credential is revoked or expired")
            expected = (subject_id, provider, exact_origin)
            actual = (credential["subject_id"], credential["provider"], credential["origin"])
            if actual != expected:
                raise PermissionError("credential scope does not match the requested binding")
            existing = connection.execute(
                """
                SELECT * FROM credential_bindings
                WHERE credential_id = ? AND purpose = ? AND effect_id = ?
                """,
                (credential_id, purpose, effect_id),
            ).fetchone()
            if existing is not None:
                return _secret_binding(existing)
            expires_at = isoformat(utc_now() + ttl)
            binding_id = random_id("secbnd")
            connection.execute(
                """
                INSERT INTO credential_bindings(
                    binding_id, credential_id, subject_id, provider, origin,
                    purpose, effect_id, expires_at, max_uses, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    binding_id,
                    credential_id,
                    subject_id,
                    provider,
                    exact_origin,
                    purpose,
                    effect_id,
                    expires_at,
                    max_uses,
                    isoformat(),
                ),
            )
            row = connection.execute(
                "SELECT * FROM credential_bindings WHERE binding_id = ?", (binding_id,)
            ).fetchone()
        return _secret_binding(row)

    def resolve(self, binding_id: str, *, origin: str, purpose: str) -> str:
        """Resolve inside a privileged injector; callers must never log the value."""

        exact_origin = _origin(origin)
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                """
                SELECT b.*, c.secret_ref, c.status AS credential_status,
                       c.expires_at AS credential_expires_at
                FROM credential_bindings b
                JOIN credentials c USING(credential_id)
                WHERE b.binding_id = ?
                """,
                (binding_id,),
            ).fetchone()
            if row is None:
                raise KeyError(binding_id)
            if row["origin"] != exact_origin or row["purpose"] != purpose:
                raise PermissionError("secret binding is not valid for this origin and purpose")
            if row["credential_status"] != "active" or not _not_expired(row["credential_expires_at"]):
                raise PermissionError("credential is revoked or expired")
            if not _not_expired(row["expires_at"]) or int(row["uses"]) >= int(row["max_uses"]):
                raise PermissionError("secret binding is expired or consumed")
            value = self.backend.get(str(row["secret_ref"]))
            changed = connection.execute(
                """
                UPDATE credential_bindings SET uses = uses + 1
                WHERE binding_id = ? AND uses < max_uses
                """,
                (binding_id,),
            ).rowcount
            if changed != 1:
                raise PermissionError("secret binding was consumed concurrently")
        return value

    def revoke(self, credential_id: str) -> None:
        with self._connect() as connection:
            row = connection.execute(
                "SELECT secret_ref FROM credentials WHERE credential_id = ?", (credential_id,)
            ).fetchone()
            if row is None:
                raise KeyError(credential_id)
            connection.execute(
                "UPDATE credentials SET status = 'revoked' WHERE credential_id = ?", (credential_id,)
            )
        self.backend.delete(str(row["secret_ref"]))


def _secret_binding(row: Mapping[str, Any]) -> SecretBinding:
    return SecretBinding(
        binding_id=str(row["binding_id"]),
        credential_id=str(row["credential_id"]),
        provider=str(row["provider"]),
        origin=str(row["origin"]),
        purpose=str(row["purpose"]),
        effect_id=str(row["effect_id"]),
        expires_at=str(row["expires_at"]),
    )


@dataclass(frozen=True)
class ClaimRequirement:
    key: str
    purpose: str
    field_name: str | None = None
    max_age_seconds: int | None = None
    require_verified: bool = True


@dataclass(frozen=True)
class ClaimBinding:
    binding_id: str
    claim_id: str
    key: str
    field_name: str
    purpose: str
    origin: str
    effect_id: str
    expires_at: str


@dataclass(frozen=True)
class ProfileRelease:
    bindings: tuple[ClaimBinding, ...]
    missing: tuple[str, ...]
    stale: tuple[str, ...]
    verification_required: tuple[str, ...]


class ProfileVault:
    """Purpose-bound profile claims whose values remain behind opaque bindings."""

    def __init__(self, path: str | Path, *, backend: SecretBackend) -> None:
        self.path = str(path)
        self.backend = backend
        with self._connect() as connection:
            connection.executescript(
                """
                CREATE TABLE IF NOT EXISTS profile_claims (
                    claim_id TEXT PRIMARY KEY,
                    subject_id TEXT NOT NULL,
                    claim_key TEXT NOT NULL,
                    value_ref TEXT NOT NULL,
                    value_digest TEXT NOT NULL,
                    sensitivity TEXT NOT NULL,
                    source TEXT NOT NULL,
                    verified_at TEXT,
                    expires_at TEXT,
                    status TEXT NOT NULL CHECK(status IN ('active','superseded','revoked')),
                    created_at TEXT NOT NULL
                );
                CREATE UNIQUE INDEX IF NOT EXISTS active_profile_claim
                    ON profile_claims(subject_id, claim_key) WHERE status = 'active';
                CREATE TABLE IF NOT EXISTS profile_bindings (
                    binding_id TEXT PRIMARY KEY,
                    claim_id TEXT NOT NULL REFERENCES profile_claims(claim_id),
                    subject_id TEXT NOT NULL,
                    provider TEXT NOT NULL,
                    origin TEXT NOT NULL,
                    field_name TEXT NOT NULL,
                    purpose TEXT NOT NULL,
                    effect_id TEXT NOT NULL,
                    expires_at TEXT NOT NULL,
                    max_uses INTEGER NOT NULL,
                    uses INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL,
                    UNIQUE(claim_id, field_name, purpose, effect_id)
                );
                """
            )

    def _connect(self) -> sqlite3.Connection:
        connection = connect(self.path)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        connection.execute("PRAGMA journal_mode = WAL")
        return connection

    def put_claim(
        self,
        *,
        subject_id: str,
        key: str,
        value: Any,
        sensitivity: str,
        source: str,
        verified_at: str | None = None,
        expires_at: str | None = None,
    ) -> str:
        if not all((subject_id, key, sensitivity, source)):
            raise ValueError("claim metadata must be non-empty")
        encoded = canonical_json(value)
        value_ref = self.backend.put("profile-claim", encoded)
        claim_id = random_id("claim")
        try:
            with self._connect() as connection:
                connection.execute("BEGIN IMMEDIATE")
                prior = connection.execute(
                    """
                    SELECT claim_id, value_ref FROM profile_claims
                    WHERE subject_id = ? AND claim_key = ? AND status = 'active'
                    """,
                    (subject_id, key),
                ).fetchone()
                if prior is not None:
                    connection.execute(
                        "UPDATE profile_claims SET status = 'superseded' WHERE claim_id = ?",
                        (prior["claim_id"],),
                    )
                connection.execute(
                    """
                    INSERT INTO profile_claims(
                        claim_id, subject_id, claim_key, value_ref, value_digest,
                        sensitivity, source, verified_at, expires_at, status, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
                    """,
                    (
                        claim_id,
                        subject_id,
                        key,
                        value_ref,
                        digest({"claim_id": claim_id, "subject_id": subject_id, "key": key}),
                        sensitivity,
                        source,
                        verified_at,
                        expires_at,
                        isoformat(),
                    ),
                )
        except Exception:
            self.backend.delete(value_ref)
            raise
        if prior is not None:
            self.backend.delete(str(prior["value_ref"]))
        return claim_id

    def release(
        self,
        *,
        subject_id: str,
        provider: str,
        origin: str,
        effect_id: str,
        requirements: tuple[ClaimRequirement, ...],
        ttl: timedelta = timedelta(minutes=10),
        max_uses: int = 3,
    ) -> ProfileRelease:
        exact_origin = _origin(origin)
        bindings: list[ClaimBinding] = []
        missing: list[str] = []
        stale: list[str] = []
        verification_required: list[str] = []
        now = utc_now()
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            for requirement in requirements:
                row = connection.execute(
                    """
                    SELECT * FROM profile_claims
                    WHERE subject_id = ? AND claim_key = ? AND status = 'active'
                    """,
                    (subject_id, requirement.key),
                ).fetchone()
                if row is None:
                    missing.append(requirement.key)
                    continue
                if not _not_expired(row["expires_at"]):
                    stale.append(requirement.key)
                    continue
                if requirement.require_verified and not row["verified_at"]:
                    verification_required.append(requirement.key)
                    continue
                if requirement.max_age_seconds is not None:
                    basis = row["verified_at"] or row["created_at"]
                    if (now - parse_time(str(basis))).total_seconds() > requirement.max_age_seconds:
                        stale.append(requirement.key)
                        continue
                field_name = requirement.field_name or requirement.key
                existing = connection.execute(
                    """
                    SELECT * FROM profile_bindings
                    WHERE claim_id = ? AND field_name = ? AND purpose = ? AND effect_id = ?
                    """,
                    (row["claim_id"], field_name, requirement.purpose, effect_id),
                ).fetchone()
                if existing is None:
                    binding_id = random_id("clmbnd")
                    expires_at = isoformat(now + ttl)
                    connection.execute(
                        """
                        INSERT INTO profile_bindings(
                            binding_id, claim_id, subject_id, provider, origin,
                            field_name, purpose, effect_id, expires_at, max_uses, created_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            binding_id,
                            row["claim_id"],
                            subject_id,
                            provider,
                            exact_origin,
                            field_name,
                            requirement.purpose,
                            effect_id,
                            expires_at,
                            max_uses,
                            isoformat(now),
                        ),
                    )
                    existing = connection.execute(
                        "SELECT * FROM profile_bindings WHERE binding_id = ?", (binding_id,)
                    ).fetchone()
                bindings.append(_claim_binding(existing, str(row["claim_key"])))
        return ProfileRelease(
            bindings=tuple(bindings),
            missing=tuple(dict.fromkeys(missing)),
            stale=tuple(dict.fromkeys(stale)),
            verification_required=tuple(dict.fromkeys(verification_required)),
        )

    def resolve(self, binding_id: str, *, origin: str, purpose: str) -> Any:
        """Resolve inside a privileged field injector; never expose to a model."""

        exact_origin = _origin(origin)
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                """
                SELECT b.*, c.value_ref, c.status AS claim_status, c.expires_at AS claim_expires_at
                FROM profile_bindings b JOIN profile_claims c USING(claim_id)
                WHERE b.binding_id = ?
                """,
                (binding_id,),
            ).fetchone()
            if row is None:
                raise KeyError(binding_id)
            if row["origin"] != exact_origin or row["purpose"] != purpose:
                raise PermissionError("profile binding is not valid for this origin and purpose")
            if row["claim_status"] != "active" or not _not_expired(row["claim_expires_at"]):
                raise PermissionError("profile claim is revoked or stale")
            if not _not_expired(row["expires_at"]) or int(row["uses"]) >= int(row["max_uses"]):
                raise PermissionError("profile binding is expired or consumed")
            value = json.loads(self.backend.get(str(row["value_ref"])))
            changed = connection.execute(
                "UPDATE profile_bindings SET uses = uses + 1 WHERE binding_id = ? AND uses < max_uses",
                (binding_id,),
            ).rowcount
            if changed != 1:
                raise PermissionError("profile binding was consumed concurrently")
        return value


def _claim_binding(row: Mapping[str, Any], key: str) -> ClaimBinding:
    return ClaimBinding(
        binding_id=str(row["binding_id"]),
        claim_id=str(row["claim_id"]),
        key=key,
        field_name=str(row["field_name"]),
        purpose=str(row["purpose"]),
        origin=str(row["origin"]),
        effect_id=str(row["effect_id"]),
        expires_at=str(row["expires_at"]),
    )


@dataclass(frozen=True)
class SetupIssue:
    code: str
    prompt: str
    reason: str
    claim_key: str | None = None
    principal_only: bool = False


@dataclass(frozen=True)
class AccountTerms:
    digest: str
    categories: tuple[str, ...] = ("commercial",)


@dataclass(frozen=True)
class AccountCreationMandate:
    subject_id: str
    provider: str
    origin: str
    approved_terms_digests: tuple[str, ...]
    allowed_claims: tuple[str, ...]
    valid_until: str
    allow_marketing: bool = False
    allow_social_visibility: bool = False
    allow_recurring: bool = False


@dataclass(frozen=True)
class AccountCreationRequest:
    effect_id: str
    subject_id: str
    provider: str
    origin: str
    terms: AccountTerms
    required_claims: tuple[ClaimRequirement, ...]
    email_claim: str = "contact.email"
    recovery_claim: str = "contact.email"
    identity_mode: str = "password"  # password | google_oidc
    possible_gates: tuple[PrincipalGate, ...] = ()


@dataclass(frozen=True)
class AccountPreparation:
    status: BrokerStatus
    account_handle: str | None
    profile_bindings: tuple[ClaimBinding, ...]
    credential_binding: SecretBinding | None
    predicted_gates: tuple[PrincipalGate, ...]
    issues: tuple[SetupIssue, ...]


class AccountCreationBroker:
    """Idempotent user-owned account bootstrap with duplicate prevention."""

    def __init__(
        self,
        path: str | Path,
        *,
        profiles: ProfileVault,
        credentials: CredentialVault,
    ) -> None:
        self.path = str(path)
        self.profiles = profiles
        self.credentials = credentials
        with self._connect() as connection:
            connection.executescript(
                """
                CREATE TABLE IF NOT EXISTS provider_accounts (
                    account_handle TEXT PRIMARY KEY,
                    subject_id TEXT NOT NULL,
                    provider TEXT NOT NULL,
                    origin TEXT NOT NULL,
                    state TEXT NOT NULL CHECK(state IN ('prepared','ready','blocked')),
                    terms_digest TEXT NOT NULL,
                    identity_mode TEXT NOT NULL,
                    credential_id TEXT,
                    provider_account_id TEXT,
                    recovery_verified INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    UNIQUE(subject_id, provider, origin)
                );
                """
            )

    def _connect(self) -> sqlite3.Connection:
        connection = connect(self.path)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA journal_mode = WAL")
        return connection

    def prepare(
        self,
        request: AccountCreationRequest,
        mandate: AccountCreationMandate,
    ) -> AccountPreparation:
        exact_origin = _origin(request.origin)
        issues = self._mandate_issues(request, mandate, exact_origin)
        with self._connect() as connection:
            existing = connection.execute(
                """
                SELECT * FROM provider_accounts
                WHERE subject_id = ? AND provider = ? AND origin = ?
                """,
                (request.subject_id, request.provider, exact_origin),
            ).fetchone()
        if existing is not None and existing["state"] == "ready":
            return AccountPreparation(
                BrokerStatus.EXISTING,
                str(existing["account_handle"]),
                (),
                None,
                request.possible_gates,
                (),
            )

        requested_keys = {item.key for item in request.required_claims}
        requested_keys.update((request.email_claim, request.recovery_claim))
        disallowed = sorted(requested_keys - set(mandate.allowed_claims))
        for key in disallowed:
            issues.append(
                SetupIssue(
                    "account.claim_not_approved",
                    f"Allow {key} for {request.provider} account setup?",
                    "The account mandate does not authorize releasing this profile field.",
                    key,
                )
            )
        requirements = list(request.required_claims)
        known = {item.key for item in requirements}
        for key, field in ((request.email_claim, "email"), (request.recovery_claim, "recovery_email")):
            if key not in known:
                requirements.append(ClaimRequirement(key, "account_creation", field))
                known.add(key)
        release = self.profiles.release(
            subject_id=request.subject_id,
            provider=request.provider,
            origin=exact_origin,
            effect_id=request.effect_id,
            requirements=tuple(requirements),
        )
        issues.extend(_claim_issues(release, request.provider))
        if issues:
            status = BrokerStatus.BLOCKED if any(item.principal_only for item in issues) else BrokerStatus.NEEDS_SETUP
            return AccountPreparation(status, None, (), None, request.possible_gates, tuple(issues))

        account_handle = stable_id(
            "acct", {"subject": request.subject_id, "provider": request.provider, "origin": exact_origin}
        )
        credential_id: str | None = None
        credential_binding: SecretBinding | None = None
        if request.identity_mode == "password":
            credential_id = self.credentials.generate_password(
                subject_id=request.subject_id,
                provider=request.provider,
                origin=exact_origin,
            )
            credential_binding = self.credentials.bind(
                credential_id,
                subject_id=request.subject_id,
                provider=request.provider,
                origin=exact_origin,
                purpose="account_creation",
                effect_id=request.effect_id,
                max_uses=2,
            )
        elif request.identity_mode != "google_oidc":
            raise ValueError("identity_mode must be password or google_oidc")
        now = isoformat()
        with self._connect() as connection:
            connection.execute(
                """
                INSERT INTO provider_accounts(
                    account_handle, subject_id, provider, origin, state,
                    terms_digest, identity_mode, credential_id, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 'prepared', ?, ?, ?, ?, ?)
                ON CONFLICT(subject_id, provider, origin) DO UPDATE SET
                    updated_at = excluded.updated_at
                """,
                (
                    account_handle,
                    request.subject_id,
                    request.provider,
                    exact_origin,
                    request.terms.digest,
                    request.identity_mode,
                    credential_id,
                    now,
                    now,
                ),
            )
        return AccountPreparation(
            BrokerStatus.READY,
            account_handle,
            release.bindings,
            credential_binding,
            request.possible_gates,
            (),
        )

    def _mandate_issues(
        self,
        request: AccountCreationRequest,
        mandate: AccountCreationMandate,
        exact_origin: str,
    ) -> list[SetupIssue]:
        if (request.subject_id, request.provider, exact_origin) != (
            mandate.subject_id,
            mandate.provider,
            _origin(mandate.origin),
        ):
            raise PermissionError("account mandate scope does not match the request")
        if not _not_expired(mandate.valid_until):
            raise PermissionError("account mandate has expired")
        issues: list[SetupIssue] = []
        if request.terms.digest not in mandate.approved_terms_digests:
            issues.append(
                SetupIssue(
                    "account.terms_approval",
                    f"Review the current {request.provider} account terms.",
                    "The live terms digest was not approved during intent setup.",
                )
            )
        category_policies = {
            "marketing": mandate.allow_marketing,
            "social_visibility": mandate.allow_social_visibility,
            "recurring": mandate.allow_recurring,
        }
        for category, allowed in category_policies.items():
            if category in request.terms.categories and not allowed:
                issues.append(
                    SetupIssue(
                        f"account.{category}_approval",
                        f"Choose whether to allow {category.replace('_', ' ')}.",
                        "This consent is separate from basic account creation.",
                    )
                )
        if "legal_attestation" in request.terms.categories:
            issues.append(
                SetupIssue(
                    "account.legal_attestation",
                    "Complete the provider's legal attestation yourself.",
                    "The broker cannot attest facts or sign legal declarations for the user.",
                    principal_only=True,
                )
            )
        return issues

    def record_created(
        self,
        account_handle: str,
        *,
        provider_account_id: str,
        recovery_verified: bool,
    ) -> None:
        if not provider_account_id or not recovery_verified:
            raise BrokerError("account proof must include an ID and a user-owned recovery path")
        with self._connect() as connection:
            changed = connection.execute(
                """
                UPDATE provider_accounts
                SET state = 'ready', provider_account_id = ?, recovery_verified = 1, updated_at = ?
                WHERE account_handle = ? AND state = 'prepared'
                """,
                (provider_account_id, isoformat(), account_handle),
            ).rowcount
        if changed != 1:
            raise BrokerError("account is missing, already completed, or blocked")


@dataclass(frozen=True)
class Money:
    currency: str
    minor_units: int

    def __post_init__(self) -> None:
        if len(self.currency) != 3 or self.currency.upper() != self.currency:
            raise ValueError("currency must be a three-letter uppercase code")
        if isinstance(self.minor_units, bool) or not isinstance(self.minor_units, int) or self.minor_units < 0:
            raise ValueError("minor_units must be a non-negative integer")


@dataclass(frozen=True)
class PaymentQuote:
    quote_id: str
    provider: str
    origin: str
    resource: str
    total: Money
    terms_digest: str
    recurring: bool = False
    deposit: Money | None = None
    contingent_exposure: Money | None = None

    @property
    def quote_digest(self) -> str:
        return digest(self)


@dataclass(frozen=True)
class PaymentMandate:
    mandate_id: str
    subject_id: str
    instrument_id: str
    provider: str
    origin: str
    per_effect_limit: Money
    aggregate_limit: Money
    allowed_effect_types: tuple[str, ...]
    approved_terms_digests: tuple[str, ...]
    valid_until: str
    allow_recurring: bool = False
    allow_deposit: bool = False
    allow_contingent: bool = False


@dataclass(frozen=True)
class PaymentPreparation:
    status: BrokerStatus
    authorization_id: str | None
    instrument_binding: SecretBinding | None
    billing_bindings: tuple[ClaimBinding, ...]
    predicted_gates: tuple[PrincipalGate, ...]
    issues: tuple[SetupIssue, ...]


@dataclass(frozen=True)
class InterventionBundle:
    intervention_id: str
    effect_id: str
    gates: tuple[PrincipalGate, ...]
    title: str
    instruction: str
    expires_at: str


class PaymentBroker:
    """Token-only, mandate-bounded payment preparation and challenge handling."""

    def __init__(
        self,
        path: str | Path,
        *,
        profiles: ProfileVault,
        credentials: CredentialVault,
    ) -> None:
        self.path = str(path)
        self.profiles = profiles
        self.credentials = credentials
        with self._connect() as connection:
            connection.executescript(
                """
                CREATE TABLE IF NOT EXISTS payment_instruments (
                    instrument_id TEXT PRIMARY KEY,
                    subject_id TEXT NOT NULL,
                    provider TEXT NOT NULL,
                    origin TEXT NOT NULL,
                    credential_id TEXT NOT NULL,
                    label TEXT NOT NULL,
                    network TEXT NOT NULL,
                    last4 TEXT NOT NULL,
                    status TEXT NOT NULL CHECK(status IN ('active','revoked')),
                    created_at TEXT NOT NULL,
                    expires_at TEXT
                );
                CREATE TABLE IF NOT EXISTS payment_mandates (
                    mandate_id TEXT PRIMARY KEY,
                    mandate_json TEXT NOT NULL,
                    mandate_digest TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS payment_authorizations (
                    authorization_id TEXT PRIMARY KEY,
                    effect_id TEXT NOT NULL UNIQUE,
                    subject_id TEXT NOT NULL,
                    mandate_id TEXT NOT NULL,
                    instrument_id TEXT NOT NULL,
                    quote_digest TEXT NOT NULL,
                    amount_minor INTEGER NOT NULL,
                    currency TEXT NOT NULL,
                    instrument_binding_id TEXT NOT NULL,
                    status TEXT NOT NULL CHECK(status IN ('prepared','challenged','succeeded','failed','unknown')),
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS payment_interventions (
                    intervention_id TEXT PRIMARY KEY,
                    authorization_id TEXT NOT NULL UNIQUE,
                    effect_id TEXT NOT NULL,
                    gates_json TEXT NOT NULL,
                    continuation_credential_id TEXT NOT NULL,
                    continuation_digest TEXT NOT NULL,
                    status TEXT NOT NULL CHECK(status IN ('waiting','completed')),
                    created_at TEXT NOT NULL,
                    expires_at TEXT NOT NULL,
                    completed_at TEXT,
                    proof_digest TEXT
                );
                """
            )

    def _connect(self) -> sqlite3.Connection:
        connection = connect(self.path)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA journal_mode = WAL")
        return connection

    def add_instrument(
        self,
        *,
        subject_id: str,
        provider: str,
        origin: str,
        token: str,
        label: str,
        network: str,
        last4: str,
        expires_at: str | None = None,
    ) -> str:
        if len(last4) != 4 or not last4.isdigit():
            raise ValueError("last4 must contain four digits")
        instrument_id = random_id("payins")
        credential_id = self.credentials.store(
            subject_id=subject_id,
            provider=provider,
            origin=origin,
            kind="payment_network_token",
            logical_key=instrument_id,
            secret=token,
            expires_at=expires_at,
        )
        with self._connect() as connection:
            connection.execute(
                """
                INSERT INTO payment_instruments(
                    instrument_id, subject_id, provider, origin, credential_id,
                    label, network, last4, status, created_at, expires_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
                """,
                (
                    instrument_id,
                    subject_id,
                    provider,
                    _origin(origin),
                    credential_id,
                    label,
                    network,
                    last4,
                    isoformat(),
                    expires_at,
                ),
            )
        return instrument_id

    def register_mandate(self, mandate: PaymentMandate) -> None:
        if mandate.per_effect_limit.currency != mandate.aggregate_limit.currency:
            raise ValueError("payment mandate limits must use one currency")
        if not _not_expired(mandate.valid_until):
            raise ValueError("cannot register an expired payment mandate")
        with self._connect() as connection:
            connection.execute(
                """
                INSERT INTO payment_mandates(mandate_id, mandate_json, mandate_digest, created_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(mandate_id) DO UPDATE SET
                    mandate_json = excluded.mandate_json,
                    mandate_digest = excluded.mandate_digest
                """,
                (mandate.mandate_id, canonical_json(mandate), digest(mandate), isoformat()),
            )

    def prepare(
        self,
        *,
        effect_id: str,
        effect_type: str,
        subject_id: str,
        quote: PaymentQuote,
        mandate_id: str,
        billing_requirements: tuple[ClaimRequirement, ...] = (),
        possible_gates: tuple[PrincipalGate, ...] = (),
    ) -> PaymentPreparation:
        mandate = self._mandate(mandate_id)
        exact_origin = _origin(quote.origin)
        if (subject_id, quote.provider, exact_origin) != (
            mandate.subject_id,
            mandate.provider,
            _origin(mandate.origin),
        ):
            raise PermissionError("payment mandate scope does not match the quote")
        if not _not_expired(mandate.valid_until):
            raise PermissionError("payment mandate has expired")
        issues: list[SetupIssue] = []
        if effect_type not in mandate.allowed_effect_types:
            issues.append(
                SetupIssue(
                    "payment.effect_not_approved",
                    f"Approve {effect_type} for this intent?",
                    "The standing payment mandate does not include this effect type.",
                )
            )
        if quote.total.currency != mandate.per_effect_limit.currency:
            issues.append(SetupIssue("payment.currency", "Choose a payment limit in the live currency.", "Currency conversion is never inferred."))
        elif quote.total.minor_units > mandate.per_effect_limit.minor_units:
            issues.append(
                SetupIssue(
                    "payment.per_effect_limit",
                    "Raise the per-purchase cap or choose a cheaper option.",
                    "The live total exceeds the pre-authorized amount.",
                )
            )
        if quote.terms_digest not in mandate.approved_terms_digests:
            issues.append(
                SetupIssue(
                    "payment.terms_drift",
                    "Review the live checkout terms.",
                    "The terms digest differs from the one approved at intent setup.",
                )
            )
        if quote.recurring and not mandate.allow_recurring:
            issues.append(SetupIssue("payment.recurring", "Approve or reject recurring billing.", "Recurring exposure was not pre-authorized."))
        if quote.deposit and quote.deposit.minor_units and not mandate.allow_deposit:
            issues.append(SetupIssue("payment.deposit", "Approve or reject the deposit.", "Deposit exposure was not pre-authorized."))
        if quote.contingent_exposure and quote.contingent_exposure.minor_units and not mandate.allow_contingent:
            issues.append(SetupIssue("payment.contingent", "Approve or reject the contingent charge.", "Open-ended or contingent exposure was not pre-authorized."))

        with self._connect() as connection:
            existing = connection.execute(
                "SELECT * FROM payment_authorizations WHERE effect_id = ?", (effect_id,)
            ).fetchone()
        if existing is not None:
            if existing["quote_digest"] != quote.quote_digest:
                raise PermissionError("logical payment effect was reused with a different quote")
            if issues:
                return PaymentPreparation(
                    BrokerStatus.NEEDS_SETUP,
                    str(existing["authorization_id"]),
                    None,
                    (),
                    tuple(dict.fromkeys(possible_gates)),
                    tuple(issues),
                )
            binding = self._binding(str(existing["instrument_binding_id"]))
            return PaymentPreparation(
                BrokerStatus.READY,
                str(existing["authorization_id"]),
                binding,
                (),
                tuple(dict.fromkeys(possible_gates)),
                (),
            )

        instrument = self._instrument(mandate.instrument_id)
        if (instrument["subject_id"], instrument["provider"], instrument["origin"]) != (
            subject_id,
            quote.provider,
            exact_origin,
        ) or instrument["status"] != "active" or not _not_expired(instrument["expires_at"]):
            raise PermissionError("payment instrument is unavailable for this merchant origin")
        if quote.total.currency == mandate.aggregate_limit.currency:
            reserved = self._aggregate_reserved(subject_id, mandate_id, quote.total.currency)
            if reserved + quote.total.minor_units > mandate.aggregate_limit.minor_units:
                issues.append(
                    SetupIssue(
                        "payment.aggregate_limit",
                        "Raise the aggregate cap or wait for the next mandate window.",
                        "This payment would exceed the total pre-authorized exposure.",
                    )
                )
        release = self.profiles.release(
            subject_id=subject_id,
            provider=quote.provider,
            origin=exact_origin,
            effect_id=effect_id,
            requirements=billing_requirements,
        )
        issues.extend(_claim_issues(release, quote.provider))
        if issues:
            return PaymentPreparation(
                BrokerStatus.NEEDS_SETUP,
                None,
                None,
                (),
                tuple(dict.fromkeys(possible_gates)),
                tuple(issues),
            )

        instrument_binding = self.credentials.bind(
            str(instrument["credential_id"]),
            subject_id=subject_id,
            provider=quote.provider,
            origin=exact_origin,
            purpose="payment_submission",
            effect_id=effect_id,
            max_uses=1,
        )
        authorization_id = stable_id("payauth", {"effect_id": effect_id, "quote": quote.quote_digest})
        now = isoformat()
        with self._connect() as connection:
            connection.execute(
                """
                INSERT INTO payment_authorizations(
                    authorization_id, effect_id, subject_id, mandate_id, instrument_id,
                    quote_digest, amount_minor, currency, instrument_binding_id,
                    status, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?)
                """,
                (
                    authorization_id,
                    effect_id,
                    subject_id,
                    mandate_id,
                    mandate.instrument_id,
                    quote.quote_digest,
                    quote.total.minor_units,
                    quote.total.currency,
                    instrument_binding.binding_id,
                    now,
                    now,
                ),
            )
        return PaymentPreparation(
            BrokerStatus.READY,
            authorization_id,
            instrument_binding,
            release.bindings,
            tuple(dict.fromkeys(possible_gates)),
            (),
        )

    def encounter_challenge(
        self,
        authorization_id: str,
        *,
        gates: tuple[PrincipalGate, ...],
        continuation_ref: str,
        ttl: timedelta = timedelta(minutes=10),
    ) -> InterventionBundle:
        if not gates or not continuation_ref:
            raise ValueError("challenge requires gates and an opaque continuation")
        with self._connect() as connection:
            authorization = connection.execute(
                "SELECT * FROM payment_authorizations WHERE authorization_id = ?", (authorization_id,)
            ).fetchone()
        if authorization is None:
            raise KeyError(authorization_id)
        mandate = self._mandate(str(authorization["mandate_id"]))
        continuation_id = self.credentials.store(
            subject_id=str(authorization["subject_id"]),
            provider=mandate.provider,
            origin=mandate.origin,
            kind="payment_challenge_continuation",
            logical_key=authorization_id,
            secret=continuation_ref,
            expires_at=isoformat(utc_now() + ttl),
        )
        intervention_id = stable_id("intervene", {"authorization": authorization_id, "gates": gates})
        expires_at = isoformat(utc_now() + ttl)
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute(
                "UPDATE payment_authorizations SET status = 'challenged', updated_at = ? WHERE authorization_id = ?",
                (isoformat(), authorization_id),
            )
            connection.execute(
                """
                INSERT INTO payment_interventions(
                    intervention_id, authorization_id, effect_id, gates_json,
                    continuation_credential_id, continuation_digest, status,
                    created_at, expires_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?, ?)
                ON CONFLICT(authorization_id) DO NOTHING
                """,
                (
                    intervention_id,
                    authorization_id,
                    authorization["effect_id"],
                    canonical_json([gate.value for gate in gates]),
                    continuation_id,
                    digest(continuation_ref),
                    isoformat(),
                    expires_at,
                ),
            )
        return InterventionBundle(
            intervention_id=intervention_id,
            effect_id=str(authorization["effect_id"]),
            gates=tuple(dict.fromkeys(gates)),
            title="Finish payment verification",
            instruction="Complete the issuer check once; execution will resume and verify the result automatically.",
            expires_at=expires_at,
        )

    def complete_intervention(self, intervention_id: str, proof: Mapping[str, Any]) -> None:
        with self._connect() as connection:
            row = connection.execute(
                "SELECT * FROM payment_interventions WHERE intervention_id = ?", (intervention_id,)
            ).fetchone()
            if row is None:
                raise KeyError(intervention_id)
            gates = tuple(PrincipalGate(value) for value in json.loads(row["gates_json"]))
            missing = [gate.value for gate in gates if not proof.get(gate.value)]
            if missing:
                raise PermissionError(f"payment step-up is incomplete: {missing}")
            if not _not_expired(row["expires_at"]):
                raise PermissionError("payment step-up expired")
            proof_receipt = digest(
                {
                    "receipt": random_id("presence"),
                    "intervention_id": intervention_id,
                    "gates": [gate.value for gate in gates],
                }
            )
            connection.execute("BEGIN IMMEDIATE")
            connection.execute(
                """
                UPDATE payment_interventions
                SET status = 'completed', completed_at = ?, proof_digest = ?
                WHERE intervention_id = ? AND status = 'waiting'
                """,
                (isoformat(), proof_receipt, intervention_id),
            )

    def record_outcome(self, authorization_id: str, status: str) -> None:
        if status not in {"succeeded", "failed", "unknown"}:
            raise ValueError("invalid payment outcome status")
        with self._connect() as connection:
            changed = connection.execute(
                "UPDATE payment_authorizations SET status = ?, updated_at = ? WHERE authorization_id = ?",
                (status, isoformat(), authorization_id),
            ).rowcount
        if changed != 1:
            raise KeyError(authorization_id)

    def _mandate(self, mandate_id: str) -> PaymentMandate:
        with self._connect() as connection:
            row = connection.execute(
                "SELECT mandate_json FROM payment_mandates WHERE mandate_id = ?", (mandate_id,)
            ).fetchone()
        if row is None:
            raise KeyError(mandate_id)
        data = json.loads(row["mandate_json"])
        return PaymentMandate(
            mandate_id=data["mandate_id"],
            subject_id=data["subject_id"],
            instrument_id=data["instrument_id"],
            provider=data["provider"],
            origin=data["origin"],
            per_effect_limit=Money(**data["per_effect_limit"]),
            aggregate_limit=Money(**data["aggregate_limit"]),
            allowed_effect_types=tuple(data["allowed_effect_types"]),
            approved_terms_digests=tuple(data["approved_terms_digests"]),
            valid_until=data["valid_until"],
            allow_recurring=bool(data.get("allow_recurring", False)),
            allow_deposit=bool(data.get("allow_deposit", False)),
            allow_contingent=bool(data.get("allow_contingent", False)),
        )

    def _instrument(self, instrument_id: str) -> sqlite3.Row:
        with self._connect() as connection:
            row = connection.execute(
                "SELECT * FROM payment_instruments WHERE instrument_id = ?", (instrument_id,)
            ).fetchone()
        if row is None:
            raise KeyError(instrument_id)
        return row

    def _binding(self, binding_id: str) -> SecretBinding:
        with self.credentials._connect() as connection:
            row = connection.execute(
                "SELECT * FROM credential_bindings WHERE binding_id = ?", (binding_id,)
            ).fetchone()
        if row is None:
            raise KeyError(binding_id)
        return _secret_binding(row)

    def _aggregate_reserved(self, subject_id: str, mandate_id: str, currency: str) -> int:
        with self._connect() as connection:
            row = connection.execute(
                """
                SELECT COALESCE(SUM(amount_minor), 0) AS total
                FROM payment_authorizations
                WHERE subject_id = ? AND mandate_id = ? AND currency = ?
                  AND status IN ('prepared','challenged','succeeded','unknown')
                """,
                (subject_id, mandate_id, currency),
            ).fetchone()
        return int(row["total"])


@dataclass(frozen=True)
class SetupQuestion:
    code: str
    prompt: str
    reason: str
    claim_key: str | None


@dataclass(frozen=True)
class IntentReadiness:
    status: BrokerStatus
    questions: tuple[SetupQuestion, ...]
    predicted_live_gates: tuple[PrincipalGate, ...]
    ready_components: tuple[str, ...]


class IntentReadinessPlanner:
    """Collapses all broker setup gaps into one intent-time readiness card."""

    @staticmethod
    def combine(
        account: AccountPreparation | None,
        payment: PaymentPreparation | None,
    ) -> IntentReadiness:
        preparations = tuple(item for item in (account, payment) if item is not None)
        issues: list[SetupIssue] = []
        gates: list[PrincipalGate] = []
        ready: list[str] = []
        for name, item in (("account", account), ("payment", payment)):
            if item is None:
                continue
            issues.extend(item.issues)
            gates.extend(item.predicted_gates)
            if item.status in {BrokerStatus.READY, BrokerStatus.EXISTING}:
                ready.append(name)
        unique: dict[tuple[str, str | None], SetupQuestion] = {}
        for issue in issues:
            key = (issue.code, issue.claim_key)
            unique.setdefault(key, SetupQuestion(issue.code, issue.prompt, issue.reason, issue.claim_key))
        if any(item.status is BrokerStatus.BLOCKED for item in preparations):
            status = BrokerStatus.BLOCKED
        elif issues:
            status = BrokerStatus.NEEDS_SETUP
        else:
            status = BrokerStatus.READY
        return IntentReadiness(
            status=status,
            questions=tuple(unique.values()),
            predicted_live_gates=tuple(dict.fromkeys(gates)),
            ready_components=tuple(ready),
        )


def _claim_issues(release: ProfileRelease, provider: str) -> list[SetupIssue]:
    issues: list[SetupIssue] = []
    for key in release.missing:
        issues.append(
            SetupIssue(
                "profile.missing",
                f"Add {key} now for {provider}?",
                "Collecting it during intent setup avoids a live handoff.",
                key,
            )
        )
    for key in release.stale:
        issues.append(
            SetupIssue(
                "profile.stale",
                f"Confirm your current {key}.",
                "The saved claim is too old for this provider action.",
                key,
            )
        )
    for key in release.verification_required:
        issues.append(
            SetupIssue(
                "profile.verification_required",
                f"Verify {key} once now.",
                "The provider requires a verified claim rather than an inferred value.",
                key,
            )
        )
    return issues
