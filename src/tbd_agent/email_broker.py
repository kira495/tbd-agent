"""Purpose-bound email identity and confirmation-evidence broker.

The default runtime is intentionally credential-free: tests and local rehearsal use
``FakeMailboxTransport`` and ``FakeEvidenceStore``.  The Gmail and Firestore REST
implementations are constructed only when their required environment is present.
No OAuth token, message body, or relayed recipient is persisted by this module.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import re
import sqlite3
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import asdict, dataclass, replace
from datetime import timedelta
from email import policy
from email.message import EmailMessage
from email.parser import BytesParser
from enum import StrEnum
from pathlib import Path
from typing import Any, Mapping, Protocol

from .canonical import digest, isoformat, random_id, utc_now
from .database import connect

LOGGER = logging.getLogger(__name__)
PLACEHOLDER_MAILBOX = "window-agent-placeholder@example.invalid"


class MailboxError(RuntimeError):
    """Mailbox or inbound-evidence operation failed closed."""


class AliasScheme(StrEnum):
    PLUS = "plus"
    DOT = "dot"


class BindingStatus(StrEnum):
    ACTIVE = "active"
    REVOKED = "revoked"


class InboundStatus(StrEnum):
    ACCEPTED = "accepted"
    UNMATCHED = "unmatched"
    REVOKED = "revoked"
    UNPARSEABLE = "unparseable"


@dataclass(frozen=True)
class WatchRegistration:
    history_id: str
    expires_at: str | None


@dataclass(frozen=True)
class MailboxMessage:
    message_id: str
    sender: str
    recipients: tuple[str, ...]
    subject: str
    text: str


@dataclass(frozen=True)
class OutboundMessage:
    recipient: str
    subject: str
    text: str
    in_reply_to: str | None = None


@dataclass(frozen=True)
class SentMessage:
    message_id: str


class MailboxTransport(Protocol):
    """The exact mailbox surface used by the broker."""

    def watch(self, *, topic_name: str) -> WatchRegistration: ...

    def fetch_message(self, message_id: str) -> MailboxMessage: ...

    def send_message(self, message: OutboundMessage) -> SentMessage: ...


class FakeMailboxTransport:
    """Deterministic in-memory mailbox used by every ordinary test."""

    def __init__(self) -> None:
        self.messages: dict[str, MailboxMessage] = {}
        self.sent: list[OutboundMessage] = []
        self.watch_topics: list[str] = []

    def watch(self, *, topic_name: str) -> WatchRegistration:
        self.watch_topics.append(topic_name)
        return WatchRegistration(history_id="fake-history-1", expires_at=None)

    def add_message(self, message: MailboxMessage) -> None:
        self.messages[message.message_id] = message

    def fetch_message(self, message_id: str) -> MailboxMessage:
        try:
            return self.messages[message_id]
        except KeyError as exc:
            raise MailboxError("mailbox message is missing") from exc

    def send_message(self, message: OutboundMessage) -> SentMessage:
        self.sent.append(message)
        return SentMessage(message_id=f"fake-sent-{len(self.sent)}")


class GmailApiTransport:
    """Minimal Gmail REST transport; instantiated only with an OAuth token."""

    def __init__(
        self,
        *,
        mailbox: str,
        access_token: str | None = None,
        client_id: str | None = None,
        client_secret: str | None = None,
        refresh_token: str | None = None,
        base_url: str = "https://gmail.googleapis.com/gmail/v1",
        token_url: str = "https://oauth2.googleapis.com/token",
        timeout_seconds: int = 20,
    ) -> None:
        if not mailbox:
            raise ValueError("Gmail mailbox is required")
        if not access_token and not all((client_id, client_secret, refresh_token)):
            raise ValueError("Gmail access token or OAuth refresh credentials are required")
        self.access_token = access_token or ""
        self.client_id = client_id or ""
        self.client_secret = client_secret or ""
        self.refresh_token = refresh_token or ""
        self.mailbox = mailbox
        self.base_url = base_url.rstrip("/")
        self.token_url = token_url
        self.timeout_seconds = timeout_seconds

    def _refresh_access_token(self) -> str:
        if not all((self.client_id, self.client_secret, self.refresh_token)):
            if self.access_token:
                return self.access_token
            raise MailboxError("Gmail OAuth refresh credentials are unavailable")
        encoded = urllib.parse.urlencode({
            "client_id": self.client_id,
            "client_secret": self.client_secret,
            "refresh_token": self.refresh_token,
            "grant_type": "refresh_token",
        }).encode("utf-8")
        request = urllib.request.Request(
            self.token_url,
            data=encoded,
            method="POST",
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout_seconds) as response:
                payload = json.loads(response.read())
        except (urllib.error.URLError, json.JSONDecodeError) as exc:
            raise MailboxError("Gmail OAuth token refresh failed closed") from exc
        token = str(payload.get("access_token") or "")
        if not token:
            raise MailboxError("Gmail OAuth token response omitted access_token")
        self.access_token = token
        return token

    def _request(self, method: str, path: str, body: Mapping[str, Any] | None = None) -> dict[str, Any]:
        data = None if body is None else json.dumps(body).encode("utf-8")
        for attempt in range(2):
            token = self.access_token or self._refresh_access_token()
            request = urllib.request.Request(
                f"{self.base_url}{path}",
                data=data,
                method=method,
                headers={
                    "Authorization": f"Bearer {token}",
                    "Accept": "application/json",
                    **({"Content-Type": "application/json"} if data is not None else {}),
                },
            )
            try:
                with urllib.request.urlopen(request, timeout=self.timeout_seconds) as response:
                    return json.loads(response.read() or b"{}")
            except urllib.error.HTTPError as exc:
                if exc.code == 401 and attempt == 0 and self.refresh_token:
                    self.access_token = ""
                    continue
                raise MailboxError(f"Gmail API request failed closed: {method} {path}") from exc
            except (urllib.error.URLError, json.JSONDecodeError) as exc:
                raise MailboxError(f"Gmail API request failed closed: {method} {path}") from exc
        raise MailboxError(f"Gmail API request failed closed: {method} {path}")

    def watch(self, *, topic_name: str) -> WatchRegistration:
        payload = self._request(
            "POST",
            "/users/me/watch",
            {"topicName": topic_name, "labelIds": ["INBOX"], "labelFilterBehavior": "include"},
        )
        expiration_ms = payload.get("expiration")
        expires_at = None
        if str(expiration_ms or "").isdigit():
            from datetime import datetime, timezone

            expires_at = isoformat(datetime.fromtimestamp(int(expiration_ms) / 1000, tz=timezone.utc))
        return WatchRegistration(history_id=str(payload.get("historyId") or ""), expires_at=expires_at)

    def fetch_message(self, message_id: str) -> MailboxMessage:
        safe_id = urllib.parse.quote(message_id, safe="")
        payload = self._request("GET", f"/users/me/messages/{safe_id}?format=raw")
        encoded = str(payload.get("raw") or "")
        if not encoded:
            raise MailboxError("Gmail message has no raw MIME payload")
        raw = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4))
        parsed = BytesParser(policy=policy.default).parsebytes(raw)
        recipients: list[str] = []
        for header in ("to", "delivered-to", "x-original-to"):
            recipients.extend(_addresses(parsed.get_all(header, [])))
        text = _message_text(parsed)
        return MailboxMessage(
            message_id=str(payload.get("id") or message_id),
            sender=_first_address(parsed.get("from", "")),
            recipients=tuple(dict.fromkeys(recipients)),
            subject=str(parsed.get("subject", "")),
            text=text,
        )

    def message_ids_since(self, history_id: str) -> tuple[str, ...]:
        """Resolve a real Gmail history cursor into concrete message ids."""

        if not str(history_id).isdigit():
            raise MailboxError("Gmail history cursor is invalid")
        page_token = ""
        message_ids: list[str] = []
        while True:
            query = urllib.parse.urlencode({
                "startHistoryId": history_id,
                "historyTypes": "messageAdded",
                **({"pageToken": page_token} if page_token else {}),
            })
            payload = self._request("GET", f"/users/me/history?{query}")
            for history in payload.get("history", []):
                for added in history.get("messagesAdded", []):
                    message_id = str(added.get("message", {}).get("id") or "")
                    if message_id:
                        message_ids.append(message_id)
            page_token = str(payload.get("nextPageToken") or "")
            if not page_token:
                break
        return tuple(dict.fromkeys(message_ids))

    def send_message(self, message: OutboundMessage) -> SentMessage:
        mime = EmailMessage()
        mime["To"] = message.recipient
        mime["From"] = self.mailbox
        mime["Subject"] = message.subject
        if message.in_reply_to:
            mime["In-Reply-To"] = message.in_reply_to
        mime.set_content(message.text)
        raw = base64.urlsafe_b64encode(mime.as_bytes()).decode("ascii").rstrip("=")
        payload = self._request("POST", "/users/me/messages/send", {"raw": raw})
        message_id = str(payload.get("id") or "")
        if not message_id:
            raise MailboxError("Gmail send response omitted the message id")
        return SentMessage(message_id=message_id)


def mailbox_transport_from_env(env: Mapping[str, str] | None = None) -> MailboxTransport:
    values = os.environ if env is None else env
    token = values.get("WINDOW_GMAIL_ACCESS_TOKEN", "").strip()
    mailbox = values.get("WINDOW_AGENT_MAILBOX", "").strip()
    client_id = values.get("WINDOW_GMAIL_CLIENT_ID", "").strip()
    client_secret = values.get("WINDOW_GMAIL_CLIENT_SECRET", "").strip()
    refresh_token = values.get("WINDOW_GMAIL_REFRESH_TOKEN", "").strip()
    if mailbox and (token or all((client_id, client_secret, refresh_token))):
        LOGGER.info("GmailApiTransport enabled for WINDOW_AGENT_MAILBOX")
        return GmailApiTransport(
            access_token=token or None,
            mailbox=mailbox,
            client_id=client_id or None,
            client_secret=client_secret or None,
            refresh_token=refresh_token or None,
        )
    LOGGER.warning(
        "Gmail credentials are absent; using FakeMailboxTransport. No real email will be fetched or sent."
    )
    return FakeMailboxTransport()


@dataclass(frozen=True)
class EmailAliasBinding:
    binding_id: str
    alias: str
    mailbox: str
    scheme: AliasScheme
    run_id: str
    intent_id: str
    provider: str
    origin: str
    status: BindingStatus
    placeholder: bool
    created_at: str
    revoked_at: str | None = None


@dataclass(frozen=True)
class AliasMatch:
    status: InboundStatus
    binding: EmailAliasBinding | None


class EmailIdentityBroker:
    """Mints revocable, origin- and intent-scoped email alias bindings."""

    def __init__(self, path: str | Path, *, mailbox: str | None = None) -> None:
        configured = (mailbox if mailbox is not None else os.getenv("WINDOW_AGENT_MAILBOX", "")).strip().lower()
        self.mailbox = configured or PLACEHOLDER_MAILBOX
        self.placeholder = not bool(configured)
        if self.placeholder:
            LOGGER.warning(
                "WINDOW_AGENT_MAILBOX is unset; aliases use the non-deliverable placeholder %s",
                PLACEHOLDER_MAILBOX,
            )
        self.path = str(path)
        with self._connect() as connection:
            connection.executescript(
                """
                CREATE TABLE IF NOT EXISTS email_alias_bindings (
                    binding_id TEXT PRIMARY KEY,
                    alias TEXT NOT NULL UNIQUE,
                    mailbox TEXT NOT NULL,
                    scheme TEXT NOT NULL CHECK(scheme IN ('plus','dot')),
                    run_id TEXT NOT NULL,
                    intent_id TEXT NOT NULL,
                    provider TEXT NOT NULL,
                    origin TEXT NOT NULL,
                    status TEXT NOT NULL CHECK(status IN ('active','revoked')),
                    placeholder INTEGER NOT NULL CHECK(placeholder IN (0,1)),
                    created_at TEXT NOT NULL,
                    revoked_at TEXT,
                    UNIQUE(run_id, intent_id, provider, origin)
                );
                """
            )

    def _connect(self) -> sqlite3.Connection:
        connection = connect(self.path)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA journal_mode = WAL")
        return connection

    def mint(
        self,
        *,
        run_id: str,
        intent_id: str,
        provider: str,
        origin: str,
        scheme: AliasScheme = AliasScheme.PLUS,
    ) -> EmailAliasBinding:
        exact_origin = _https_origin(origin)
        if not all(item.strip() for item in (run_id, intent_id, provider)):
            raise ValueError("run, intent, and provider are required")
        with self._connect() as connection:
            existing = connection.execute(
                """
                SELECT * FROM email_alias_bindings
                WHERE run_id = ? AND intent_id = ? AND provider = ? AND origin = ?
                """,
                (run_id, intent_id, provider, exact_origin),
            ).fetchone()
            if existing is not None:
                return _alias_binding(existing)
            alias = _alias_for(self.mailbox, run_id, scheme)
            binding_id = random_id("mailbnd")
            created_at = isoformat()
            connection.execute(
                """
                INSERT INTO email_alias_bindings(
                    binding_id, alias, mailbox, scheme, run_id, intent_id,
                    provider, origin, status, placeholder, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
                """,
                (
                    binding_id,
                    alias,
                    self.mailbox,
                    scheme.value,
                    run_id,
                    intent_id,
                    provider,
                    exact_origin,
                    int(self.placeholder),
                    created_at,
                ),
            )
            row = connection.execute(
                "SELECT * FROM email_alias_bindings WHERE binding_id = ?", (binding_id,)
            ).fetchone()
        return _alias_binding(row)

    def mint_dot_fallback(self, binding_id: str) -> EmailAliasBinding:
        """Replace an unused plus binding when a provider rejects ``+`` syntax."""

        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                "SELECT * FROM email_alias_bindings WHERE binding_id = ?", (binding_id,)
            ).fetchone()
            if row is None:
                raise KeyError(binding_id)
            binding = _alias_binding(row)
            if binding.status is not BindingStatus.ACTIVE:
                raise PermissionError("revoked alias cannot be replaced")
            alias = _alias_for(binding.mailbox, binding.run_id, AliasScheme.DOT)
            connection.execute(
                "UPDATE email_alias_bindings SET alias = ?, scheme = 'dot' WHERE binding_id = ?",
                (alias, binding_id),
            )
            row = connection.execute(
                "SELECT * FROM email_alias_bindings WHERE binding_id = ?", (binding_id,)
            ).fetchone()
        return _alias_binding(row)

    def revoke(self, binding_id: str) -> EmailAliasBinding:
        with self._connect() as connection:
            changed = connection.execute(
                """
                UPDATE email_alias_bindings
                SET status = 'revoked', revoked_at = ?
                WHERE binding_id = ? AND status = 'active'
                """,
                (isoformat(), binding_id),
            ).rowcount
            row = connection.execute(
                "SELECT * FROM email_alias_bindings WHERE binding_id = ?", (binding_id,)
            ).fetchone()
        if row is None:
            raise KeyError(binding_id)
        if changed not in {0, 1}:
            raise MailboxError("alias revocation changed an unexpected number of rows")
        return _alias_binding(row)

    def match(self, recipient: str) -> AliasMatch:
        normalized = _normalize_address(recipient)
        with self._connect() as connection:
            row = connection.execute(
                "SELECT * FROM email_alias_bindings WHERE alias = ?", (normalized,)
            ).fetchone()
        if row is None:
            return AliasMatch(InboundStatus.UNMATCHED, None)
        binding = _alias_binding(row)
        return AliasMatch(
            InboundStatus.REVOKED if binding.status is BindingStatus.REVOKED else InboundStatus.ACCEPTED,
            binding,
        )


class FirestoreEmailIdentityBroker:
    """Durable Google Cloud implementation of the same alias-binding contract."""

    COLLECTION = "emailAliasBindings"

    def __init__(
        self,
        *,
        project_id: str,
        database_id: str | None = None,
        mailbox: str | None = None,
        emulator_host: str | None = None,
        access_token: str | None = None,
        timeout_seconds: int = 10,
    ) -> None:
        if not project_id:
            raise ValueError("project_id is required")
        configured = (mailbox if mailbox is not None else os.getenv("WINDOW_AGENT_MAILBOX", "")).strip().lower()
        self.mailbox = configured or PLACEHOLDER_MAILBOX
        self.placeholder = not bool(configured)
        if self.placeholder:
            LOGGER.warning(
                "WINDOW_AGENT_MAILBOX is unset; aliases use the non-deliverable placeholder %s",
                PLACEHOLDER_MAILBOX,
            )
        self.project_id = project_id
        self.database_id = (database_id or os.getenv("WINDOW_FIRESTORE_DATABASE", "(default)")).strip() or "(default)"
        self.emulator_host = (emulator_host or os.getenv("FIRESTORE_EMULATOR_HOST", "")).strip()
        self.access_token = access_token
        self.timeout_seconds = timeout_seconds

    @property
    def _base(self) -> str:
        return f"http://{self.emulator_host}" if self.emulator_host else "https://firestore.googleapis.com"

    @property
    def _documents(self) -> str:
        project = urllib.parse.quote(self.project_id, safe="")
        database = urllib.parse.quote(self.database_id, safe="")
        return f"/v1/projects/{project}/databases/{database}/documents"

    def _headers(self) -> dict[str, str]:
        headers = {"Content-Type": "application/json"}
        if not self.emulator_host:
            headers["Authorization"] = f"Bearer {self.access_token or _google_metadata_access_token(self.timeout_seconds)}"
        return headers

    def _request(self, method: str, path: str, body: Mapping[str, Any] | None = None, *, allow_missing: bool = False) -> dict[str, Any] | None:
        request = urllib.request.Request(
            f"{self._base}{path}",
            data=None if body is None else json.dumps(body).encode("utf-8"),
            method=method,
            headers=self._headers(),
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout_seconds) as response:
                return json.loads(response.read() or b"{}")
        except urllib.error.HTTPError as exc:
            if allow_missing and exc.code == 404:
                return None
            raise MailboxError(f"Firestore alias request failed closed: {method} {path}") from exc
        except (urllib.error.URLError, json.JSONDecodeError) as exc:
            raise MailboxError(f"Firestore alias request failed closed: {method} {path}") from exc

    def mint(
        self,
        *,
        run_id: str,
        intent_id: str,
        provider: str,
        origin: str,
        scheme: AliasScheme = AliasScheme.PLUS,
    ) -> EmailAliasBinding:
        exact_origin = _https_origin(origin)
        if not all(item.strip() for item in (run_id, intent_id, provider)):
            raise ValueError("run, intent, and provider are required")
        scope = json.dumps([run_id, intent_id, provider, exact_origin], separators=(",", ":"))
        binding_id = f"mailbnd_{hashlib.sha256(scope.encode()).hexdigest()[:40]}"
        path = f"{self._documents}/{self.COLLECTION}/{urllib.parse.quote(binding_id, safe='')}"
        existing = self._request("GET", path, allow_missing=True)
        if existing is not None:
            return _firestore_alias_binding(existing)
        binding = EmailAliasBinding(
            binding_id=binding_id,
            alias=_alias_for(self.mailbox, run_id, scheme),
            mailbox=self.mailbox,
            scheme=scheme,
            run_id=run_id,
            intent_id=intent_id,
            provider=provider,
            origin=exact_origin,
            status=BindingStatus.ACTIVE,
            placeholder=self.placeholder,
            created_at=isoformat(),
        )
        document = {"fields": {key: _firestore_value(value.value if isinstance(value, StrEnum) else value) for key, value in asdict(binding).items()}}
        created = self._request("PATCH", path, document)
        assert created is not None
        return _firestore_alias_binding(created)

    def mint_dot_fallback(self, binding_id: str) -> EmailAliasBinding:
        binding = self._get(binding_id)
        if binding.status is not BindingStatus.ACTIVE:
            raise PermissionError("revoked alias cannot be replaced")
        return self._patch(binding, alias=_alias_for(binding.mailbox, binding.run_id, AliasScheme.DOT), scheme=AliasScheme.DOT)

    def revoke(self, binding_id: str) -> EmailAliasBinding:
        binding = self._get(binding_id)
        if binding.status is BindingStatus.REVOKED:
            return binding
        return self._patch(binding, status=BindingStatus.REVOKED, revoked_at=isoformat())

    def match(self, recipient: str) -> AliasMatch:
        alias = _normalize_address(recipient)
        body = {
            "structuredQuery": {
                "from": [{"collectionId": self.COLLECTION}],
                "where": {
                    "fieldFilter": {
                        "field": {"fieldPath": "alias"},
                        "op": "EQUAL",
                        "value": {"stringValue": alias},
                    }
                },
                "limit": 2,
            }
        }
        result = self._request("POST", f"{self._documents}:runQuery", body) or []
        documents = [entry["document"] for entry in result if isinstance(entry, dict) and entry.get("document")]
        if not documents:
            return AliasMatch(InboundStatus.UNMATCHED, None)
        if len(documents) != 1:
            raise MailboxError("alias maps to multiple Firestore bindings")
        binding = _firestore_alias_binding(documents[0])
        return AliasMatch(
            InboundStatus.REVOKED if binding.status is BindingStatus.REVOKED else InboundStatus.ACCEPTED,
            binding,
        )

    def _get(self, binding_id: str) -> EmailAliasBinding:
        path = f"{self._documents}/{self.COLLECTION}/{urllib.parse.quote(binding_id, safe='')}"
        document = self._request("GET", path, allow_missing=True)
        if document is None:
            raise KeyError(binding_id)
        return _firestore_alias_binding(document)

    def _patch(self, binding: EmailAliasBinding, **changes: Any) -> EmailAliasBinding:
        updated = replace(binding, **changes)
        path = f"{self._documents}/{self.COLLECTION}/{urllib.parse.quote(binding.binding_id, safe='')}"
        document = {"fields": {key: _firestore_value(value.value if isinstance(value, StrEnum) else value) for key, value in asdict(updated).items()}}
        result = self._request("PATCH", path, document)
        assert result is not None
        return _firestore_alias_binding(result)


@dataclass(frozen=True)
class ProviderConfirmationEvidence:
    evidence_id: str
    run_id: str
    intent_id: str
    provider: str
    origin: str
    mailbox_message_id: str
    alias: str
    provider_reference: str
    property_name: str
    check_in: str
    check_out: str
    currency: str
    total_minor: int
    received_at: str
    evidence_digest: str


class EvidenceStore(Protocol):
    def put(self, evidence: ProviderConfirmationEvidence) -> bool:
        """Persist immutable evidence and return whether it was newly created."""
        ...


class FakeEvidenceStore:
    def __init__(self) -> None:
        self.by_run: dict[str, ProviderConfirmationEvidence] = {}

    def put(self, evidence: ProviderConfirmationEvidence) -> bool:
        existing = self.by_run.get(evidence.run_id)
        if existing is not None and existing.evidence_digest != evidence.evidence_digest:
            raise MailboxError("conflicting confirmation evidence for run")
        if existing is not None:
            return False
        self.by_run[evidence.run_id] = evidence
        return True


class FirestoreEvidenceStore:
    """Firestore REST writer supporting both Cloud Run and the local emulator."""

    def __init__(
        self,
        *,
        project_id: str,
        database_id: str | None = None,
        emulator_host: str | None = None,
        access_token: str | None = None,
        timeout_seconds: int = 10,
    ) -> None:
        if not project_id:
            raise ValueError("project_id is required")
        self.project_id = project_id
        self.database_id = (database_id or os.getenv("WINDOW_FIRESTORE_DATABASE", "(default)")).strip() or "(default)"
        self.emulator_host = (emulator_host or os.getenv("FIRESTORE_EMULATOR_HOST", "")).strip()
        self.access_token = access_token
        self.timeout_seconds = timeout_seconds

    def put(self, evidence: ProviderConfirmationEvidence) -> bool:
        base = (
            f"http://{self.emulator_host}"
            if self.emulator_host
            else "https://firestore.googleapis.com"
        )
        document_id = urllib.parse.quote(evidence.run_id, safe="")
        url = (
            f"{base}/v1/projects/{urllib.parse.quote(self.project_id, safe='')}/databases/{urllib.parse.quote(self.database_id, safe='')}"
            f"/documents/runEvidence?documentId={document_id}"
        )
        fields = {key: _firestore_value(value) for key, value in asdict(evidence).items()}
        headers = {"Content-Type": "application/json"}
        if not self.emulator_host:
            token = self.access_token or _google_metadata_access_token(self.timeout_seconds)
            headers["Authorization"] = f"Bearer {token}"
        request = urllib.request.Request(
            url,
            data=json.dumps({"fields": fields}).encode("utf-8"),
            method="POST",
            headers=headers,
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout_seconds) as response:
                if response.status not in {200, 201}:
                    raise MailboxError(f"Firestore evidence write returned {response.status}")
                return True
        except urllib.error.HTTPError as exc:
            if exc.code == 409:
                document_url = (
                    f"{base}/v1/projects/{urllib.parse.quote(self.project_id, safe='')}/databases/{urllib.parse.quote(self.database_id, safe='')}"
                    f"/documents/runEvidence/{document_id}"
                )
                try:
                    with urllib.request.urlopen(
                        urllib.request.Request(document_url, method="GET", headers=headers),
                        timeout=self.timeout_seconds,
                    ) as response:
                        existing = json.loads(response.read() or b"{}")
                except (urllib.error.URLError, json.JSONDecodeError) as lookup_exc:
                    raise MailboxError("Firestore evidence conflict lookup failed closed") from lookup_exc
                existing_digest = str(
                    existing.get("fields", {}).get("evidence_digest", {}).get("stringValue", "")
                )
                if existing_digest != evidence.evidence_digest:
                    raise MailboxError("conflicting confirmation evidence for run")
                return False
            raise MailboxError("Firestore evidence write failed closed") from exc
        except urllib.error.URLError as exc:
            raise MailboxError("Firestore evidence write failed closed") from exc


@dataclass(frozen=True)
class InboundResult:
    status: InboundStatus
    evidence: ProviderConfirmationEvidence | None
    reason: str
    relayed_message_id: str | None = None


class InboundMailPipeline:
    """Fetch, bind, parse, persist, and optionally relay one inbound message."""

    def __init__(
        self,
        *,
        transport: MailboxTransport,
        aliases: EmailIdentityBroker,
        evidence_store: EvidenceStore,
        principal_email: str | None = None,
    ) -> None:
        self.transport = transport
        self.aliases = aliases
        self.evidence_store = evidence_store
        self.principal_email = (principal_email or "").strip()

    def process(self, message_id: str) -> InboundResult:
        message = self.transport.fetch_message(message_id)
        matches = [self.aliases.match(recipient) for recipient in message.recipients]
        matched = next((match for match in matches if match.binding is not None), None)
        if matched is None:
            return InboundResult(InboundStatus.UNMATCHED, None, "no recipient alias is bound to a run")
        if matched.status is InboundStatus.REVOKED:
            return InboundResult(InboundStatus.REVOKED, None, "mail arrived for a revoked alias binding")
        binding = matched.binding
        assert binding is not None
        evidence = parse_booking_confirmation(message, binding)
        if evidence is None:
            return InboundResult(InboundStatus.UNPARSEABLE, None, "message did not satisfy Booking confirmation invariants")
        newly_recorded = self.evidence_store.put(evidence)
        relayed_message_id = None
        if self.principal_email and newly_recorded:
            sent = self.transport.send_message(
                OutboundMessage(
                    recipient=self.principal_email,
                    subject=f"[The Window] Verified Booking confirmation {evidence.provider_reference}",
                    text=(
                        f"Run {evidence.run_id} received verified provider confirmation.\n"
                        f"Property: {evidence.property_name}\n"
                        f"Dates: {evidence.check_in} to {evidence.check_out}\n"
                        f"Reference: {evidence.provider_reference}\n"
                    ),
                    in_reply_to=message.message_id,
                )
            )
            relayed_message_id = sent.message_id
        return InboundResult(InboundStatus.ACCEPTED, evidence, "provider confirmation admitted", relayed_message_id)


@dataclass(frozen=True)
class HeldReceipt:
    run_id: str
    intent_id: str
    provider: str
    status: str
    provider_reference: str | None = None
    proof_digests: tuple[str, ...] = ()


def verify_held_receipt(
    receipt: HeldReceipt, evidence: ProviderConfirmationEvidence
) -> HeldReceipt:
    if receipt.status not in {"held", "unknown"}:
        raise PermissionError("only a held or unknown receipt can admit external proof")
    if (receipt.run_id, receipt.intent_id, receipt.provider) != (
        evidence.run_id,
        evidence.intent_id,
        evidence.provider,
    ):
        raise PermissionError("email evidence does not match the receipt scope")
    return replace(
        receipt,
        status="verified",
        provider_reference=evidence.provider_reference,
        proof_digests=tuple(dict.fromkeys((*receipt.proof_digests, evidence.evidence_digest))),
    )


def parse_booking_confirmation(
    message: MailboxMessage, binding: EmailAliasBinding
) -> ProviderConfirmationEvidence | None:
    sender = _normalize_address(message.sender)
    sender_domain = sender.rpartition("@")[2]
    if sender_domain != "booking.com" and not sender_domain.endswith(".booking.com"):
        return None
    text = "\n".join((message.subject, message.text))
    reference = _capture(
        text,
        r"(?:confirmation|booking|reservation)\s*(?:number|reference|ref(?:erence)?\.?|id)?\s*[:#-]\s*([A-Z0-9-]{6,32})",
    )
    property_name = _capture(text, r"(?:property|hotel)\s*:\s*([^\n]{2,160})")
    check_in = _capture(text, r"check[ -]?in\s*:\s*(20\d{2}-\d{2}-\d{2})")
    check_out = _capture(text, r"check[ -]?out\s*:\s*(20\d{2}-\d{2}-\d{2})")
    total = re.search(r"(?:total|price)\s*:\s*(INR|₹)\s*([\d,]+(?:\.\d{1,2})?)", text, re.I)
    if not all((reference, property_name, check_in, check_out, total)):
        return None
    amount = float(total.group(2).replace(",", ""))
    evidence_id = "evmail_" + hashlib.sha256(
        f"{binding.binding_id}:{message.message_id}".encode("utf-8")
    ).hexdigest()[:40]
    evidence = ProviderConfirmationEvidence(
        evidence_id=evidence_id,
        run_id=binding.run_id,
        intent_id=binding.intent_id,
        provider=binding.provider,
        origin=binding.origin,
        mailbox_message_id=message.message_id,
        alias=binding.alias,
        provider_reference=reference,
        property_name=property_name,
        check_in=check_in,
        check_out=check_out,
        currency="INR",
        total_minor=round(amount * 100),
        received_at=isoformat(),
        evidence_digest="",
    )
    semantic_evidence = asdict(evidence)
    semantic_evidence.pop("evidence_id")
    semantic_evidence.pop("received_at")
    semantic_evidence["evidence_digest"] = None
    return replace(evidence, evidence_digest=digest(semantic_evidence))


def decode_pubsub_envelope(
    raw_body: bytes,
    *,
    verification_token: str | None = None,
    supplied_token: str | None = None,
) -> dict[str, str]:
    """Validate the push envelope and return the decoded Gmail notification."""

    if verification_token and supplied_token != verification_token:
        raise PermissionError("Pub/Sub verification token did not match")
    try:
        envelope = json.loads(raw_body)
        message = envelope["message"]
        encoded = message["data"]
        if not isinstance(message.get("messageId"), str) or not message["messageId"]:
            raise ValueError("messageId is required")
        decoded = json.loads(base64.b64decode(encoded, validate=True))
    except (KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
        raise MailboxError("invalid Pub/Sub push envelope") from exc
    gmail_message_id = decoded.get("messageId") or message.get("attributes", {}).get("gmailMessageId") or ""
    if not isinstance(gmail_message_id, str):
        raise MailboxError("Gmail message id is malformed")
    history_id = str(decoded.get("historyId") or "")
    if not gmail_message_id.strip() and not history_id.isdigit():
        raise MailboxError("Gmail notification has neither a message id nor a history cursor")
    return {
        "pubsub_message_id": message["messageId"],
        "gmail_message_id": gmail_message_id.strip(),
        "email_address": str(decoded.get("emailAddress") or ""),
        "history_id": history_id,
    }


def _alias_for(mailbox: str, run_id: str, scheme: AliasScheme) -> str:
    local, separator, domain = _normalize_address(mailbox).partition("@")
    if not separator or not local or not domain:
        raise ValueError("WINDOW_AGENT_MAILBOX must be a valid email address")
    tag = re.sub(r"[^a-z0-9]", "", run_id.lower())[-32:] or hashlib.sha256(run_id.encode()).hexdigest()[:16]
    if scheme is AliasScheme.PLUS:
        base = local.split("+", 1)[0]
        return f"{base}+{tag}@{domain}"
    base = local.split("+", 1)[0].replace(".", "")
    if len(base) < 2:
        raise ValueError("dot alias fallback requires a mailbox local part with at least two characters")
    bits = bin(int(hashlib.sha256(run_id.encode()).hexdigest(), 16))[2:].zfill(len(base) - 1)
    dotted = "".join(character + ("." if bits[index] == "1" else "") for index, character in enumerate(base[:-1])) + base[-1]
    if "." not in dotted:
        dotted = f"{base[0]}.{base[1:]}"
    return f"{dotted}@{domain}"


def _alias_binding(row: Mapping[str, Any]) -> EmailAliasBinding:
    return EmailAliasBinding(
        binding_id=str(row["binding_id"]),
        alias=str(row["alias"]),
        mailbox=str(row["mailbox"]),
        scheme=AliasScheme(str(row["scheme"])),
        run_id=str(row["run_id"]),
        intent_id=str(row["intent_id"]),
        provider=str(row["provider"]),
        origin=str(row["origin"]),
        status=BindingStatus(str(row["status"])),
        placeholder=bool(row["placeholder"]),
        created_at=str(row["created_at"]),
        revoked_at=str(row["revoked_at"]) if row["revoked_at"] else None,
    )


def _firestore_alias_binding(document: Mapping[str, Any]) -> EmailAliasBinding:
    fields = document.get("fields")
    if not isinstance(fields, Mapping):
        raise MailboxError("Firestore alias document has no fields")

    def value(key: str) -> Any:
        encoded = fields.get(key)
        if not isinstance(encoded, Mapping):
            raise MailboxError(f"Firestore alias document is missing {key}")
        if "stringValue" in encoded:
            return str(encoded["stringValue"])
        if "booleanValue" in encoded:
            return bool(encoded["booleanValue"])
        if "nullValue" in encoded:
            return None
        raise MailboxError(f"Firestore alias field {key} has an unsupported type")

    return EmailAliasBinding(
        binding_id=value("binding_id"),
        alias=value("alias"),
        mailbox=value("mailbox"),
        scheme=AliasScheme(value("scheme")),
        run_id=value("run_id"),
        intent_id=value("intent_id"),
        provider=value("provider"),
        origin=value("origin"),
        status=BindingStatus(value("status")),
        placeholder=value("placeholder"),
        created_at=value("created_at"),
        revoked_at=value("revoked_at"),
    )


def _https_origin(value: str) -> str:
    parsed = urllib.parse.urlparse(value)
    if parsed.scheme != "https" or not parsed.netloc or parsed.path not in {"", "/"} or parsed.query or parsed.fragment:
        raise ValueError("origin must be an exact HTTPS origin")
    return f"https://{parsed.netloc.lower()}"


def _normalize_address(value: str) -> str:
    address = _first_address(value).strip().lower()
    return address


def _addresses(values: list[str] | tuple[str, ...]) -> list[str]:
    from email.utils import getaddresses

    return [address.strip().lower() for _, address in getaddresses(values) if address]


def _first_address(value: str) -> str:
    addresses = _addresses([value])
    return addresses[0] if addresses else value.strip().lower()


def _message_text(message: EmailMessage) -> str:
    if message.is_multipart():
        parts: list[str] = []
        for part in message.walk():
            if part.get_content_type() == "text/plain" and part.get_content_disposition() != "attachment":
                parts.append(str(part.get_content()))
        return "\n".join(parts)
    return str(message.get_content())


def _capture(value: str, pattern: str) -> str:
    match = re.search(pattern, value, re.I)
    return match.group(1).strip() if match else ""


def _firestore_value(value: Any) -> dict[str, Any]:
    if isinstance(value, bool):
        return {"booleanValue": value}
    if isinstance(value, int):
        return {"integerValue": str(value)}
    if value is None:
        return {"nullValue": None}
    return {"stringValue": str(value)}


def _google_metadata_access_token(timeout_seconds: int = 5) -> str:
    request = urllib.request.Request(
        "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
        headers={"Metadata-Flavor": "Google"},
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout_seconds) as response:
            payload = json.loads(response.read())
    except (urllib.error.URLError, json.JSONDecodeError) as exc:
        raise MailboxError("Google metadata access token is unavailable") from exc
    token = str(payload.get("access_token") or "")
    if not token:
        raise MailboxError("Google metadata token response omitted access_token")
    return token
