"""Local privileged injector service for fixture and attended browser runs.

This service is intentionally loopback-only.  It composes ``ProfileVault`` and
``EmailIdentityBroker`` and returns raw values only to the extension service
worker after an exact one-use release.  Raw values are never logged or stored in
the Window product projection.
"""

from __future__ import annotations

import json
import logging
import os
from dataclasses import asdict
from http import HTTPStatus
from pathlib import Path
from typing import Callable, Iterable, Mapping
from wsgiref.simple_server import make_server

from .brokers import MemorySecretBackend, ProfileVault
from .email_broker import EmailIdentityBroker, FirestoreEmailIdentityBroker
from .guest_disclosure import GuestDisclosureBroker

LOGGER = logging.getLogger(__name__)
StartResponse = Callable[[str, list[tuple[str, str]]], object]


class GuestBrokerApplication:
    def __init__(
        self,
        *,
        broker: GuestDisclosureBroker,
        subject_id: str,
        access_token: str,
        allow_placeholder: bool = False,
        allow_real: bool = False,
    ) -> None:
        if not access_token:
            raise ValueError("a local broker access token is required")
        self.broker = broker
        self.subject_id = subject_id
        self.access_token = access_token
        self.allow_placeholder = allow_placeholder
        self.allow_real = allow_real

    def __call__(self, environ: Mapping[str, object], start_response: StartResponse) -> Iterable[bytes]:
        path = str(environ.get("PATH_INFO") or "")
        method = str(environ.get("REQUEST_METHOD") or "GET").upper()
        if path == "/healthz" and method == "GET":
            return self._reply(start_response, HTTPStatus.OK, {"status": "ok"})
        if path != "/guest-disclosure" or method != "POST":
            return self._reply(start_response, HTTPStatus.NOT_FOUND, {"error": "not_found"})
        if str(environ.get("HTTP_AUTHORIZATION") or "") != f"Bearer {self.access_token}":
            return self._reply(start_response, HTTPStatus.FORBIDDEN, {"error": "forbidden"})
        try:
            length = int(str(environ.get("CONTENT_LENGTH") or "0"))
            if length < 2 or length > 50_000:
                raise ValueError("invalid body size")
            payload = json.loads(environ["wsgi.input"].read(length))  # type: ignore[union-attr]
            placeholder = payload.get("placeholder") is True
            if placeholder and not self.allow_placeholder:
                raise PermissionError("placeholder disclosure is disabled")
            if not placeholder and not self.allow_real:
                raise PermissionError("real-profile disclosure is disabled")
            if not placeholder:
                profile = payload.get("profile")
                if not isinstance(profile, dict):
                    raise PermissionError("real disclosure requires an attended profile swap")
                profile_handle = str(payload.get("profileHandle") or "")
                if not profile_handle.startswith("profile_"):
                    raise PermissionError("real disclosure requires the bound session profile handle")
                self.broker.seed_real_profile(
                    subject_id=self.subject_id,
                    values={
                        "identity.given_name": str(profile.get("givenName") or ""),
                        "identity.family_name": str(profile.get("familyName") or ""),
                        "contact.phone": str(profile.get("phone") or ""),
                        "residence.country_code": str(profile.get("countryCode") or ""),
                    },
                    explicit_swap_id=f"{profile_handle}:{payload['runId']}",
                )
            package = self.broker.prepare(
                subject_id=self.subject_id,
                run_id=str(payload["runId"]),
                intent_id=str(payload["intentId"]),
                effect_id=str(payload["effectId"]),
                provider="booking.com",
                origin="https://www.booking.com",
            )
        except PermissionError as exc:
            LOGGER.warning("Guest disclosure denied: %s", exc)
            return self._reply(start_response, HTTPStatus.FORBIDDEN, {"error": "denied"})
        except Exception as exc:
            LOGGER.warning("Guest disclosure failed closed: %s", exc)
            return self._reply(start_response, HTTPStatus.BAD_REQUEST, {"error": "invalid_request"})
        return self._reply(start_response, HTTPStatus.OK, {
            "fields": package.fields,
            "placeholder": package.receipt.placeholder,
            "finalSubmissionAllowed": package.final_submission_allowed,
            "receipt": asdict(package.receipt),
        })

    @staticmethod
    def _reply(start_response: StartResponse, status: HTTPStatus, payload: dict[str, object]) -> list[bytes]:
        body = json.dumps(payload, sort_keys=True).encode("utf-8")
        start_response(
            f"{status.value} {status.phrase}",
            [("Content-Type", "application/json"), ("Content-Length", str(len(body)))],
        )
        return [body]


def application_from_env(env: Mapping[str, str] | None = None) -> GuestBrokerApplication:
    values = os.environ if env is None else env
    token = values.get("WINDOW_LOCAL_BROKER_TOKEN", "").strip()
    if not token:
        raise RuntimeError("WINDOW_LOCAL_BROKER_TOKEN is required; the broker will not start without it")
    allow_placeholder = values.get("WINDOW_ALLOW_PLACEHOLDER_PROFILE") == "1"
    allow_real = values.get("WINDOW_ALLOW_REAL_PROFILE") == "1"
    if not allow_placeholder and not allow_real:
        raise RuntimeError("set WINDOW_ALLOW_REAL_PROFILE=1 or WINDOW_ALLOW_PLACEHOLDER_PROFILE=1")
    state = Path(values.get("WINDOW_LOCAL_BROKER_STATE_DIR", "/tmp/window-guest-broker"))
    state.mkdir(parents=True, exist_ok=True)
    backend = MemorySecretBackend()
    profiles = ProfileVault(state / "profiles.db", backend=backend)
    firestore_emulator = values.get("FIRESTORE_EMULATOR_HOST", "").strip()
    if firestore_emulator or values.get("WINDOW_ENABLE_FIRESTORE") == "1":
        aliases = FirestoreEmailIdentityBroker(
            project_id=values.get("GOOGLE_CLOUD_PROJECT", "window-local"),
            mailbox=values.get("WINDOW_AGENT_MAILBOX", ""),
            emulator_host=firestore_emulator or None,
            access_token=values.get("WINDOW_GOOGLE_ACCESS_TOKEN") or None,
        )
    else:
        aliases = EmailIdentityBroker(
            state / "aliases.db", mailbox=values.get("WINDOW_AGENT_MAILBOX", "")
        )
    broker = GuestDisclosureBroker(
        state / "disclosures.db", profiles=profiles, aliases=aliases
    )
    subject_id = values.get("WINDOW_SUBJECT_ID", "local-placeholder-principal")
    if allow_placeholder:
        broker.seed_placeholder_profile(subject_id=subject_id)
    return GuestBrokerApplication(
        broker=broker,
        subject_id=subject_id,
        access_token=token,
        allow_placeholder=allow_placeholder,
        allow_real=allow_real,
    )


def main() -> None:
    logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"))
    host = os.getenv("WINDOW_LOCAL_BROKER_HOST", "127.0.0.1")
    port = int(os.getenv("WINDOW_LOCAL_BROKER_PORT", "8765"))
    application = application_from_env()
    LOGGER.info("Guest broker listening on %s:%s", host, port)
    with make_server(host, port, application) as server:
        server.serve_forever()


if __name__ == "__main__":
    main()
