"""Opt-in proof against real local Pub/Sub and Firestore emulators.

Run with PUBSUB_EMULATOR_HOST and FIRESTORE_EMULATOR_HOST set. Ordinary test
discovery skips this test when emulator binaries are not running.
"""

from __future__ import annotations

import base64
import json
import os
import socket
import tempfile
import threading
import time
import unittest
import urllib.request
from pathlib import Path
from wsgiref.simple_server import make_server

from tbd_agent.email_broker import (
    FakeMailboxTransport,
    FirestoreEmailIdentityBroker,
    FirestoreEvidenceStore,
    InboundMailPipeline,
    MailboxMessage,
)
from tbd_agent.mail_service import EmailBrokerApplication, PubSubEmulatorClient


@unittest.skipUnless(
    os.getenv("PUBSUB_EMULATOR_HOST") and os.getenv("FIRESTORE_EMULATOR_HOST"),
    "real Google Cloud emulators are not configured",
)
class GoogleEmulatorE2ETests(unittest.TestCase):
    def test_pubsub_push_writes_booking_evidence_to_firestore(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            aliases = FirestoreEmailIdentityBroker(
                project_id="window-local",
                mailbox="agent-mailbox@example.com",
                emulator_host=os.environ["FIRESTORE_EMULATOR_HOST"],
            )
            binding = aliases.mint(
                run_id="run-emulator-001",
                intent_id="intent-emulator-001",
                provider="booking.com",
                origin="https://www.booking.com",
            )
            transport = FakeMailboxTransport()
            transport.add_message(MailboxMessage(
                message_id="gmail-emulator-001",
                sender="confirmation@booking.com",
                recipients=(binding.alias,),
                subject="Booking confirmed",
                text=(
                    "Booking reference: BDC-EMU-001\nProperty: Emulator Hotel\n"
                    "Check-in: 2026-09-10\nCheck-out: 2026-09-11\nTotal: INR 9,999"
                ),
            ))
            store = FirestoreEvidenceStore(
                project_id="window-local",
                emulator_host=os.environ["FIRESTORE_EMULATOR_HOST"],
            )
            app = EmailBrokerApplication(
                pipeline=InboundMailPipeline(
                    transport=transport,
                    aliases=aliases,
                    evidence_store=store,
                    principal_email="principal@example.test",
                )
            )
            server = make_server(os.getenv("WINDOW_EMULATOR_PUSH_BIND", "127.0.0.1"), 0, app)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                pubsub = PubSubEmulatorClient(
                    host=os.environ["PUBSUB_EMULATOR_HOST"], project_id="window-local"
                )
                pubsub.create_push_route(
                    push_endpoint=f"http://{os.getenv('WINDOW_EMULATOR_PUSH_HOST', '127.0.0.1')}:{server.server_port}/pubsub/push"
                )
                notification = base64.b64encode(json.dumps({
                    "emailAddress": "agent-mailbox@example.com",
                    "historyId": "100",
                    "messageId": "gmail-emulator-001",
                }).encode()).decode()
                pubsub.publish(data_base64=notification)

                host = os.environ["FIRESTORE_EMULATOR_HOST"]
                document = (
                    f"http://{host}/v1/projects/window-local/databases/(default)"
                    "/documents/runEvidence/run-emulator-001"
                )
                deadline = time.time() + 10
                payload = None
                while time.time() < deadline:
                    try:
                        with urllib.request.urlopen(document, timeout=2) as response:
                            payload = json.loads(response.read())
                            break
                    except Exception:
                        time.sleep(0.2)
                self.assertIsNotNone(payload)
                self.assertEqual("BDC-EMU-001", payload["fields"]["provider_reference"]["stringValue"])
                self.assertEqual(1, len(transport.sent))
            finally:
                server.shutdown()
                thread.join(timeout=2)
                server.server_close()
