"""Cloud Run-compatible HTTP service for Gmail Pub/Sub push notifications."""

from __future__ import annotations

import json
import logging
import os
import urllib.error
import urllib.parse
import urllib.request
from http import HTTPStatus
from pathlib import Path
from typing import Callable, Iterable, Mapping
from wsgiref.simple_server import make_server

from .email_broker import (
    EmailIdentityBroker,
    FirestoreEmailIdentityBroker,
    FakeEvidenceStore,
    FirestoreEvidenceStore,
    InboundMailPipeline,
    InboundStatus,
    GmailApiTransport,
    WatchRegistration,
    decode_pubsub_envelope,
    mailbox_transport_from_env,
)
from .database import connect

LOGGER = logging.getLogger(__name__)
StartResponse = Callable[[str, list[tuple[str, str]]], object]


class EmailBrokerApplication:
    """Small dependency-free WSGI app suitable for Cloud Run."""

    def __init__(
        self,
        *,
        pipeline: InboundMailPipeline,
        verification_token: str | None = None,
        history_cursor: "GmailHistoryCursor | None" = None,
        watch_renewal: "Callable[[], WatchRegistration] | None" = None,
    ) -> None:
        self.pipeline = pipeline
        self.verification_token = (verification_token or "").strip() or None
        self.history_cursor = history_cursor
        self.watch_renewal = watch_renewal

    def __call__(self, environ: Mapping[str, object], start_response: StartResponse) -> Iterable[bytes]:
        path = str(environ.get("PATH_INFO") or "")
        method = str(environ.get("REQUEST_METHOD") or "GET").upper()
        if path == "/healthz" and method == "GET":
            return self._reply(start_response, HTTPStatus.OK, {"status": "ok"})
        if path == "/watch/renew" and method == "POST":
            if self.watch_renewal is None:
                return self._reply(start_response, HTTPStatus.SERVICE_UNAVAILABLE, {"error": "gmail_disabled"})
            try:
                registration = self.watch_renewal()
            except Exception as exc:
                LOGGER.warning("Gmail watch renewal failed closed: %s", exc)
                return self._reply(start_response, HTTPStatus.BAD_GATEWAY, {"error": "watch_renewal_failed"})
            return self._reply(
                start_response,
                HTTPStatus.OK,
                {"history_id": registration.history_id, "expires_at": registration.expires_at or ""},
            )
        if path != "/pubsub/push" or method != "POST":
            return self._reply(start_response, HTTPStatus.NOT_FOUND, {"error": "not_found"})
        try:
            length = int(str(environ.get("CONTENT_LENGTH") or "0"))
        except ValueError:
            return self._reply(start_response, HTTPStatus.BAD_REQUEST, {"error": "invalid_length"})
        if length < 2 or length > 1_000_000:
            return self._reply(start_response, HTTPStatus.BAD_REQUEST, {"error": "invalid_body_size"})
        body = environ["wsgi.input"].read(length)  # type: ignore[union-attr]
        supplied_token = str(environ.get("HTTP_X_WINDOW_PUBSUB_TOKEN") or "")
        try:
            notification = decode_pubsub_envelope(
                body,
                verification_token=self.verification_token,
                supplied_token=supplied_token,
            )
            message_ids = [notification["gmail_message_id"]] if notification["gmail_message_id"] else []
            if not message_ids:
                if self.history_cursor is None:
                    raise RuntimeError("Gmail history notification arrived without a configured cursor")
                resolver = getattr(self.pipeline.transport, "message_ids_since", None)
                if not callable(resolver):
                    raise RuntimeError("Mailbox transport cannot resolve Gmail history notifications")
                message_ids = list(resolver(self.history_cursor.current()))
            results = [self.pipeline.process(message_id) for message_id in message_ids]
            if notification["history_id"] and self.history_cursor is not None:
                self.history_cursor.advance(notification["history_id"])
        except PermissionError:
            LOGGER.warning("Rejected Pub/Sub push with an invalid verification token")
            return self._reply(start_response, HTTPStatus.FORBIDDEN, {"error": "forbidden"})
        except Exception as exc:
            LOGGER.warning("Rejected Pub/Sub push: %s", exc)
            return self._reply(start_response, HTTPStatus.BAD_REQUEST, {"error": "invalid_push"})
        accepted = any(result.status is InboundStatus.ACCEPTED for result in results)
        status = HTTPStatus.NO_CONTENT if accepted else HTTPStatus.ACCEPTED
        if status is HTTPStatus.NO_CONTENT:
            start_response(f"{status.value} {status.phrase}", [])
            return [b""]
        return self._reply(
            start_response,
            status,
            {"status": results[0].status.value if results else "accepted", "reason": results[0].reason if results else "history contained no new messages"},
        )

    @staticmethod
    def _reply(start_response: StartResponse, status: HTTPStatus, payload: dict[str, str]) -> list[bytes]:
        body = json.dumps(payload, sort_keys=True).encode("utf-8")
        start_response(
            f"{status.value} {status.phrase}",
            [("Content-Type", "application/json"), ("Content-Length", str(len(body)))],
        )
        return [body]


