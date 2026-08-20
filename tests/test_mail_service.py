from __future__ import annotations

import base64
import io
import json
import tempfile
import unittest
from pathlib import Path

from tbd_agent.email_broker import (
    EmailIdentityBroker,
    FakeEvidenceStore,
    FakeMailboxTransport,
    InboundMailPipeline,
    MailboxMessage,
    WatchRegistration,
)
from tbd_agent.mail_service import EmailBrokerApplication, GmailHistoryCursor


class MailServiceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        directory = Path(self.temporary.name)
        self.aliases = EmailIdentityBroker(directory / "aliases.db", mailbox="agent-mailbox@example.com")
        self.binding = self.aliases.mint(
            run_id="run-service-001",
            intent_id="intent-service-001",
            provider="booking.com",
            origin="https://www.booking.com",
        )
        self.transport = FakeMailboxTransport()
        self.transport.add_message(MailboxMessage(
            message_id="gmail-service-001",
            sender="confirmation@booking.com",
            recipients=(self.binding.alias,),
            subject="Booking confirmed",
            text=(
                "Booking reference: BDC-SERVICE-001\nProperty: Window Fixture Hotel\n"
                "Check-in: 2026-09-10\nCheck-out: 2026-09-11\nTotal: INR 12,345"
            ),
        ))
        self.evidence = FakeEvidenceStore()
        self.application = EmailBrokerApplication(
            pipeline=InboundMailPipeline(
                transport=self.transport,
                aliases=self.aliases,
                evidence_store=self.evidence,
                principal_email="principal@example.test",
            ),
            verification_token="push-secret",
        )

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def _request(self, method: str, path: str, body: bytes = b"", token: str = ""):
        captured = {}

        def start_response(status, headers):
            captured["status"] = status
            captured["headers"] = headers

        response = b"".join(self.application({
            "REQUEST_METHOD": method,
            "PATH_INFO": path,
            "CONTENT_LENGTH": str(len(body)),
            "wsgi.input": io.BytesIO(body),
            "HTTP_X_WINDOW_PUBSUB_TOKEN": token,
        }, start_response))
        return captured["status"], response

    def test_health_and_verified_push_endpoint(self) -> None:
        status, response = self._request("GET", "/healthz")
        self.assertEqual("200 OK", status)
        self.assertEqual({"status": "ok"}, json.loads(response))

        data = base64.b64encode(json.dumps({
            "emailAddress": "agent-mailbox@example.com",
            "historyId": "42",
            "messageId": "gmail-service-001",
        }).encode()).decode()
        body = json.dumps({
            "message": {"messageId": "pubsub-service-001", "data": data},
            "subscription": "projects/window-local/subscriptions/window-gmail-push",
        }).encode()
        status, response = self._request("POST", "/pubsub/push", body, "push-secret")
        self.assertEqual("204 No Content", status)
        self.assertEqual(b"", response)
        self.assertIn("run-service-001", self.evidence.by_run)
        self.assertEqual(1, len(self.transport.sent))

    def test_push_rejects_bad_token_and_malformed_envelope(self) -> None:
        status, _ = self._request("POST", "/pubsub/push", b"{}", "wrong")
        self.assertEqual("403 Forbidden", status)
        status, _ = self._request("POST", "/pubsub/push", b"{}", "push-secret")
        self.assertEqual("400 Bad Request", status)

    def test_watch_renewal_endpoint_is_explicit_and_fails_closed_without_gmail(self) -> None:
        status, response = self._request("POST", "/watch/renew")
        self.assertEqual("503 Service Unavailable", status)
        self.assertEqual({"error": "gmail_disabled"}, json.loads(response))

        renewals = []
        application = EmailBrokerApplication(
            pipeline=self.application.pipeline,
            watch_renewal=lambda: renewals.append("renewed") or WatchRegistration("88", "2026-08-22T00:00:00Z"),
        )
        original = self.application
        self.application = application
        try:
            status, response = self._request("POST", "/watch/renew")
            self.assertEqual("200 OK", status)
            self.assertEqual("88", json.loads(response)["history_id"])
            self.assertEqual(["renewed"], renewals)
        finally:
            self.application = original

    def test_real_gmail_history_notification_resolves_message_ids_and_advances_cursor(self) -> None:
        class HistoryFake(FakeMailboxTransport):
            def message_ids_since(self, history_id: str):
                self.requested_history_id = history_id
                return ("gmail-service-001",)

        transport = HistoryFake()
        transport.add_message(self.transport.fetch_message("gmail-service-001"))
        cursor = GmailHistoryCursor(Path(self.temporary.name) / "history.db")
        cursor.initialize("40")
        application = EmailBrokerApplication(
            pipeline=InboundMailPipeline(
                transport=transport,
                aliases=self.aliases,
                evidence_store=FakeEvidenceStore(),
            ),
            verification_token="push-secret",
            history_cursor=cursor,
        )
        original = self.application
        self.application = application
        try:
            data = base64.b64encode(json.dumps({
                "emailAddress": "agent-mailbox@example.com",
                "historyId": "42",
            }).encode()).decode()
            body = json.dumps({"message": {"messageId": "pubsub-history-001", "data": data}}).encode()
            status, _ = self._request("POST", "/pubsub/push", body, "push-secret")
            self.assertEqual("204 No Content", status)
            self.assertEqual("40", transport.requested_history_id)
            self.assertEqual("42", cursor.current())
        finally:
            self.application = original


if __name__ == "__main__":
    unittest.main()
