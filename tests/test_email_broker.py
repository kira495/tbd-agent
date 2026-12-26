from __future__ import annotations

import base64
import json
import logging
import tempfile
import unittest
from pathlib import Path

from tbd_agent.brokers import MemorySecretBackend, ProfileVault
from tbd_agent.email_broker import (
    AliasScheme,
    EmailIdentityBroker,
    FakeEvidenceStore,
    FakeMailboxTransport,
    FirestoreEmailIdentityBroker,
    FirestoreEvidenceStore,
    HeldReceipt,
    InboundMailPipeline,
    InboundStatus,
    MailboxError,
    MailboxMessage,
    PLACEHOLDER_MAILBOX,
    decode_pubsub_envelope,
    mailbox_transport_from_env,
    verify_held_receipt,
)
from tbd_agent.guest_disclosure import BOOKING_PURPOSE, GuestDisclosureBroker


class EmailBrokerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.directory = Path(self.temporary.name)
        self.aliases = EmailIdentityBroker(
            self.directory / "aliases.db", mailbox="agent-mailbox@example.com"
        )
        self.transport = FakeMailboxTransport()
        self.evidence = FakeEvidenceStore()

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def _binding(self):
        return self.aliases.mint(
            run_id="run-booking-001",
            intent_id="intent-booking-001",
            provider="booking.com",
            origin="https://www.booking.com",
        )

    def _confirmation(self, recipient: str, message_id: str = "gmail-001") -> MailboxMessage:
        return MailboxMessage(
            message_id=message_id,
            sender="Booking.com <confirmation@booking.com>",
            recipients=(recipient,),
            subject="Your booking is confirmed — BDC-ABC123",
            text=(
                "Booking reference: BDC-ABC123\n"
                "Property: Vessel Inn Fixture\n"
                "Check-in: 2026-09-10\n"
                "Check-out: 2026-09-11\n"
                "Total: INR 12,345\n"
            ),
        )

    def test_firestore_backends_can_be_scoped_to_a_named_database(self) -> None:
        aliases = FirestoreEmailIdentityBroker(
            project_id="window-local",
            database_id="window-booking",
            mailbox="agent-mailbox@example.com",
            emulator_host="127.0.0.1:9999",
        )
        evidence = FirestoreEvidenceStore(
            project_id="window-local",
            database_id="window-booking",
            emulator_host="127.0.0.1:9999",
        )
        self.assertIn("/databases/window-booking/documents", aliases._documents)
        self.assertEqual("window-booking", evidence.database_id)

    def test_alias_mint_bind_revoke_and_dot_fallback(self) -> None:
        binding = self._binding()
        self.assertEqual("agent-mailbox+runbooking001@example.com", binding.alias)
        self.assertEqual(AliasScheme.PLUS, binding.scheme)
        self.assertEqual(InboundStatus.ACCEPTED, self.aliases.match(binding.alias).status)
        self.assertEqual(binding, self._binding())

        second = self.aliases.mint(
            run_id="run-booking-002",
            intent_id="intent-booking-001",
            provider="booking.com",
            origin="https://www.booking.com",
        )
        dotted = self.aliases.mint_dot_fallback(second.binding_id)
        self.assertEqual(AliasScheme.DOT, dotted.scheme)
        self.assertIn(".", dotted.alias.partition("@")[0])
        self.assertNotIn("+", dotted.alias)

        revoked = self.aliases.revoke(binding.binding_id)
        self.assertEqual("revoked", revoked.status.value)
        self.assertEqual(InboundStatus.REVOKED, self.aliases.match(binding.alias).status)

    def test_unset_mailbox_is_loud_non_deliverable_placeholder(self) -> None:
        with self.assertLogs("tbd_agent.email_broker", logging.WARNING) as captured:
            aliases = EmailIdentityBroker(self.directory / "placeholder.db", mailbox="")
        binding = aliases.mint(
            run_id="run-placeholder",
            intent_id="intent-placeholder",
            provider="booking.com",
            origin="https://www.booking.com",
        )
        self.assertTrue(binding.placeholder)
        self.assertTrue(binding.alias.endswith("@example.invalid"))
        self.assertIn(PLACEHOLDER_MAILBOX, " ".join(captured.output))
        with self.assertLogs("tbd_agent.email_broker", logging.WARNING):
            transport = mailbox_transport_from_env({})
        self.assertIsInstance(transport, FakeMailboxTransport)

    def test_inbound_confirmation_persists_relays_and_verifies_held_receipt(self) -> None:
        binding = self._binding()
        self.transport.add_message(self._confirmation(binding.alias))
        pipeline = InboundMailPipeline(
            transport=self.transport,
            aliases=self.aliases,
            evidence_store=self.evidence,
            principal_email="principal@example.test",
        )
        result = pipeline.process("gmail-001")
        self.assertEqual(InboundStatus.ACCEPTED, result.status)
        self.assertEqual("BDC-ABC123", result.evidence.provider_reference)
        self.assertEqual(1234500, result.evidence.total_minor)
        self.assertEqual(result.evidence, self.evidence.by_run[binding.run_id])
        self.assertEqual("principal@example.test", self.transport.sent[0].recipient)
        self.assertEqual("fake-sent-1", result.relayed_message_id)

        duplicate = pipeline.process("gmail-001")
        self.assertEqual(InboundStatus.ACCEPTED, duplicate.status)
        self.assertIsNone(duplicate.relayed_message_id)
        self.assertEqual(1, len(self.transport.sent))

        verified = verify_held_receipt(
            HeldReceipt(binding.run_id, binding.intent_id, binding.provider, "held"),
            result.evidence,
        )
        self.assertEqual("verified", verified.status)
        self.assertEqual("BDC-ABC123", verified.provider_reference)

    def test_inbound_fails_closed_when_unmatched_revoked_spoofed_or_unparseable(self) -> None:
        binding = self._binding()
        pipeline = InboundMailPipeline(
            transport=self.transport,
            aliases=self.aliases,
            evidence_store=self.evidence,
        )
        cases = [
            self._confirmation("unknown+run@gmail.com", "unmatched"),
            MailboxMessage("spoofed", "attacker@example.com", (binding.alias,), "Confirmed", self._confirmation(binding.alias).text),
            MailboxMessage("unparseable", "confirmation@booking.com", (binding.alias,), "Update", "No confirmation facts"),
        ]
        for message in cases:
            self.transport.add_message(message)
        self.assertEqual(InboundStatus.UNMATCHED, pipeline.process("unmatched").status)
        self.assertEqual(InboundStatus.UNPARSEABLE, pipeline.process("spoofed").status)
        self.assertEqual(InboundStatus.UNPARSEABLE, pipeline.process("unparseable").status)
        self.aliases.revoke(binding.binding_id)
        self.transport.add_message(self._confirmation(binding.alias, "revoked"))
        self.assertEqual(InboundStatus.REVOKED, pipeline.process("revoked").status)
        self.assertEqual({}, self.evidence.by_run)

    def test_pubsub_envelope_verification(self) -> None:
        data = base64.b64encode(json.dumps({
            "emailAddress": "agent-mailbox@example.com",
            "historyId": "789",
            "messageId": "gmail-001",
        }).encode()).decode()
        envelope = json.dumps({"message": {"messageId": "pubsub-001", "data": data}}).encode()
        decoded = decode_pubsub_envelope(
            envelope, verification_token="expected", supplied_token="expected"
        )
        self.assertEqual("gmail-001", decoded["gmail_message_id"])
        with self.assertRaises(PermissionError):
            decode_pubsub_envelope(envelope, verification_token="expected", supplied_token="wrong")
        with self.assertRaises(MailboxError):
            decode_pubsub_envelope(b"{}")

    def test_guest_disclosure_uses_profile_bindings_and_email_alias_and_blocks_placeholder_submit(self) -> None:
        backend = MemorySecretBackend()
        profiles = ProfileVault(self.directory / "profiles.db", backend=backend)
        broker = GuestDisclosureBroker(
            self.directory / "guest-disclosures.db",
            profiles=profiles,
            aliases=self.aliases,
        )
        broker.seed_placeholder_profile(subject_id="principal-1")
        package = broker.prepare(
            subject_id="principal-1",
            run_id="run-disclosure-001",
            intent_id="intent-disclosure-001",
            effect_id="effect-disclosure-001",
        )
        self.assertEqual(
            {"givenName", "familyName", "email", "phone", "countryCode"},
            set(package.fields),
        )
        self.assertTrue(package.receipt.placeholder)
        self.assertFalse(package.final_submission_allowed)
        self.assertTrue(package.fields["email"].startswith("agent-mailbox+"))
        self.assertTrue(all(item.purpose == BOOKING_PURPOSE for item in package.receipt.items))
        self.assertTrue(all(item.binding_id and item.reason for item in package.receipt.items))
        with self.assertRaisesRegex(PermissionError, "can never authorize"):
            broker.assert_final_submission_allowed(package.receipt.disclosure_id)
        with self.assertRaisesRegex(PermissionError, "already released"):
            broker.prepare(
                subject_id="principal-1",
                run_id="run-disclosure-001",
                intent_id="intent-disclosure-001",
                effect_id="effect-disclosure-002",
            )


if __name__ == "__main__":
    unittest.main()