def application_from_env(env: Mapping[str, str] | None = None) -> EmailBrokerApplication:
    values = os.environ if env is None else env
    transport = mailbox_transport_from_env(values)
    state_directory = Path(values.get("WINDOW_EMAIL_STATE_DIR", "/tmp/window-email"))
    state_directory.mkdir(parents=True, exist_ok=True)
    history_cursor = None
    watch_renewal = None
    if isinstance(transport, GmailApiTransport):
        topic_resource = values.get("WINDOW_GMAIL_TOPIC_RESOURCE", "").strip()
        if not topic_resource:
            LOGGER.warning("WINDOW_GMAIL_TOPIC_RESOURCE is absent; Gmail watch registration is disabled")
        else:
            history_cursor = GmailHistoryCursor(state_directory / "gmail-history.db")
            def renew_watch() -> WatchRegistration:
                registration = transport.watch(topic_name=topic_resource)
                history_cursor.initialize(registration.history_id)
                return registration

            watch_renewal = renew_watch
            watch_renewal()
    project_id = values.get("GOOGLE_CLOUD_PROJECT", "window-local")
    firestore_emulator = values.get("FIRESTORE_EMULATOR_HOST", "").strip()
    if firestore_emulator or values.get("WINDOW_ENABLE_FIRESTORE", "") == "1":
        aliases = FirestoreEmailIdentityBroker(
            project_id=project_id,
            database_id=values.get("WINDOW_FIRESTORE_DATABASE"),
            mailbox=values.get("WINDOW_AGENT_MAILBOX", ""),
            emulator_host=firestore_emulator or None,
            access_token=values.get("WINDOW_GOOGLE_ACCESS_TOKEN") or None,
        )
        evidence_store = FirestoreEvidenceStore(
            project_id=project_id,
            database_id=values.get("WINDOW_FIRESTORE_DATABASE"),
            emulator_host=firestore_emulator or None,
            access_token=values.get("WINDOW_GOOGLE_ACCESS_TOKEN") or None,
        )
    else:
        aliases = EmailIdentityBroker(
            state_directory / "aliases.db",
            mailbox=values.get("WINDOW_AGENT_MAILBOX", ""),
        )
        LOGGER.warning(
            "FIRESTORE_EMULATOR_HOST/WINDOW_ENABLE_FIRESTORE is absent; using volatile FakeEvidenceStore"
        )
        evidence_store = FakeEvidenceStore()
    pipeline = InboundMailPipeline(
        transport=transport,
        aliases=aliases,
        evidence_store=evidence_store,
        principal_email=values.get("WINDOW_PRINCIPAL_EMAIL"),
    )
    return EmailBrokerApplication(
        pipeline=pipeline,
        verification_token=values.get("WINDOW_PUBSUB_VERIFICATION_TOKEN"),
        history_cursor=history_cursor,
        watch_renewal=watch_renewal,
    )


