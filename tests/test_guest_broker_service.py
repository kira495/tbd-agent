from __future__ import annotations

import io
import json
import tempfile
import unittest
from pathlib import Path

from tbd_agent.brokers import MemorySecretBackend, ProfileVault
from tbd_agent.email_broker import EmailIdentityBroker
from tbd_agent.guest_broker_service import GuestBrokerApplication
from tbd_agent.guest_disclosure import GuestDisclosureBroker


class GuestBrokerServiceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        state = Path(self.temporary.name)
        profiles = ProfileVault(state / "profiles.db", backend=MemorySecretBackend())
        aliases = EmailIdentityBroker(state / "aliases.db", mailbox="agent-mailbox@example.com")
        broker = GuestDisclosureBroker(state / "disclosures.db", profiles=profiles, aliases=aliases)
        broker.seed_placeholder_profile(subject_id="principal-fixture")
        self.application = GuestBrokerApplication(
            broker=broker,
            subject_id="principal-fixture",
            access_token="fixture-token",
            allow_placeholder=True,
            allow_real=True,
        )

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def _request(self, payload, token="fixture-token"):
        body = json.dumps(payload).encode()
        captured = {}

        def start_response(status, headers):
            captured["status"] = status

        response = b"".join(self.application({
            "REQUEST_METHOD": "POST",
            "PATH_INFO": "/guest-disclosure",
            "CONTENT_LENGTH": str(len(body)),
            "CONTENT_TYPE": "application/json",
            "HTTP_AUTHORIZATION": f"Bearer {token}",
            "wsgi.input": io.BytesIO(body),
        }, start_response))
        return captured["status"], json.loads(response)

    def test_releases_exact_placeholder_fields_without_final_authority(self) -> None:
        status, response = self._request({
            "runId": "run-http-001",
            "intentId": "intent-http-001",
            "effectId": "effect:run-http-001:guest_profile.disclose.v1",
            "placeholder": True,
        })
        self.assertEqual("200 OK", status)
        self.assertEqual(
            {"countryCode", "email", "familyName", "givenName", "phone"},
            set(response["fields"]),
        )
        self.assertTrue(response["placeholder"])
        self.assertFalse(response["finalSubmissionAllowed"])
        self.assertNotIn("fields", response["receipt"])
        self.assertEqual(5, len(response["receipt"]["items"]))
        self.assertTrue(all(item["binding_id"] and item["reason"] for item in response["receipt"]["items"]))

    def test_requires_token_placeholder_flag_and_one_use(self) -> None:
        payload = {
            "runId": "run-http-002",
            "intentId": "intent-http-002",
            "effectId": "effect:run-http-002:guest_profile.disclose.v1",
            "placeholder": True,
        }
        status, _ = self._request(payload, token="wrong")
        self.assertEqual("403 Forbidden", status)
        status, _ = self._request({**payload, "placeholder": False})
        self.assertEqual("403 Forbidden", status)
        status, _ = self._request(payload)
        self.assertEqual("200 OK", status)
        status, _ = self._request(payload)
        self.assertEqual("403 Forbidden", status)

    def test_attended_real_profile_release_grants_final_submission(self) -> None:
        status, response = self._request({
            "runId": "run-http-real-001",
            "intentId": "intent-http-real-001",
            "effectId": "effect:run-http-real-001:guest_profile.disclose.v1",
            "placeholder": False,
            "profileHandle": "profile_12345678-1234-1234-1234-123456789abc",
            "profile": {
                "givenName": "Ada",
                "familyName": "Lovelace",
                "phone": "+919876543210",
                "countryCode": "IN",
            },
        })
        self.assertEqual("200 OK", status)
        self.assertFalse(response["placeholder"])
        self.assertTrue(response["finalSubmissionAllowed"])
        self.assertEqual("agent-mailbox+runhttpreal001@example.com", response["fields"]["email"])
        self.assertNotIn("fields", response["receipt"])


if __name__ == "__main__":
    unittest.main()