class GmailHistoryCursor:
    """Durable local cursor used to turn Gmail watch notifications into ids."""

    def __init__(self, path: str | Path) -> None:
        self.path = str(path)
        with connect(self.path) as connection:
            connection.execute(
                "CREATE TABLE IF NOT EXISTS gmail_history_cursor (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), history_id TEXT NOT NULL, updated_at TEXT NOT NULL)"
            )

    def initialize(self, history_id: str) -> None:
        if not str(history_id).isdigit():
            raise ValueError("Gmail watch registration returned an invalid history id")
        from .canonical import isoformat

        with connect(self.path) as connection:
            connection.execute(
                "INSERT OR IGNORE INTO gmail_history_cursor(singleton, history_id, updated_at) VALUES (1, ?, ?)",
                (history_id, isoformat()),
            )

    def current(self) -> str:
        with connect(self.path) as connection:
            row = connection.execute(
                "SELECT history_id FROM gmail_history_cursor WHERE singleton = 1"
            ).fetchone()
        if row is None:
            raise RuntimeError("Gmail history cursor is not initialized")
        return str(row[0])

    def advance(self, history_id: str) -> None:
        if not str(history_id).isdigit():
            raise ValueError("Gmail history notification returned an invalid cursor")
        from .canonical import isoformat

        with connect(self.path) as connection:
            changed = connection.execute(
                "UPDATE gmail_history_cursor SET history_id = ?, updated_at = ? WHERE singleton = 1",
                (history_id, isoformat()),
            ).rowcount
        if changed != 1:
            raise RuntimeError("Gmail history cursor is not initialized")


class PubSubEmulatorClient:
    """Tiny REST client used for an actual local Pub/Sub emulator proof."""

    def __init__(self, *, host: str, project_id: str = "window-local") -> None:
        self.base_url = f"http://{host.strip().rstrip('/')}"
        self.project_id = project_id

    @property
    def topic_path(self) -> str:
        return f"projects/{self.project_id}/topics/window-gmail"

    @property
    def subscription_path(self) -> str:
        return f"projects/{self.project_id}/subscriptions/window-gmail-push"

    def create_push_route(self, *, push_endpoint: str) -> None:
        self._request("PUT", f"/v1/{self.topic_path}", {})
        try:
            self._request("DELETE", f"/v1/{self.subscription_path}", {})
        except urllib.error.HTTPError as exc:
            if exc.code != 404:
                raise
        self._request(
            "PUT",
            f"/v1/{self.subscription_path}",
            {"topic": self.topic_path, "pushConfig": {"pushEndpoint": push_endpoint}},
        )

    def publish(self, *, data_base64: str, attributes: dict[str, str] | None = None) -> str:
        payload = {"messages": [{"data": data_base64, "attributes": attributes or {}}]}
        response = self._request("POST", f"/v1/{self.topic_path}:publish", payload)
        message_ids = response.get("messageIds") or []
        if not message_ids:
            raise RuntimeError("Pub/Sub emulator publish returned no message id")
        return str(message_ids[0])

    def _request(self, method: str, path: str, payload: dict[str, object]) -> dict[str, object]:
        request = urllib.request.Request(
            f"{self.base_url}{path}",
            data=json.dumps(payload).encode("utf-8"),
            method=method,
            headers={"Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(request, timeout=10) as response:
                return json.loads(response.read() or b"{}")
        except urllib.error.HTTPError as exc:
            if exc.code == 409:
                return {}
            raise


def main() -> None:
    logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"))
    port = int(os.getenv("PORT", "8080"))
    application = application_from_env()
    LOGGER.info("Window email broker listening on 0.0.0.0:%s", port)
    with make_server("0.0.0.0", port, application) as server:
        server.serve_forever()


if __name__ == "__main__":
    main()
